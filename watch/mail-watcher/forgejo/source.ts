// The Forgejo source: the family's source-contract class (the kernel's
// WatchSource). The class is the shell — its kinds and claim group, the
// register validation's kind-specific half, and the contract methods'
// delegations to the domain's poll modules beside it:
//
// - reads.ts — the REST reads' and the ingest half's shared shapes;
// - reviews.ts — the pr-reviews watch's poll pass and its register-time
//   baseline read;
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
  type WatchCursor,
  type WatchEvent,
  type WatchRowSeed,
} from "../kernel/kernel.ts";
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
  reviewMail,
  runViewOf,
  verdictMail,
  lifecycleMail,
  baseMail,
  LIFECYCLE,
} from "./mail.ts";
import {
  webhookRunSpent,
  webhookPrMarkerKey,
  reviewDedupeId,
} from "./webhook.ts";
import { reviewsPollOf, readBaselineOf } from "./reviews.ts";
import { pollRun, pollHead, pollComposite, COMPOSITE_KIND } from "./head.ts";
import { prepareOf } from "./prepare.ts";
import type { ForgejoIngest, ForgejoReads } from "./reads.ts";

const WATCH_KINDS = new Set([
  "run",
  "pr",
  "branch",
  "pr-reviews",
  COMPOSITE_KIND,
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
    } else if (!/^\d+$/.test(ref)) {
      throw new Error(
        `watcher_register: ref must be a numeric ${kind} ${kind === "run" ? "id" : "index"} (got ${JSON.stringify(req.ref)})`,
      );
    }
    const note = this.normalizeNote(req);
    return { kind, repo, ref, note };
  }

  // The register baselines: the pr-reviews watch spends the reviews the
  // PR already carries, the pr watch stamps the base sha it starts on —
  // the base-move wake's first sighting, spent silently (DV-665) — and
  // the pr-ci composite spends both the reviews the PR already carries
  // and the head's already-terminal runs; its head's in-flight run at
  // register is followed, not spent (DV-674's backlog rule).
  // The kinds whose register reads one, and the read itself.
  protected baselineKinds(): readonly string[] {
    return ["pr-reviews", "pr", COMPOSITE_KIND];
  }

  protected async readBaseline(
    seed: WatchRowSeed,
  ): Promise<Record<string, boolean> | null> {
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
    const [owner, repo] = watch.repo.split("/");
    if (watch.kind === "pr-reviews") {
      return reviewsPollOf(this.host(), watch, cursor, pass, owner, repo);
    }
    if (watch.kind === COMPOSITE_KIND) {
      return pollComposite(this.host(), watch, cursor, pass, owner, repo);
    }
    if (watch.kind === WAIT_REVIEW_KIND)
      return waitPollOf(this, watch, cursor, pass, owner, repo);
    if (watch.kind === "run") {
      return pollRun(this.host(), watch, cursor, owner, repo);
    }
    return pollHead(this.host(), watch, cursor, owner, repo);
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
  // reads, the receive-side queue, and the family's debug surface.
  private host(): {
    debug: Debug;
    reads: ForgejoReads;
    ingest: ForgejoIngest | null;
  } {
    return { debug: this.debug, reads: this.reads, ingest: this.ingest };
  }

  // The verdict's detail reads, delegated to prepare.ts — nothing but
  // the mail follows the stamp write.
  async prepare(watch: AdoptedWatch, event: WatchEvent) {
    return prepareOf({ debug: this.debug, reads: this.reads }, watch, event);
  }

  // The verdicts, byte for byte the mail builders' mails: the event's
  // fields laid back out under the builders' own names, the detail (the
  // job states and the log tail) exactly as prepare read it.
  render(watch: AdoptedWatch, event: WatchEvent, detail: unknown): string {
    if (event.type === "run") {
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
    return lifecycleMail(
      watch,
      eventValue(event, "how"),
      eventValue(event, "closed-at"),
    );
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
  // pr watch's close.
  debugOp(
    checkpoint: DeliverCheckpoint,
    watch: AdoptedWatch,
    event: WatchEvent,
  ) {
    if (event.terminal) {
      if (checkpoint === "unstamped") {
        return { op: "lifecycle.unstamped", attrs: { id: watch.id } };
      }
      return {
        op: `lifecycle.${checkpoint}`,
        attrs: { id: watch.id, how: eventValue(event, "how") },
      };
    }
    const stem =
      event.type === "run"
        ? "verdict"
        : event.type === "base"
          ? "base"
          : "review";
    const attrs =
      event.type === "run"
        ? { id: watch.id, run: event.id }
        : event.type === "base"
          ? { id: watch.id, base: eventValue(event, "base") }
          : { id: watch.id, review: event.id };
    return { op: `${stem}.${checkpoint}`, attrs };
  }
}
