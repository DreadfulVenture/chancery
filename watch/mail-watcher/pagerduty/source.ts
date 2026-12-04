// The PagerDuty source (PRJ-426), on the kernel's source contract: a
// session registers a pagerduty watch — the PD service id as the ref,
// the literal "pagerduty" as the repo — and the poll pass reads that
// service's triggered incidents, waking the registering session once
// per incident id, ever. The config-mapped services list is gone: what
// is watched is who registered, so a session that moves re-arms on the
// new one and a lane with no live session simply has no registration —
// the incident stays in PagerDuty until a session registers.
//
// The register path probes the service at arm time: one GET against
// the configured url, and a service that is not there (HTTP 404) fails
// the register named — the loud-at-register failure beats a first poll
// that fails named on a bad id. A probe that cannot run (an outage, a
// rate limit) does not block arming: the register proceeds and the
// first poll names the read. The probe is the register-time validation
// the Forgejo kinds leave to their polls; the ref here is an opaque
// upstream id no shape check can catch a typo in, so the one cheap read
// buys the answer.
//
// No baseline spend: the opposite of the slack source's spent backlog.
// An incident already triggered when the watch registers wakes with the
// first pass — a live fire is the director's business however old it
// is — and after that the delivered markers (the kernel's, on the
// registering session's stamp) keep every later pass to one wake.
//
// The poll carries the discipline PRJ-426 settled: the triggered-only
// filter rides the wire and is re-checked after the read (the
// statuses[] rule), every answer passes zod at the boundary, the walk
// pages on the offset under a page cap and a 30-day `since` pin, and
// the leg's pass budget bounds how much of the pass the PagerDuty reads
// may start — stashed on the pass's memo, one deadline shared by every
// pagerduty watch in the pass. A budget spent mid-walk still settles
// what the walk read (the wake set is the read's, never the budget's);
// a page cap or an unreadable answer skips the pass instead, so the
// next pass reads the walk from its start. Mark-first, mail-second is
// the kernel's own delivery discipline.
//
// The wake's words (the incident's number, title, url, trigger time)
// are not event fields — the event is the privacy contract, pointer
// data and machine status only — so the detail read in prepare() (one
// GET /incidents/{id}, before the stamp write, today's read-before-mark
// order) carries them, the slack source's message-body channel. A
// deleted incident renders the wake without its words; a read that
// fails leaves the marker unspent and the next pass retries — a retry
// could still fetch what a loss line would have spent.

import type {
  AdoptedWatch,
  Debug,
  DeliverCheckpoint,
  PassContext,
  RegisterRequest,
  WatchCursor,
  WatchEvent,
  WatchRowSeed,
} from "../kernel/kernel.ts";
import { WatchSource } from "../kernel/source.ts";
import {
  incidentMail,
  parseIncidentAnswer,
  parseIncidentPage,
  parseServiceAnswer,
  type ParsedIncident,
} from "./parse.ts";
import { pagerdutyClient, readConfig } from "./config.ts";

const PD_KIND = "pagerduty";
// The incidents read's page: the route's own maximum.
const PD_INCIDENTS_PER_READ = 100;
// The walk's page cap: 1000 triggered incidents, then the pass reads no
// further and says so. The route's date range is pinned by the `since`
// below, so a service that outruns the cap is pathological; the
// delivered markers keep the ids it did read to one wake.
const PD_INCIDENT_PAGES = 10;
// The leg's pass budget: the most time the PagerDuty reads may spend
// STARTING inside one shared poll pass — the other sources' watches and
// the projection sync share that pass and wait behind it, and with each
// page carrying its own 15s timeout the unbounded worst case is
// watches × pages × 15s. The check runs before each page read and never
// after, so the bound is the deadline plus the one read already in
// flight. A walk that reaches the budget stops reading and says so;
// everything it already read still settles.
const PD_LEG_BUDGET_MS = 60_000;
// The budget's per-pass deadline rides the pass's read memo, shared by
// every pagerduty watch in the pass — the first watch of the pass sets
// it, the rest read it.
const PD_BUDGET_KEY = "pagerduty pass deadline";
// The read's date window: the request carries `since` set to now minus
// this window, so what the read can serve is bounded by this code, not
// by the route's documented default (the route's own window reads
// "Maximum range is 6 months and default is 1 month"; read 2026-11-19).
// A marker written at t was read under this window, so its incident's
// creation sat inside it.
const PD_READ_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

// The reads the source polls and probes with, over the client (the
// slack source's injected-reads shape): the incidents page, the single
// incident, and the service row the register probe confirms.
export type PagerDutyReads = {
  triggeredOf: (
    service: string,
    opts: { since: string; limit: number; offset: number },
  ) => Promise<unknown>;
  incidentOf: (incidentId: string) => Promise<unknown>;
  serviceOf: (serviceId: string) => Promise<unknown>;
};

export const pagerdutyReads = (config: {
  token: string;
  url: string;
}): PagerDutyReads => {
  const client = pagerdutyClient(config);
  return {
    triggeredOf: (service, opts) =>
      client.get("/incidents", {
        "statuses[]": "triggered",
        "service_ids[]": service,
        since: opts.since,
        limit: opts.limit,
        offset: opts.offset,
      }),
    incidentOf: (incidentId) => client.get(`/incidents/${incidentId}`),
    serviceOf: (serviceId) => client.get(`/services/${serviceId}`),
  };
};

export type PagerDutySourceDeps = {
  reads: PagerDutyReads;
  debug: Debug;
  /**
   * The leg's pass budget in milliseconds, for tests; the deployment
   * rides the module constant (the composition passes nothing here).
   */
  legBudgetMs?: number;
};

export class PagerDutySource extends WatchSource {
  readonly id = "pagerduty";

  private readonly reads: PagerDutyReads;
  /** The leg's pass budget: the module constant unless a test set one. */
  private readonly legBudgetMs: number;

  // One named line per service per state change (the projection's
  // noteSync pattern): a read failure or the budget's stop says when it
  // changes and clears when the service reads healthy again.
  private readonly lastWhy = new Map<string, string>();

  constructor(deps: PagerDutySourceDeps) {
    super(deps.debug);
    this.reads = deps.reads;
    this.legBudgetMs = deps.legBudgetMs ?? PD_LEG_BUDGET_MS;
  }

  /** The budget as the log lines name it. */
  get budgetLabel(): string {
    return this.legBudgetMs >= 1000
      ? `${Math.round(this.legBudgetMs / 1000)}s`
      : `${this.legBudgetMs}ms`;
  }

  private noteWhy(service: string, why: string) {
    if (!why) {
      this.lastWhy.delete(service);
      return;
    }
    if (this.lastWhy.get(service) !== why) {
      this.lastWhy.set(service, why);
      console.error(
        `[forgejo-watcher] the pagerduty read for service ${service} keeps its pass: ${why}`,
      );
    }
  }

  kinds(): readonly string[] {
    return [PD_KIND];
  }

  // The kernel calls ready once at construction with the watcher options
  // block. The composer has already built the source only when readConfig
  // answered, so this re-read cannot fail in the deployed shape; it still
  // answers honestly when it would. The module readConfig — null for an
  // absent or unusable block, its own line said — throws here, and the
  // base's ready gate maps the throw to the verdict the kernel says.
  protected readConfig(watcherOptions: unknown): unknown {
    const config = readConfig(watcherOptions);
    if (!config) {
      throw new Error(
        "its config block is absent or unusable (its own line above said which)",
      );
    }
    return config;
  }

  // The register request's validation for this source's kind: the kernel
  // routes kind "pagerduty" here by the registering kind (each source
  // owns its kinds and their validation). Bad arguments throw for the
  // tool to surface. The message is this source's own pinned wording, so
  // the base's kind check does not serve it.
  //
  // The service probe rides the register: one GET against the configured
  // url, and a service that is not there fails the register named. A
  // probe that cannot run (an outage, a rate limit) does not block
  // arming — the register proceeds, and the first poll names the read.
  async normalize(req: RegisterRequest): Promise<WatchRowSeed> {
    const kind = String(req.kind || "").trim();
    if (kind !== PD_KIND) {
      throw new Error(
        `watcher_register: kind must be "pagerduty" (got ${JSON.stringify(req.kind)})`,
      );
    }
    const note = this.normalizeNote(req);
    // repo is the literal "pagerduty" (the watched system — and a shape
    // the projection's repo sweep, which filters on owner/name, never
    // mistakes for a repository); ref is the PagerDuty service id, and
    // nothing else identity-wise.
    const repo = String(req.repo || "").trim();
    if (repo !== "pagerduty") {
      throw new Error(
        `watcher_register: for kind pagerduty, repo must be "pagerduty" (got ${JSON.stringify(req.repo)})`,
      );
    }
    const ref = String(req.ref || "").trim();
    if (!ref || ref.length > 200) {
      throw new Error("watcher_register: ref must be the PagerDuty service id");
    }
    const seed: WatchRowSeed = { kind, repo, ref, note };
    let answer: unknown;
    try {
      answer = await this.reads.serviceOf(ref);
    } catch (error) {
      const message = String((error as Error)?.message ?? error);
      if (/\bHTTP 404\b/.test(message)) {
        throw new Error(
          `watcher_register: no PagerDuty service ${JSON.stringify(ref)} at the configured url (HTTP 404)`,
        );
      }
      this.debug("register.probe.unread", { ref, error: message });
      return seed;
    }
    if (!parseServiceAnswer(answer, ref)) {
      throw new Error(
        `watcher_register: no PagerDuty service ${JSON.stringify(ref)} at the configured url (the answer named another service)`,
      );
    }
    return seed;
  }

  // The PagerDuty kind spends no baseline: an incident already triggered
  // at register is a live fire and wakes with the first pass. The base's
  // template never calls this for a non-baseline kind; the shape answers
  // nothing spent.
  protected async readBaseline(
    _seed: WatchRowSeed,
  ): Promise<Record<string, boolean>> {
    return {};
  }

  // The poll read: the walk pages on the offset to the answer's end, the
  // wire's filters re-checked after every page, under the page cap and
  // the pass's budget. An incident the markers already spent is not a
  // candidate; everything else wakes once, the kernel marking it before
  // the mail goes out.
  async poll(
    watch: AdoptedWatch,
    cursor: WatchCursor,
    pass: PassContext,
  ): Promise<WatchEvent[] | null> {
    const service = watch.ref;
    const deadline = this.deadlineOf(pass);
    const since = new Date(Date.now() - PD_READ_WINDOW_MS).toISOString();
    const walk = await this.walk(service, deadline, since);
    this.noteWhy(service, walk.why);
    // A page cap or an unreadable answer leaves this pass's rows
    // unwoken — the next pass reads the walk from its start, where the
    // markers eat what they already settled. The budget is not one of
    // those: what the walk read before it stopped still settles, so the
    // wake set stays the read's and the bound defers nothing it read.
    if (!walk.complete) return null;
    return this.eventsOf(walk.rows, cursor);
  }

  // The pass's shared budget deadline: the first pagerduty watch of the
  // pass sets it on the pass's read memo, the rest read it — one budget
  // spanning every pagerduty read in the pass.
  private deadlineOf(pass: PassContext): number {
    const held = pass.memo.get(PD_BUDGET_KEY);
    if (typeof held === "number") return held;
    const deadline = Date.now() + this.legBudgetMs;
    pass.memo.set(PD_BUDGET_KEY, deadline);
    return deadline;
  }

  // The walk: one service's triggered-incidents pages, read to the
  // answer's end, the page cap, the budget, or the first unreadable
  // page. `complete` says whether the rows it read settle: true for a
  // walk that ended (normally, or at the budget — the wake set is the
  // read's, never the budget's), false for a cap or an unreadable
  // answer, whose pass skips. `why` is the incompleteness's named line,
  // the empty string for a walk that ended on its own.
  private async walk(
    service: string,
    deadline: number,
    since: string,
  ): Promise<{ rows: ParsedIncident[]; complete: boolean; why: string }> {
    const rows: ParsedIncident[] = [];
    let offset = 0;
    for (let page = 0; page < PD_INCIDENT_PAGES; page += 1) {
      if (Date.now() >= deadline) {
        return {
          rows,
          complete: true,
          why: `the pagerduty leg ran out its ${this.budgetLabel} pass budget; the walk reads no further this pass`,
        };
      }
      const read = await this.readPage(service, since, offset);
      if ("failed" in read) return { rows, complete: false, why: read.failed };
      rows.push(...read.page.rows);
      // The walk's end: the answer's `more` flag saying the list ended,
      // or an empty page — a pager that claims `more` past nothing is
      // not walked further. The offset advances by the rows the answer
      // served, not by what the read asked: the route's own page size
      // governs the answer, and walking by the asked limit would skip
      // whatever a clamp left out.
      if (!read.page.more || read.page.served === 0) {
        return { rows, complete: true, why: "" };
      }
      offset += read.page.served;
    }
    // The page cap: the pass reads no further and says so.
    return {
      rows,
      complete: false,
      why: `the triggered incidents ran past ${PD_INCIDENT_PAGES} reads of ${PD_INCIDENTS_PER_READ}; the pass reads no further`,
    };
  }

  // One page's read, parsed at the boundary. Either the parsed page or
  // the named line its read failed with.
  private async readPage(
    service: string,
    since: string,
    offset: number,
  ): Promise<
    | {
        page: { rows: ParsedIncident[]; served: number; more: boolean };
      }
    | { failed: string }
  > {
    let answer: unknown;
    try {
      answer = await this.reads.triggeredOf(service, {
        since,
        limit: PD_INCIDENTS_PER_READ,
        offset,
      });
    } catch (error) {
      return {
        failed: `the incidents read failed: ${(error as Error)?.message ?? error}`,
      };
    }
    const parsed = parseIncidentPage(answer, service);
    if (!parsed) {
      return {
        failed: "the incidents answer did not parse as an incident list",
      };
    }
    return { page: parsed };
  }

  // The wake candidates from one walk: the parsed triggered rows the
  // markers have not spent — the marker check reads the cursor's own
  // map through its own keys only, so an id that shadows a prototype
  // member neither reads as spent nor writes into it at the kernel's
  // settle. A candidate that re-serves is eaten by its marker there.
  private eventsOf(rows: ParsedIncident[], cursor: WatchCursor): WatchEvent[] {
    const events: WatchEvent[] = [];
    for (const row of rows) {
      if (this.isSpent(cursor, row.id)) continue;
      events.push({ id: row.id, type: "incident", fields: [] });
    }
    return events;
  }

  // The incident's words: one read before the stamp write (the kernel
  // calls prepare first). The detail is opaque to the kernel and rides
  // to render. An incident the api no longer carries (deleted between
  // the poll and the read) reads as null — the wake renders without its
  // words and marks once, because a retry could not fetch it either.
  // A read that fails (an outage, a timeout) throws instead of
  // answering: the kernel's per-watch catch keeps the marker unspent,
  // and the incident re-reads on the next pass — rendering a loss line
  // would spend words a retry could still fetch.
  async prepare(watch: AdoptedWatch, event: WatchEvent) {
    let answer: unknown;
    try {
      answer = await this.reads.incidentOf(event.id);
    } catch (error) {
      this.debug("incident.unread", {
        id: watch.id,
        incident: event.id,
        error: String(error),
      });
      throw error;
    }
    return { incident: parseIncidentAnswer(answer) };
  }

  render(watch: AdoptedWatch, event: WatchEvent, detail: unknown): string {
    return incidentMail(watch, event, detail);
  }

  debugOp(
    checkpoint: DeliverCheckpoint,
    watch: AdoptedWatch,
    event: WatchEvent,
  ) {
    return {
      op: `incident.${checkpoint}`,
      attrs: { id: watch.id, incident: event.id },
    };
  }
}
