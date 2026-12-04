// The PagerDuty boundary's parsers and the incident wake's mail: the
// incidents page and the single-incident answer, zod-shaped at the
// api's own answers, the register probe's service row, and the mail the
// render builds from the detail. The source module owns the register
// path and the pass; this module owns everything the PagerDuty api's
// own shape answers for.

import { isRecord } from "../kernel/contract.ts";
import { z } from "zod";
import { mailEnvelope } from "../../../coordinate/director/director.ts";
import type { AdoptedWatch, WatchEvent } from "../kernel/kernel.ts";

// The incident row's boundary shape: the fields a wake carries. A row
// that drifts parses to a dropped row; the answer itself failing to be
// an incident list parses to null — the pass is skipped, the wake never
// invented.
const ZIncidentRow = z.looseObject({
  id: z.string(),
  status: z.string(),
  incident_number: z.number().optional(),
  title: z.string().nullish(),
  created_at: z.string().nullish(),
  html_url: z.string().nullish(),
  service: z.looseObject({ id: z.string() }).optional(),
});

// One parsed incident, as the wake carries it.
export type ParsedIncident = {
  id: string;
  status: string;
  number?: number;
  title?: string;
  url?: string;
  createdAt?: string;
};

const parseIncidentRow = (raw: unknown): ParsedIncident | null => {
  if (!isRecord(raw)) return null;
  const parsed = ZIncidentRow.safeParse(raw);
  if (!parsed.success) return null;
  const id = parsed.data.id.trim();
  const status = parsed.data.status.trim().toLowerCase();
  if (!id || !status) return null;
  return {
    id,
    status,
    ...(Number.isInteger(parsed.data.incident_number)
      ? { number: parsed.data.incident_number }
      : {}),
    ...(typeof parsed.data.title === "string" && parsed.data.title.trim()
      ? { title: parsed.data.title.trim() }
      : {}),
    ...(typeof parsed.data.html_url === "string" && parsed.data.html_url
      ? { url: parsed.data.html_url }
      : {}),
    ...(typeof parsed.data.created_at === "string" && parsed.data.created_at
      ? { createdAt: parsed.data.created_at }
      : {}),
  };
};

// The row's own service reference, when it carries one — the wrongful
// answer's check rides it in the page parse.
const rowServiceIdOf = (raw: unknown): string | undefined => {
  if (!isRecord(raw)) return undefined;
  const service = raw.service;
  return isRecord(service) && typeof service.id === "string" && service.id
    ? service.id
    : undefined;
};

/**
 * One incidents page, parsed at the PagerDuty boundary. Null when the
 * answer is not an incident list; a row that fails to name itself is
 * left out of the page. Non-triggered rows (acknowledged, resolved) are
 * dropped here — the wire's statuses[] filter is never leaned on alone
 * (the rule the later sources carry under the same name). The row's own
 * service reference, when it carries one, must agree with the watched
 * service, so a wrongful answer never wakes the wrong director.
 */
export function parseIncidentPage(
  answer: unknown,
  service: string,
): { rows: ParsedIncident[]; served: number; more: boolean } | null {
  const list = z
    .looseObject({
      incidents: z.array(z.unknown()),
      more: z.boolean().optional(),
    })
    .safeParse(answer);
  if (!list.success) return null;
  const rows: ParsedIncident[] = [];
  for (const raw of list.data.incidents) {
    const parsed = parseIncidentRow(raw);
    if (!parsed) continue;
    if (parsed.status !== "triggered") continue;
    const rowService = rowServiceIdOf(raw);
    if (rowService && rowService !== service) continue;
    rows.push(parsed);
  }
  // The pagerduty answer carries `more` as the walk's end flag; an
  // answer without it ends the walk. `served` is the raw row count the
  // answer carried — the walk's offset advances by it, never by what
  // the read asked.
  return {
    rows,
    served: list.data.incidents.length,
    more: list.data.more === true,
  };
}

// The single incident read's answer (the prepare fetch): one incident
// row under the api's own key. Null — the wake renders without the
// row's words rather than inventing them — when the answer is not one,
// names a row that is no longer triggered, or when the read answered
// 404 and the source's prepare mapped the deletion here.
export function parseIncidentAnswer(answer: unknown): ParsedIncident | null {
  const row = isRecord(answer) ? answer.incident : null;
  const parsed = parseIncidentRow(row);
  if (!parsed || parsed.status !== "triggered") return null;
  return parsed;
}

// The register probe's service row: the api's own shape, read only for
// the id the probe confirms — the service the caller asked for must be
// the service the answer names.
const ZServiceAnswer = z.looseObject({
  service: z.looseObject({ id: z.string() }),
});

export function parseServiceAnswer(answer: unknown, service: string): boolean {
  const parsed = ZServiceAnswer.safeParse(answer);
  return parsed.success && parsed.data.service.id === service;
}

// The incident wake: one per new incident id, carried by the incident's
// own words — its id and number, its title, its url, its trigger time —
// read in prepare before the stamp write. A detail without them (the
// incident deleted from PagerDuty between the poll and the read, or an
// answer that drifted) renders the wake without those lines: the id is
// the news, never invented.
export function incidentMail(
  watch: AdoptedWatch,
  event: WatchEvent,
  detail: unknown,
): string {
  const incident = (detail as { incident?: ParsedIncident | null } | null)
    ?.incident;
  const lines = [
    "PagerDuty mail — incident",
    `watch ${watch.id} — ${watch.kind} ${watch.ref}${
      watch.note ? ` — ${watch.note}` : ""
    }`,
    "",
    incident?.number !== undefined
      ? `incident ${incident.id} (#${incident.number}) — triggered`
      : `incident ${event.id} — triggered`,
  ];
  if (incident?.title) lines.push(`title ${incident.title}`);
  if (incident?.url) lines.push(`url ${incident.url}`);
  if (incident?.createdAt) lines.push(`triggered at ${incident.createdAt}`);
  return mailEnvelope(lines);
}
