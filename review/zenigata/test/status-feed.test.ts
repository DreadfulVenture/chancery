// The feed family's scenarios, split from the status suite (PRJ-582).

import { makeReviewRequested } from "../src/adapters/forge-double.js";
import {
  ADAPTER_TOKEN,
  EVENT_TOKEN,
  PR,
  REPO,
  happyScript,
  intakeUrl,
  postReviewEvent,
  waitFor,
} from "./helpers.js";
import { describe, expect, it } from "vitest";
import { harness, fetchPage } from "./status-helpers.js";

describe("the page feed's forge inputs", () => {
  it("the forge URL rides the feed; the UI composes the PR links from it", async () => {
    const h = await harness({ script: happyScript() });
    const releaseGets = h.forge.parkGetPullRequests();
    const event = makeReviewRequested({ repo: REPO, pr: PR });
    const posted = await h.source.postToIntake(
      intakeUrl(h),
      EVENT_TOKEN,
      event,
    );
    expect(posted.status).toBe(202);
    await waitFor(() => h.forge.parkedGets === 1);

    const page = await fetchPage(h);
    expect(page.forgeUrl).toBe("https://forge.invalid");
    expect(page.sessions[0]).toMatchObject({ repo: REPO, pr: PR });

    releaseGets();
    await h.handle.awaitSettled(event.eventId);
    // The settled run links from the same feed, and the dropped-start
    // rows ride it too.
    const done = await fetchPage(h);
    expect(done.forgeUrl).toBe("https://forge.invalid");
    expect(done.runs[0]).toMatchObject({ repo: REPO, pr: PR });
  });

  it("the machine contract gains nothing: no started stamp, no forge URL, no PR links, no narration on /status", async () => {
    const h = await harness({ script: happyScript() });
    await postReviewEvent(h);
    const text = await (await fetch(`${intakeUrl(h)}/status`)).text();
    expect(text).not.toContain("startedAtMs");
    expect(text).not.toContain("forgeUrl");
    expect(text).not.toContain("forge.invalid");
    expect(text).not.toContain("pulls/");
    // The narration ring is a page-only input: neither its lines nor its
    // panel's note appears on the wire.
    expect(text).not.toContain("zenigata: intake listening");
    expect(text).not.toContain("held in memory since this boot");
    // The transcript views ride the same rule: no read, no note, no
    // session id on the wire.
    expect(text).not.toContain("transcript");
    expect(text).not.toContain("sessionId");
  });
});

// ---------------------------------------------------------------------------
// The page's narration tail
// ---------------------------------------------------------------------------

describe("the page feed's narration tail", () => {
  it("carries the bot's narration since boot, with the memory-only store named", async () => {
    const h = await harness({ script: happyScript() });
    await postReviewEvent(h);
    // A skipped run narrates a line of its own; a clean posted run
    // narrates nothing beyond the boot lines.
    await postReviewEvent(h, { requesterLogin: "stranger" });

    const page = await fetchPage(h);
    // The boot's own narration is in the tail, exactly as journald
    // collected it — prefix and all.
    expect(
      page.log.some((line) =>
        line.includes(`zenigata: intake listening on port ${h.handle.port}`),
      ),
    ).toBe(true);
    // The skip's narration landed behind it.
    expect(
      page.log.some((line) =>
        line.includes(
          `zenigata: skipped ${REPO}#${PR}: requester stranger is not in the allowed logins`,
        ),
      ),
    ).toBe(true);
    // The narration is a leak surface like any other: no token rides it.
    expect(JSON.stringify(page)).not.toContain(EVENT_TOKEN);
    expect(JSON.stringify(page)).not.toContain(ADAPTER_TOKEN);
  });

  it("the reviewer session's turns stay out of the ring — the transcript view reads them through the driver instead", async () => {
    const h = await harness({ script: happyScript() });
    await postReviewEvent(h);

    const page = await fetchPage(h);
    // The scripted session's own outputs ride the session driver, never
    // the logger: the ring holds narration alone. A posted run's
    // session reaches the feed by no route — the transcript view reads
    // failed runs only.
    expect(JSON.stringify(page)).not.toContain(
      "names nothing; say what was added",
    );
    expect(JSON.stringify(page)).not.toContain("The case: two lines land");
  });
});

// ---------------------------------------------------------------------------
// The failed run's transcript view
// ---------------------------------------------------------------------------
