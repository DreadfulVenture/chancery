// The Forgejo wakes' mail builders and the event views they read: the
// verdict's mail (job states, the failing job's log tail), the
// lifecycle's close mail, and the review mail — byte for byte today's
// mails. The log unwrapping (the runner's timestamp and ANSI output
// prefixes) rides beside them.

import { mailEnvelope } from "../../../coordinate/director/director.ts";

export const jobsLine = (jobs) =>
  Array.isArray(jobs) && jobs.length
    ? jobs
        .map((job) => [job?.name, job?.status].filter(Boolean).join(" ").trim())
        .filter(Boolean)
        .join(", ")
    : null;

// The runner prefixes every log line with a timestamp and action output
// can carry ANSI color; the mail shows the real lines.
const LOG_TAIL_LINES = 8;
const TIMESTAMP_PREFIX = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z\s*/;
// The matcher needs the real ESC byte: a control character in a regex is
// the point here — the rule flags it, so this line is exempted inline.
// oxlint-disable-next-line no-control-regex
const ANSI_CODES = /\x1b\[[0-9;]*[A-Za-z]/g;

export function unwrapLog(text) {
  return String(text)
    .split(/\r?\n/)
    .map((line) =>
      line.replace(ANSI_CODES, "").replace(TIMESTAMP_PREFIX, "").trimEnd(),
    )
    .filter((line) => line.trim() !== "")
    .slice(-LOG_TAIL_LINES);
}

// The terminal marker a pr close carries: the lifecycle word the
// mail and the marker key both read.
export const LIFECYCLE = "closed";

const runLine = (run) => {
  const number = Number.isInteger(run?.index_in_repo)
    ? `(#${run.index_in_repo})`
    : "";
  return `run ${run?.id ?? "?"} ${number} — ${run?.status ?? "unknown status"}`.replace(
    /\s+/g,
    " ",
  );
};

// The run's duration as the mail reads it: the api answers int64
// nanoseconds, so the human duration is the render ("1m24s"); the rows'
// string form renders as it arrived.
const durationText = (duration: string | number): string => {
  if (typeof duration !== "number") return String(duration);
  if (!Number.isFinite(duration) || duration < 0) return String(duration);
  const seconds = duration / 1_000_000_000;
  if (seconds >= 60) {
    const minutes = Math.floor(seconds / 60);
    const rest = Math.round(seconds - minutes * 60);
    return rest === 60 ? `${minutes + 1}m0s` : `${minutes}m${rest}s`;
  }
  if (seconds >= 10) return `${Math.round(seconds)}s`;
  return `${Math.round(seconds * 10) / 10}s`;
};

const describeWatch = (watch) =>
  `${watch.kind} ${watch.ref} on ${watch.repo}${
    watch.note ? ` — ${watch.note}` : ""
  }`;

export function verdictMail(watch, run, jobsText, tail) {
  const lines = [
    "Forgejo mail — watch verdict",
    `watch ${watch.id} — ${describeWatch(watch)}`,
    "",
    runLine(run),
  ];
  if (run?.html_url) lines.push(`url ${run.html_url}`);
  if (run?.commit_sha) lines.push(`sha ${run.commit_sha}`);
  if (run?.duration) lines.push(`duration ${run.duration}`);
  if (jobsText) lines.push(`jobs: ${jobsText}`);
  if (String(run?.status ?? "").toLowerCase() === "failure") {
    if (tail) {
      lines.push("", `last lines of job "${tail.job}":`);
      for (const line of tail.lines) lines.push(`  ${line}`);
    } else {
      lines.push("", "(the failing job's log could not be fetched)");
    }
  }
  return mailEnvelope(lines);
}

// A pr watch's one terminal mail, before the watch dissolves: the repo,
// the PR index, the terminal state, and the merge/closed timestamp when
// the server carries one.
export function lifecycleMail(watch, how, at) {
  const lines = [
    "Forgejo mail — watch closed",
    `watch ${watch.id} — ${describeWatch(watch)}`,
    "",
    at
      ? `PR ${watch.repo}#${watch.ref} closed: ${how} at ${at}`
      : `PR ${watch.repo}#${watch.ref} closed: ${how}`,
  ];
  return mailEnvelope(lines);
}

// The pr watch's base-move wake (DV-665): one per base sha the watch
// has not already carried as a spent marker — the base moved under the
// PR, and the merge may conflict. The marker key rides the event id:
// every base sha the watch has baselined is a delivered marker, so a
// new sha is the move and an unchanged one spends nothing.
export const BASE_TYPE = "base";
export const baseMarkerOf = (sha) => `base-${sha}`;
export const baseEventOf = (sha) => ({
  id: baseMarkerOf(sha),
  type: BASE_TYPE,
  fields: [{ kind: "ref", name: "base", value: sha }],
});

// The pr watch's mergeable wake (DV-812): one per flip of the record's
// mergeable field, deduped on the row's last seen value — the wake
// condition is the fresh boolean differing from the field, and the
// field's rewrite rides the delivery's own stamp write, moving only
// when the write commits. The event id carries the observation's time
// and nothing derived from the value: a delivered marker can never
// absorb a later legitimate wake, and a retried delivery re-emits a
// fresh id that marks and mails on its own.
export const MERGEABLE_TYPE = "mergeable";
export const mergeableEventOf = (mergeable: boolean, url?: string) => ({
  id: `mergeable-${Date.now()}`,
  type: MERGEABLE_TYPE,
  fields: [
    {
      kind: "status",
      name: "mergeable",
      value: mergeable ? "mergeable" : "conflicts",
    },
    ...(url ? [{ kind: "url", name: "pr-url", value: url }] : []),
  ],
});

// The copy names the transition the row's own last seen value backs:
// every wake renders only when the row carried a value, and the flip
// the mail describes is the row's own observation.
export function mergeableMail(watch, url, mergeable) {
  const lines = [
    "Forgejo mail — watch mergeable",
    `watch ${watch.id} — ${describeWatch(watch)}`,
    "",
    mergeable
      ? `PR ${watch.repo}#${watch.ref} is mergeable again — the conflicts resolved`
      : `PR ${watch.repo}#${watch.ref} no longer mergeable — the merge now conflicts`,
  ];
  if (url) lines.push(`url ${url}`);
  return mailEnvelope(lines);
}

// The scheduled-merge wake (DV-787): the operator scheduled the pull request
// to auto merge when checks succeed — one wake per timeline row the
// watch has not spent, carrying the scheduler's login and the row's
// timestamp when the surface named them. The marker keys are prefixed
// (`scheduled-…`): a bare numeric timeline id could collide with a bare
// numeric run id in the same delivered map and falsely mark a run
// spent.
export const SCHEDULED_TYPE = "scheduled";
export const scheduledMarkerOf = (id: number) => `scheduled-${id}`;

// The scheduled-merge read's floor marker (DV-787): the timeline pages ascending
// from its oldest row, so the read bounds itself with `since` — the
// floor is the newest row time the watch has bounded, written at the
// register baseline, at the pending spend, and at each scheduled-merge delivery
// (the source's annotate). One floor marker per watch: the write drops
// the previous one.
export const scheduledFloorMarkerOf = (at: string) => `scheduled-since-${at}`;

export const scheduledEventOf = (scheduled) => ({
  id: scheduledMarkerOf(scheduled.id),
  type: SCHEDULED_TYPE,
  fields: [
    {
      kind: "status",
      name: "scheduled",
      value: "auto merge when checks succeed",
    },
    ...(scheduled.scheduler
      ? [{ kind: "ref", name: "scheduler", value: scheduled.scheduler }]
      : []),
    ...(scheduled.at
      ? [{ kind: "measure", name: "scheduled-at", value: scheduled.at }]
      : []),
  ],
});

export function scheduledMail(watch, scheduler, at) {
  const lines = [
    "Forgejo mail — watch merge scheduled",
    `watch ${watch.id} — ${describeWatch(watch)}`,
    "",
    `PR ${watch.repo}#${watch.ref} scheduled to auto merge when checks succeed${
      scheduler ? ` by ${scheduler}` : ""
    }${at ? ` at ${at}` : ""}`,
  ];
  return mailEnvelope(lines);
}

export function baseMail(watch, sha) {
  const lines = [
    "Forgejo mail — watch base move",
    `watch ${watch.id} — ${describeWatch(watch)}`,
    "",
    `the base moved under the PR: now ${sha} — the merge may conflict`,
  ];
  return mailEnvelope(lines);
}

// The pr-reviews wake: one per new review id, carried by reviewer, review
// state, review id, and the repo#pr it landed on. A wake is a prompt, not
// a re-run — the mail names the review; the woken session reads it.
export function reviewMail(watch, review) {
  const lines = [
    "Forgejo mail — watch review",
    `watch ${watch.id} — ${describeWatch(watch)}`,
    "",
    `review ${review.id} by ${review.reviewer} — ${review.state} on ${watch.repo}#${watch.ref}`,
  ];
  if (review.url) lines.push(`url ${review.url}`);
  return mailEnvelope(lines);
}

// The event views the renders read: the privacy contract's fields, laid
// back out under the mail builders' own names. A field the event does
// not carry reads as undefined — the same absence the REST row's
// optional fields had.
export const eventValue = (event, name) =>
  event.fields.find((field) => field.name === name)?.value;

export const runViewOf = (event) => {
  const index = eventValue(event, "index");
  return {
    id: event.id,
    status: eventValue(event, "run-status"),
    html_url: eventValue(event, "run-url"),
    commit_sha: eventValue(event, "sha"),
    duration: eventValue(event, "duration"),
    index_in_repo: index !== undefined ? Number(index) : undefined,
  };
};
// The events the source's poll answers: the poll's reads, laid onto the
// kernel's privacy contract — id, ref, url, status, measure, and no
// free-text field. The event id is the delivered marker's key, exactly
// the key the stamp rows have always carried. A field's name is the
// source's own label for it (structural, not content).
export const runEventOf = (run) => ({
  id: String(run.id),
  type: "run",
  fields: [
    { kind: "id", name: "run", value: String(run.id) },
    { kind: "status", name: "run-status", value: run.status },
    ...(run.html_url
      ? [{ kind: "url", name: "run-url", value: run.html_url }]
      : []),
    ...(run.commit_sha
      ? [{ kind: "ref", name: "sha", value: run.commit_sha }]
      : []),
    ...(run.duration
      ? [
          {
            kind: "measure",
            name: "duration",
            value: durationText(run.duration),
          },
        ]
      : []),
    ...(Number.isInteger(run.index_in_repo)
      ? [
          {
            kind: "measure",
            name: "index",
            value: String(run.index_in_repo),
          },
        ]
      : []),
  ],
});

export const reviewEventOf = (review) => ({
  id: String(review.id),
  type: "review",
  fields: [
    { kind: "id", name: "review", value: String(review.id) },
    // The reviewer's login: an identity pointer into the source — who,
    // never what they wrote. The agent fetches content on demand.
    { kind: "ref", name: "reviewer", value: review.reviewer },
    { kind: "status", name: "review-state", value: review.state },
    ...(review.url
      ? [{ kind: "url", name: "review-url", value: review.url }]
      : []),
  ],
});

export const lifecycleEventOf = (life) => ({
  id: LIFECYCLE,
  type: "closed",
  terminal: true,
  fields: [
    { kind: "id", name: "lifecycle", value: LIFECYCLE },
    { kind: "status", name: "how", value: life.how },
    ...(life.at
      ? [{ kind: "measure", name: "closed-at", value: life.at }]
      : []),
  ],
});

// The repo watch's wakes (DV-796): one per newly opened PR on the
// watched repo, one per new head sha on an open PR. The mails carry the
// PR's number, the head shas the diff saw (the push names the sha the
// watch last carried, when it knows one), and the PR's url.
export const PR_OPEN_TYPE = "pr-open";
export const PR_HEAD_TYPE = "pr-head";

export function prOpenMail(watch, open) {
  const lines = [
    "Forgejo mail — watch repo PR opened",
    `watch ${watch.id} — ${describeWatch(watch)}`,
    "",
    `PR ${watch.repo}#${open.pr} opened`,
  ];
  if (open.sha) lines.push(`sha ${open.sha}`);
  if (open.url) lines.push(`url ${open.url}`);
  return mailEnvelope(lines);
}

export function prHeadMail(watch, push) {
  const lines = [
    "Forgejo mail — watch repo head pushed",
    `watch ${watch.id} — ${describeWatch(watch)}`,
    "",
    `PR ${watch.repo}#${push.pr} head pushed`,
  ];
  if (push.prevSha) {
    lines.push(`sha ${push.prevSha} → ${push.sha}`);
  } else {
    lines.push(`sha ${push.sha} (first push seen)`);
  }
  if (push.url) lines.push(`url ${push.url}`);
  return mailEnvelope(lines);
}

// The branch watch's silent dissolve at the branch's death: the same
// shape the github source's branch dissolve rides — the merged branch is
// not actionable news, no mail is rendered or sent, and the row leaves
// with no forget owed. The how field rides only for the dissolve's
// debug line.
export const GONE = "gone";

export const branchGoneEventOf = () => ({
  id: GONE,
  type: "closed",
  terminal: true,
  silent: true,
  fields: [
    { kind: "id", name: "lifecycle", value: GONE },
    { kind: "status", name: "how", value: "branch absent on the forge host" },
  ],
});
