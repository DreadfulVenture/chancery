// The Forgejo source: the family's source-contract class (the kernel's
// WatchSource). The class is the shell — its kinds and claim group, the
// register validation's kind-specific half, and the contract methods'
// delegations to the domain's poll modules beside it:
//
// - reads.ts — the REST reads' and the ingest half's shared shapes;
// - reviews.ts — the pr-reviews watch's poll pass and its register-time
//   baseline read;
// - repo.ts — the repo watch's poll pass and its register-time baseline
//   read (DV-796: the open-PR list walk and the sightings' diff);
// - head.ts — the run, pr, and branch watches' poll pass (the head's
//   resolution, the close, the runs read);
// - prepare.ts — the verdict's detail reads (the job states, the log
//   tail), taken before the stamp write;
// - drain.ts — the ingest queue's takes and absorb (PRJ-542);
// - parse.ts — the Forgejo boundary's parsers, zod-shaped at the api's
//   answers; wait.ts — the batched wait arm's source side; mail.ts —
//   the wakes' mail builders; webhook.ts — the delivery side's events;
//   config.ts — the config read; client.ts — the REST client.
//
// The kernel owns everything the sources have in common — the poll
// pass, the registry and its adoption walk, the stamp machinery (the
// sole writer of the `chancery.watches` rows it adopts), the delivery
// discipline, and per-source failure isolation.
//
// In-process only — one poller interval; no daemon, no subprocess, no
// model calls, and nothing ever writes to Forgejo: the source only
// reads the Forgejo REST API (the daemon's process) and delivers mail
// to the watch's session.

import {
  type AdoptedWatch,
  type Debug,
  type DeliverCheckpoint,
  type PassContext,
  type RegisterRequest,
  type StampRow,
  type WatchCursor,
  type WatchEvent,
  type WatchRowSeed,
  type BaselineAnswer,
} from "../kernel/kernel.ts";
import { isRecord } from "../kernel/contract.ts";
import { WatchSource } from "../kernel/source.ts";
import { forgejoReady } from "./config.ts";
import {
  WAIT_REVIEW_KIND,
  normalizeWaitRequest,
  waitPollOf,
  waitProbeOf,
} from "./wait.ts";
import {
  eventValue,
  PR_HEAD_TYPE,
  PR_OPEN_TYPE,
  prHeadMail,
  prOpenMail,
  reviewMail,
  runViewOf,
  verdictMail,
  lifecycleMail,
  baseMail,
  MERGEABLE_TYPE,
  mergeableMail,
  scheduledMail,
  scheduledFloorMarkerOf,
  SCHEDULED_TYPE,
  LIFECYCLE,
} from "./mail.ts";
import {
  webhookRunSpent,
  webhookPrMarkerKey,
  reviewDedupeId,
} from "./webhook.ts";
import { reviewsPollOf, readBaselineOf } from "./reviews.ts";
import {
  BRANCH_PAGE_SIZE,
  pollRun,
  pollHead,
  pollComposite,
  COMPOSITE_KIND,
  probeBranch,
} from "./head.ts";
import { repoPollOf, repoBaselineOf } from "./repo.ts";
import { TIMELINE_PAGES } from "./scheduled-merge.ts";
import { TIMELINE_PER_READ } from "./parse.ts";
import { PR_LIST_PAGES, PRS_PER_READ } from "./projection/sync.ts";
import { prepareOf } from "./prepare.ts";
import type { ForgejoIngest, ForgejoReads } from "./reads.ts";

// The mergeable wake's render: the event's flip word and url laid back
// out under the mail builder's own names (DV-812).
const mergeableRender = (watch: AdoptedWatch, event: WatchEvent): string =>
  mergeableMail(
    watch,
    eventValue(event, "pr-url"),
    eventValue(event, "mergeable") === "mergeable",
  );

const WATCH_KINDS = new Set([
  "run",
  "pr",
  "branch",
  "pr-reviews",
  COMPOSITE_KIND,
  "repo",
  WAIT_REVIEW_KIND,
]);
// The PagerDuty and Linear sources' claims rows (kinds "pagerduty" and
// "linear") also ride the `chancery.watches` stamp — but only the
// Linear rows are config-owned today: the poll pass re-ensures each of
// them from the config every pass, so adoption never takes them into
// the registry. The pagerduty rows register through the kernel since
// DV-676 and adopt like any watch; the kinds above are all the
// registry polls. No pass resets or rewrites the rows it does not
// adopt — that is the claims row's at-most-once floor: adoption reads
// without writing, every stamp write goes through the kernel's
// patchStamps with a patch that touches only the row it matched by id
// (settle, dissolve, forget all filter or mutate by id, never by kind),
// and a session's death deletes nothing on its stamp — the stamp leaves
// with the session. A row whose kind sits outside this set therefore
// keeps its delivered markers exactly as its owner wrote them; nothing
// rebuilds it with an empty map, so nothing re-wakes.
// The delivered marker on a pr watch whose pull request is closed: a run
// id on the same record is always numeric, so the key cannot collide. A
// review id is numeric too, so a pr-reviews watch's markers cannot
// collide with it either.

// The Forgejo source: the contract's class shape over the domain's poll
// modules beside it. A pr or branch watch shares one claim group — a
// second register on the same repo+ref returns the claimed watch
// instead of a second owner. The pr-ci composite joins no claim group
// (DV-674): a second session's composite on the same pull request
// registers in parallel, and the same session holding a pr watch and a
// composite on the same pull request does not double-wake — the
// kernel's per-session event dedup answers that, both watches riding
// the same event ids. The ingest queue (PRJ-542) rides in as the
// third wiring: the receiver's verified deliveries, drained at each
// pass before the REST reads.
export class ForgejoSource extends WatchSource {
  readonly id = "forgejo";

  private readonly ingest: ForgejoIngest | null;

  readonly reads: ForgejoReads;

  // The branch watches' absence counters, per watch id: the state the
  // poll path's dissolve rule counts across passes (head.ts's strikes).
  // The instance's process state — a restart re-counts, two more windows.
  private readonly branchAbsences = new Map<string, number>();

  // The forge's list-page ceiling, read once per process from the
  // settings endpoint (GET /settings/api's max_response_items — 50, read
  // live 2026-12-09): the number the branch walk asks for, so the ask
  // matches what the forge can serve. One attempt, whatever the answer —
  // the walk's empty-page termination carries the correctness when the
  // ceiling stays unknown.
  private branchPageSize: number | null = null;
  private branchPageSizeTried = false;

  // One settings read per process: the ceiling when the answer names a
  // usable number, null (and the default ask) when the read failed or
  // named nothing usable.
  private async ensureBranchPageSize(): Promise<void> {
    if (this.branchPageSizeTried) return;
    this.branchPageSizeTried = true;
    if (!this.reads.settingsApi) return;
    try {
      const answer = await this.reads.settingsApi();
      const size =
        answer &&
        typeof answer === "object" &&
        typeof (answer as Record<string, unknown>).max_response_items ===
          "number"
          ? (answer as Record<string, number>).max_response_items
          : null;
      if (size !== null && Number.isInteger(size) && size > 0) {
        this.branchPageSize = size;
      }
    } catch {
      // The ceiling stays unknown; the default ask rides.
    }
  }

  constructor(reads: ForgejoReads, debug: Debug, ingest?: ForgejoIngest) {
    super(debug);
    this.reads = reads;
    this.ingest = ingest ?? null;
  }

  protected readConfig(config: unknown): unknown {
    const verdict = forgejoReady(config);
    if (!verdict.ok) throw new Error(verdict.reason);
    return verdict.config;
  }

  kinds(): readonly string[] {
    return [...WATCH_KINDS];
  }

  claimGroupOf(kind: string): string | null {
    return kind === "pr" || kind === "branch" ? "pull" : null;
  }

  // The batched wait arm's contract (PRJ-403), delegations to wait.ts.
  waitKinds = () => [WAIT_REVIEW_KIND] as const;
  waitNormalize = (req: { repo?: unknown; pr?: unknown }) =>
    normalizeWaitRequest(req);
  waitProbe = (seed: WatchRowSeed) => waitProbeOf(this.reads, this.debug, seed);

  // The register request's validation: the source's own argument errors,
  // thrown for the tool to surface. The messages are the tool's
  // wording; the kind check and the note limit are the base's. The repo
  // reads lowercase — the canonical form the ingest queue keys by (the
  // receiver's payload normalization canonicalizes its side the same
  // way), so a case-mismatched spelling can never miss a delivery.
  normalize(req: RegisterRequest): WatchRowSeed {
    const kind = this.checkKind(req);
    const repo = String(req.repo || "")
      .trim()
      .toLowerCase();
    if (!/^[^/]+\/[^/]+$/.test(repo)) {
      throw new Error(
        `watcher_register: repo must be owner/name (got ${JSON.stringify(req.repo)})`,
      );
    }
    const ref = String(req.ref || "").trim();
    if (kind === "branch") {
      if (!ref || ref.length > 200) {
        throw new Error("watcher_register: ref must be a branch name");
      }
    } else if (kind === "repo") {
      // The ref echoes the repo: every row keeps the family's repo+ref
      // shape, and the echo validates the caller's intent — the repo is
      // the subject, named once and repeated once.
      if (!ref || ref.toLowerCase() !== repo) {
        throw new Error(
          `watcher_register: for kind repo the ref must repeat the repo as owner/name, e.g. ${repo} (got ${JSON.stringify(req.ref)})`,
        );
      }
    } else if (!/^\d+$/.test(ref)) {
      throw new Error(
        `watcher_register: ref must be a numeric ${kind} ${kind === "run" ? "id" : "index"} (got ${JSON.stringify(req.ref)})`,
      );
    }
    const note = this.normalizeNote(req);
    // The repo watch's ref is the repo itself, lowercased: the echo the
    // register validated, stamped in the row's canonical casing, so the
    // watch's mail and list rows never render a casing disagreement.
    return { kind, repo, ref: kind === "repo" ? repo : ref, note };
  }

  // The register baselines: the pr-reviews watch spends the reviews the
  // PR already carries, the pr watch stamps the base sha it starts on —
  // the base-move wake's first sighting, spent silently (DV-665) — and
  // the pr-ci composite spends both the reviews the PR already carries
  // and the head's already-terminal runs; its head's in-flight run at
  // register is followed, not spent (DV-674's backlog rule). The repo
  // watch spends the open PRs the repo already carries — each PR's
  // first-sighting marker (DV-796). The branch kind spends no backlog —
  // its register read is the probe (head.ts's probeBranch): a 404
  // answer refuses the register named, a read that could not run stamps
  // the pending row, and a served branch answers nothing spent.
  // The kinds whose register reads one, and the read itself.
  protected baselineKinds(): readonly string[] {
    return ["pr-reviews", "pr", "repo", COMPOSITE_KIND, "branch"];
  }

  protected async readBaseline(
    seed: WatchRowSeed,
  ): Promise<Record<string, boolean> | BaselineAnswer | null> {
    if (seed.kind === "repo") return repoBaselineOf(this.reads, seed);
    if (seed.kind === "branch") {
      await this.ensureBranchPageSize();
      return probeBranch(
        this.reads,
        seed,
        this.branchPageSize ?? BRANCH_PAGE_SIZE,
      );
    }
    return readBaselineOf(this.reads, seed);
  }

  // The poll read, per kind — a pure read answering normalized events.
  // Null answers "the read gave nothing usable" (the pass skips; a
  // baseline-pending row keeps its flag); an array answers a successful
  // read (a baseline-pending row spends its baseline-marked events, empty
  // or not, and the rest wake). The cursor is
  // the watch's stamp-carried progress; the memo shares this pass's
  // reads with the projection. The ingest queue's entries (PRJ-542)
  // answer ahead of the REST rows, in the order the read of each
  // surface follows them.
  async poll(
    watch: AdoptedWatch,
    cursor: WatchCursor,
    pass: PassContext,
  ): Promise<WatchEvent[] | null> {
    await this.ensureBranchPageSize();
    const [owner, repo] = watch.repo.split("/");
    const host = this.host(watch);
    if (watch.kind === "pr-reviews") {
      return reviewsPollOf(host, watch, cursor, pass, owner, repo);
    }
    if (watch.kind === COMPOSITE_KIND) {
      return pollComposite(host, watch, cursor, pass, owner, repo);
    }
    if (watch.kind === WAIT_REVIEW_KIND)
      return waitPollOf(this, watch, cursor, pass, owner, repo);
    if (watch.kind === "run") {
      return pollRun(host, watch, cursor, owner, repo);
    }
    if (watch.kind === "repo") {
      return repoPollOf(host, watch, cursor, pass, owner, repo);
    }
    return pollHead(host, watch, cursor, owner, repo);
  }

  // The reviews read, shared with the wait arm's close path through the
  // same pass machinery (the wait's fresh re-read past the memo runs
  // this method with fresh = true).
  async pollReviews(
    watch: AdoptedWatch,
    cursor: WatchCursor,
    pass: PassContext,
    owner: string,
    repo: string,
    fresh = false,
  ): Promise<WatchEvent[] | null> {
    return reviewsPollOf(this.host(), watch, cursor, pass, owner, repo, fresh);
  }

  // The poll modules' host view of this instance: the composition's
  // reads, the receive-side queue, the family's debug surface, the cap
  // journal's once-per-watch word (the repo walk's onCap), the branch
  // watches' absence counters (the dissolve rule's state), and the
  // branch walk's ask once the settings read settled the ceiling.
  private host(watch?: AdoptedWatch): {
    debug: Debug;
    reads: ForgejoReads;
    ingest: ForgejoIngest | null;
    journalCap: () => void;
    journalTimelineCap: () => void;
    branchAbsences: Map<string, number>;
    branchPageSize: number;
  } {
    return {
      debug: this.debug,
      reads: this.reads,
      ingest: this.ingest,
      journalCap: watch ? () => this.journalCapOf(watch) : () => {},
      journalTimelineCap: watch
        ? () => this.journalTimelineCapOf(watch)
        : () => {},
      branchAbsences: this.branchAbsences,
      branchPageSize: this.branchPageSize ?? BRANCH_PAGE_SIZE,
    };
  }

  // The cap's once-per-watch word (the review's finding): a repo whose
  // open set outgrew the walk's page budget refuses every pass, and a
  // debug line alone never surfaces it. Said once per watch on its own
  // line — a watch journaling forever is its own noise — and the watch
  // stays silent rather than waking a partial board, until the repo's
  // open set fits the budget again.
  private readonly cappedSaid = new Set<string>();

  private journalCapOf(watch: AdoptedWatch): void {
    if (this.cappedSaid.has(watch.id)) return;
    this.cappedSaid.add(watch.id);
    console.error(
      `[forgejo-watcher] watch ${watch.id} (repo ${watch.repo}) sits over the open-PR list walk's budget (${PR_LIST_PAGES} pages of ${PRS_PER_READ}); its passes skip rather than read a partial board, so it stays silent until the repo's open set fits the budget`,
    );
  }

  // The timeline walk's once-per-watch word (the same precedent): the
  // since-window outgrew the walk's safety cap, so a scheduled merge
  // past the cap is late — the pass's floor commit sits at the rows the
  // walk read, and the next pass resumes from there.
  private readonly timelineCapSaid = new Set<string>();

  private journalTimelineCapOf(watch: AdoptedWatch): void {
    if (this.timelineCapSaid.has(watch.id)) return;
    this.timelineCapSaid.add(watch.id);
    console.error(
      `[forgejo-watcher] watch ${watch.id} (repo ${watch.repo}) sits over the timeline walk's safety cap (${TIMELINE_PAGES} pages of ${TIMELINE_PER_READ}); a scheduled merge past the cap is late — the next pass resumes from the floor the pass committed, never past the rows the walk read`,
    );
  }

  // The verdict's detail reads, delegated to prepare.ts — nothing but
  // the mail follows the stamp write.
  async prepare(watch: AdoptedWatch, event: WatchEvent) {
    return prepareOf({ debug: this.debug, reads: this.reads }, watch, event);
  }

  // The run verdict's render: the jobs text and the log tail beside the
  // run view, under the verdict mail's own names.
  private verdictRender(
    watch: AdoptedWatch,
    event: WatchEvent,
    detail: unknown,
  ): string {
    const jobs = (detail ?? null) as {
      jobsText?: string | null;
      tail?: { job: string; lines: string[] } | null;
    } | null;
    return verdictMail(
      watch,
      runViewOf(event),
      jobs?.jobsText ?? null,
      jobs?.tail ?? null,
    );
  }

  // The verdicts, byte for byte the mail builders' mails: the event's
  // fields laid back out under the builders' own names, the detail (the
  // job states and the log tail) exactly as prepare read it.
  render(watch: AdoptedWatch, event: WatchEvent, detail: unknown): string {
    if (event.type === "run") {
      return this.verdictRender(watch, event, detail);
    }
    if (event.type === MERGEABLE_TYPE) {
      return mergeableRender(watch, event);
    }
    if (event.type === "review") {
      return reviewMail(watch, {
        id: event.id,
        reviewer: eventValue(event, "reviewer"),
        state: eventValue(event, "review-state"),
        url: eventValue(event, "review-url"),
      });
    }
    if (event.type === "base") {
      return baseMail(watch, eventValue(event, "base"));
    }
    if (event.type === PR_OPEN_TYPE) {
      return prOpenMail(watch, {
        pr: Number(eventValue(event, "pr")),
        sha: eventValue(event, "sha"),
        url: eventValue(event, "pr-url"),
      });
    }
    if (event.type === PR_HEAD_TYPE) {
      return prHeadMail(watch, {
        pr: Number(eventValue(event, "pr")),
        sha: eventValue(event, "sha"),
        prevSha: eventValue(event, "prev-sha"),
        url: eventValue(event, "pr-url"),
      });
    }
    if (event.type === SCHEDULED_TYPE) {
      return scheduledMail(
        watch,
        eventValue(event, "scheduler"),
        eventValue(event, "scheduled-at"),
      );
    }
    return lifecycleMail(
      watch,
      eventValue(event, "how"),
      eventValue(event, "closed-at"),
    );
  }

  // The row hygiene inside the kernel's mark patch (and, since the
  // baseline spend calls the hook, inside the pending spend's patch):
  // the mergeable leg's word (DV-812), the scheduled-merge read's floor
  // (DV-787), and the repo watch's heads map (DV-796), written onto the
  // row copy inside the same stamp patch as the marker — the shape
  // commits only when the write commits, so a failed write leaves the
  // row and the word exactly as they were. The memory side of the word
  // moves in the committed hook, never here — a word that moved inside
  // the patch would outrun the failed write and kill the next pass's
  // retry. The heads map keeps its wake-only rule — a baseline event
  // that reaches the hook (the pending spend's sightings) stays
  // row-blind, exactly as before the hook served spends; the mergeable
  // word and the read's floor have their own branches and ride their
  // baseline events (the pending spend's word, the read watermark's
  // floor drop) ahead of that guard.
  annotate(watch: AdoptedWatch, event: WatchEvent, row: StampRow): void {
    if (event.type === MERGEABLE_TYPE) {
      row.mergeableLast = eventValue(event, "mergeable") === "mergeable";
      return;
    }
    if (event.type === SCHEDULED_TYPE) {
      const at = eventValue(event, "scheduled-at");
      if (typeof at !== "string" || !at) return;
      const floor = scheduledFloorMarkerOf(at);
      const delivered = row.delivered ?? {};
      for (const key of Object.keys(delivered)) {
        if (key.startsWith("scheduled-since-") && key !== floor) {
          delete delivered[key];
        }
      }
      delivered[floor] = true;
      row.delivered = delivered;
      return;
    }
    if (event.baseline === true) return;
    const pr = Number(eventValue(event, "pr"));
    const sha = eventValue(event, "sha");
    if (Number.isInteger(pr) && pr > 0 && typeof sha === "string" && sha) {
      watch.heads = { ...watch.heads, [String(pr)]: sha };
      row.heads = {
        ...(isRecord(row.heads) ? row.heads : {}),
        [String(pr)]: sha,
      };
    }
  }

  // The delivered event's committed state (DV-812): the word moves onto
  // the watch only after the stamp write committed — the row the write
  // carried is the truth, and the event's own word backs the row's
  // absence. A failed write never reaches here: the word stays stale,
  // the next pass compares against it and re-emits.
  committed(watch: AdoptedWatch, event: WatchEvent, row: StampRow): void {
    if (event.type !== MERGEABLE_TYPE) return;
    const rowWord =
      typeof row.mergeableLast === "boolean" ? row.mergeableLast : undefined;
    watch.mergeableLast =
      rowWord ?? eventValue(event, "mergeable") === "mergeable";
  }

  // The lane's second id form (reviews 23627, 23642): the run family's
  // REST row reads String(run.id) where the webhook delivery rides
  // run:<repo>:<runId>:<action>:<updated>, the close's REST word is the
  // `closed` lifecycle marker where the webhook delivery rides
  // pr:<repo>:<index>:closed:<updated>, and the review family's REST
  // row reads String(review.id) where the webhook delivery rides
  // pr-review:<repo>:<index>:<reviewId>. A lane-mate's delivered map
  // carrying either form for this event answers spent — the exact-form
  // match is the kernel's own check, and one watch taking the queue's
  // entry ahead of the other's REST read decides which form each side
  // holds.
  laneSpent(
    watch: AdoptedWatch,
    event: WatchEvent,
    delivered: Record<string, boolean>,
  ): boolean {
    const mapSpent = (id: string): boolean =>
      Object.prototype.hasOwnProperty.call(delivered, id);
    if (event.type === "run") {
      const runId = String(eventValue(event, "run") ?? event.id);
      return webhookRunSpent(delivered, watch.repo, runId) || mapSpent(runId);
    }
    if (event.type === "closed") {
      return (
        webhookPrMarkerKey(delivered, watch.repo, watch.ref) !== null ||
        mapSpent(LIFECYCLE)
      );
    }
    if (event.type === "review") {
      const reviewId = String(eventValue(event, "review") ?? event.id);
      return (
        mapSpent(reviewDedupeId(watch.repo, Number(watch.ref), reviewId)) ||
        mapSpent(reviewId)
      );
    }
    return false;
  }

  // The delivery discipline's debug ops, named per family: verdict.* for
  // a run's CI verdict, review.* for a review wake, lifecycle.* for a
  // pr watch's close and a branch watch's silent dissolve — the silent
  // flag's own op, so a filter tells the dissolve from a mailed close.
  debugOp(
    checkpoint: DeliverCheckpoint,
    watch: AdoptedWatch,
    event: WatchEvent,
  ) {
    if (event.terminal) {
      return this.lifecycleOp(checkpoint, watch, event);
    }
    if (event.type === PR_OPEN_TYPE || event.type === PR_HEAD_TYPE) {
      const stem = event.type === PR_OPEN_TYPE ? "open" : "push";
      return {
        op: `${stem}.${checkpoint}`,
        attrs: { id: watch.id, pr: eventValue(event, "pr") },
      };
    }
    const stem =
      event.type === "run"
        ? "verdict"
        : event.type === "base"
          ? "base"
          : event.type === SCHEDULED_TYPE
            ? "scheduled"
            : "review";
    const attrs =
      event.type === "run"
        ? { id: watch.id, run: event.id }
        : event.type === "base"
          ? { id: watch.id, base: eventValue(event, "base") }
          : event.type === SCHEDULED_TYPE
            ? { id: watch.id, scheduled: event.id }
            : { id: watch.id, review: event.id };
    return { op: `${stem}.${checkpoint}`, attrs };
  }

  // The close's ops: the unstamped pass's own op, the silent dissolve's
  // own op, and the stamped close's lifecycle op — the lifecycle word
  // carries the checkpoint.
  private lifecycleOp(
    checkpoint: DeliverCheckpoint,
    watch: AdoptedWatch,
    event: WatchEvent,
  ) {
    if (checkpoint === "unstamped") {
      return {
        op: "lifecycle.unstamped",
        attrs: {
          id: watch.id,
          ...(event.silent === true ? { silent: true } : {}),
        },
      };
    }
    if (event.silent === true) {
      return {
        op: "lifecycle.silent",
        attrs: { id: watch.id, how: eventValue(event, "how") },
      };
    }
    return {
      op: `lifecycle.${checkpoint}`,
      attrs: { id: watch.id, how: eventValue(event, "how") },
    };
  }

  // The lane's scheduled-merge dedup rides the settled record too (DV-787): the
  // scheduled merge is the event whose lane-mate may dissolve with its markers (the
  // close dissolves both watches of the lane), so the delivery records
  // the scheduled merge into the lane's settled map and a later lane-mate reads it
  // silent — one scheduled-merge wake per session, the one-wake rule
  // the close follows.
  laneSettles(event: WatchEvent): boolean {
    return event.type === SCHEDULED_TYPE;
  }
}
