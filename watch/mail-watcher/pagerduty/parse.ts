// The PagerDuty boundary's parsers and the incident wake's mail: the
// incidents page, zod-shaped at the api's own answer, and the mail the
// row renders. The source module owns the pass; this module owns
// everything the PagerDuty api's own shape answers for.

import { isRecord } from "../kernel/contract.ts";
import { z } from "zod";
import { mailEnvelope } from "../../../coordinate/director/director.ts";
import type { PagerDutyServiceEntry } from "./config.ts";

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

/**
 * One incidents page, parsed at the PagerDuty boundary. Null when the
 * answer is not an incident list; a row that fails to name itself is
 * left out of the page. Non-triggered rows (acknowledged, resolved) are
 * dropped here — the wire's statuses[] filter is never leaned on alone.
 * The row's own service reference, when it carries one, must agree with
 * the watched service, so a wrongful answer never wakes the wrong
 * director.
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
    if (!isRecord(raw)) continue;
    const parsed = ZIncidentRow.safeParse(raw);
    if (!parsed.success) continue;
    const id = parsed.data.id.trim();
    const status = parsed.data.status.trim().toLowerCase();
    if (!id || !status) continue;
    if (status !== "triggered") continue;
    const rowService = parsed.data.service?.id;
    if (typeof rowService === "string" && rowService && rowService !== service)
      continue;
    rows.push({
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
    });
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

// The incident wake: one per new incident id, carried by the incident's
// own words — its id and number, its title, its url, its trigger time.
export function incidentMail(
  entry: PagerDutyServiceEntry,
  rowId: string,
  incident: ParsedIncident,
): string {
  const lines = [
    "PagerDuty mail — incident",
    `watch ${rowId} — pagerduty ${entry.service}${
      entry.note ? ` — ${entry.note}` : ""
    }`,
    "",
    incident.number !== undefined
      ? `incident ${incident.id} (#${incident.number}) — triggered`
      : `incident ${incident.id} — triggered`,
  ];
  if (incident.title) lines.push(`title ${incident.title}`);
  if (incident.url) lines.push(`url ${incident.url}`);
  if (incident.createdAt) lines.push(`triggered at ${incident.createdAt}`);
  return mailEnvelope(lines);
}
