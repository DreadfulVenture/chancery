/**
 * The scripted OpenAI-compatible server the zenigata runtime compatibility
 * check spins up (PRJ-479). The packaged serve's harness config registers it
 * as a custom provider through opencode's bundled openai-compatible package,
 * so a prompt round-trip, a delegated review pass, and the reviewer's own
 * tool grants run against the real serve with no network and no credentials.
 *
 * Scripted by model name, stateless:
 *   reviewer — one assistant text turn ("runtime compat round-trip"),
 *              unless the prompt drives a tool: a delegation prompt returns
 *              a `subagent` tool call for the harness's zt-worker agent, a
 *              shell prompt returns a `shell` tool call echoing the shell
 *              marker, a toolchain prompt returns a `shell` tool call
 *              running the node and git version checks, and a docs prompt
 *              returns a `webfetch` tool call against this mock's own
 *              /docs/handbook (PRJ-496). The stamp-effect prompts (DV-615)
 *              return a `write` tool call (stamped probe and control, whose
 *              prompt carries the target path) and the git-push probe's
 *              `shell` push — refused as policy. Once the
 *              tool result is in the messages, the parent's final text
 *              names its probe, and the parent's tool-result content is
 *              recorded under GET /events as a "parent-tool" row saying
 *              whether the expected marker came back — that row is how the
 *              test asserts the file-defined reviewer's own grants won over
 *              the config floor's deny-all and how it settles the stamp's
 *              effect against the real serve.
 *   worker   — first call returns a `read` tool call for the target file
 *              (env ZT_MOCK_READ_TARGET), delayed 2s; once the tool result
 *              is in the messages it returns the child's report text. The
 *              delay is what the settle test reads: the parent's turn may
 *              only settle after the child's report landed. The tool
 *              result's content is inspected against ZT_MOCK_READ_MARKER
 *              and recorded under GET /events (kind "worker-read"), which
 *              is how the test asserts the child's read tool call succeeded
 *              under the config floor's deny-all carve-out (PRJ-479).
 *
 * Every request is recorded with a timestamp under GET /events so the test
 * can order the child's completion against the driver's settle.
 *
 * The check also points the serve's catalog source (OPENCODE_MODELS_URL) at
 * this server: GET /experimental/v2.0/api.json serves the minimal catalog
 * file, so the serve's model catalog populates and refreshes over loopback
 * with no network. GET /docs/handbook serves the local docs fake the
 * reviewer's webfetch proof fetches — loopback only, inside the harness's
 * no_proxy, never a live docs site.
 */

import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { readFileSync, writeFileSync } from "node:fs";

const FINAL_TEXT = "parent final after the subagent report";
const CHILD_TEXT = "child report text";
const CHILD_DELAY_MS = Number(process.env.ZT_MOCK_CHILD_DELAY_MS ?? 2000);
const ROUNDTRIP_TEXT = "runtime compat round-trip";

// The acceptance pass's review flow (PRJ-548): the reviewer session the
// bot's pipeline drives scripts its own chain — load the review-pr skill
// (the load that used to miss on the unwired deployment), take a shell
// look at the change, post through the deployment's forge MCP, and end
// with the status line the bookkeeping stage reads. Each hop is detected
// statelessly from the tool result the previous hop left in the
// messages, and every hop records an event row the runner asserts from.
const DIFF_MARKER = "zt-accept-diff-shot";
const REVIEW_BODY = [
  "Agent-generated:",
  "",
  "Reviewed the fixture change with the review-pr flow.",
  "",
  "The change is one line on README.md; the payload follows the format",
  "the review-pr skill carries.",
  "",
  "review-status: posted",
].join("\n");

/** The reviewer-grant probes' markers and finals: the shell command's echo,
 * the docs fake's page, and the parent text each final turn reports. */
const SHELL_MARKER = "zt-compat-shell-ok";
const DOCS_MARKER = "zt-compat-docs-fake";
const SHELL_FINAL_TEXT = "compat shell ran and returned the marker";
const DOCS_FINAL_TEXT = "compat docs page fetched and read";
const TOOLCHAIN_FINAL_TEXT = "compat toolchain ran and reported the versions";
const DOCS_PAGE = `${DOCS_MARKER}: the reviewer fetched the local docs fake`;

/**
 * The stamp-effect probes' markers and finals (DV-615): the path token the
 * write-target prompt carries, the content the write call lays down and the
 * read-back carries back as its evidence, and the parent text each probe's
 * final turn reports.
 */
const WRITE_MARKER = "zt-compat-stamp-write-ok";
const WRITE_RESULT = `${WRITE_MARKER}: the ungranted write ran under the session stamp`;
const STAMP_WRITE_FINAL_TEXT = "compat stamp write settled allow";
const CONTROL_FINAL_TEXT = "compat stamp control refused the write";
const GITPUSH_FINAL_TEXT = "compat git push refused as policy";

/** The two refusal shapes the floor's deny-all produces: a call-time
 * permission denial ("Permission denied: <action>"), and the snapshot's
 * exclusion of a tool whose action no rule allows ("No tool named ...").
 * A refusal by either shape is the policy's, never the tool failing on
 * its own. */
const refusedAsPolicy = (result: string) =>
  /permission denied|no tool named/i.test(result);

/** The request records: chat turns, their completions, one
 * "worker-read" row per child's second model call, saying whether the
 * child's `read` tool call returned the marker file's content, one
 * "parent-tool" row per reviewer probe's final call, saying whether the
 * grant's tool call returned its marker, and the acceptance pass's
 * "review-flow" rows naming each hop of the scripted review chain. */
/** The probe rows' marker: the fake memory server's recall carries it
 * back as the evidence the session's memory tool really ran (DV-626). */
const MEMORY_RECALL_MARKER = "zt-accept-memory-correction";
/** The session-start block's markers, detectable in the session's own
 * context: the fake daemon's standing doc and its matched fact, and the
 * deployment-composed floor's recall wording. */
const MEMORY_DOC_MARKER = "zt-accept-memory-doc";
const MEMORY_FACT_MARKER = "zt-accept-memory-fact";
const FLOOR_RECALL_MARKER = "Recall before substantive work";
/** The reply flow's learning marker: the answer session's
 * memory_remember content carries it, and the mock's chain keys its
 * final turn on the tool result's stored ack. */
const REPLY_LEARNING_MARKER = "zt-accept-reply-learning";

/** Whether the review chain's memory hop is scripted: boot #1's mock
 * carries the hop — the plugin-live serve's reviewer session recalls
 * between the skill load and the diff look; boot #2's ships none (a hop
 * a pluginless serve cannot settle would stall the review against the
 * run deadline). */
const MEMORY_HOPS = process.env.ZT_MOCK_MEMORY_HOPS === "1";

interface MockEvent {
  kind:
    | "chat"
    | "chat-done"
    | "worker-read"
    | "parent-tool"
    | "toolchain"
    | "review-flow";
  model?: string;
  waitedMs?: number;
  sawToolResult?: boolean;
  toolCalls?: number;
  tool?: string;
  succeeded?: boolean;
  stage?: string;
  result?: string;
  /** Whether the request carried the skills list naming review-pr. */
  skillListed?: boolean;
  /** The stamp-effect probes' tag (DV-615), naming the probe a parent-tool
   * row carries its evidence for: two of them share the write tool, so the
   * tool name alone cannot tell their rows apart. */
  probe?: string;
  /** Whether the call was refused by the permission policy: the denial text
   * the evaluator sets, distinguishable from a tool failing on its own. */
  deniedByPolicy?: boolean;
  /** The memory-in-session evidence (DV-626), recorded on every chat row:
   * whether the request's tool list carries the memory plugin's tools
   * direct by name (the arrival question the probes settle), and whether
   * the session's context carries the session-start block's and the
   * floor's markers. */
  memoryListed?: boolean;
  memoryDoc?: boolean;
  memoryFact?: boolean;
  floorRecall?: boolean;
  /** The driving turn's own words (the last user message's head), so a
   * row's consumer can tell which probe or flow the request belonged
   * to. */
  user?: string;
  at: number;
}

const events: MockEvent[] = [];

interface ChatBody {
  model: string;
  stream?: boolean;
  tools?: Array<{ type?: string; function?: { name?: string } }>;
  messages: Array<{
    role: string;
    content: unknown;
    tool_calls?: Array<{ id?: string; function?: { name?: string } }>;
  }>;
}

/** The memory arrival and delivery markers, read from one request: the
 * tool list (body.tools, the session's tool snapshot the request carries)
 * and the messages' context (the system prompt and the injections). */
function readMemoryEvidence(body: ChatBody): {
  memoryListed: boolean;
  memoryDoc: boolean;
  memoryFact: boolean;
  floorRecall: boolean;
} {
  const names = (body.tools ?? [])
    .map((t) => t?.function?.name ?? "")
    .filter(Boolean);
  const memoryListed = names.some(
    (n) => n.startsWith("memory_remember") || n === "memory_recall",
  );
  const context = JSON.stringify(body.messages);
  return {
    memoryListed,
    memoryDoc: context.includes(MEMORY_DOC_MARKER),
    memoryFact: context.includes(MEMORY_FACT_MARKER),
    floorRecall: context.includes(FLOOR_RECALL_MARKER),
  };
}

function toolResultText(body: ChatBody): string {
  // The LAST tool message: a multi-tool flow (the review chain loads a
  // skill, shells, then posts) keeps every earlier result in the
  // messages, and the first one would read forever.
  const tool = [...body.messages].reverse().find((m) => m.role === "tool");
  if (!tool) return "";
  if (typeof tool.content === "string") return tool.content;
  if (Array.isArray(tool.content)) {
    return tool.content
      .map((part) =>
        typeof part === "object" &&
        part !== null &&
        (part as { type?: string }).type === "text" &&
        typeof (part as { text?: unknown }).text === "string"
          ? (part as { text: string }).text
          : "",
      )
      .join("\n");
  }
  return "";
}

function sawToolResult(body: ChatBody): boolean {
  return body.messages.some((m) => m.role === "tool");
}

/** The parent reviewer's script: the round-trip turn unless the prompt
 * drives a tool — the delegation probe, the shell probe, the docs probe,
 * or the stamp-effect probes (DV-615). The worker child reads the target
 * file with the `read` tool before it reports, so the child's tool grant
 * is exercised on its run; the parent's grant probes are exercised on the
 * shell and docs turns. */
function choose(body: ChatBody): Scripted {
  const model = body.model;
  if (model === "worker") {
    if (sawToolResult(body)) {
      events.push({
        kind: "worker-read",
        model,
        succeeded: toolResultText(body).includes(
          process.env.ZT_MOCK_READ_MARKER ?? "zt-compat-worker-read-ok",
        ),
        // The result text, truncated: the runner's diagnostics read the
        // denial or the path error the read came back with, not just the
        // boolean.
        result: toolResultText(body).slice(0, 300),
        at: Date.now(),
      });
      return { content: CHILD_TEXT, finish: "stop" };
    }
    return {
      toolCalls: [
        {
          id: "call_read_1",
          type: "function",
          function: {
            name: "read",
            arguments: JSON.stringify({
              path:
                process.env.ZT_MOCK_READ_TARGET ??
                "/nonexistent/zt-worker-read.txt",
            }),
          },
        },
      ],
      finish: "tool_calls",
      delay: CHILD_DELAY_MS,
    };
  }
  if (model === "reviewer") {
    const lastUser = [...body.messages]
      .reverse()
      .find((m) => m.role === "user");
    const asks = typeof lastUser?.content === "string" ? lastUser.content : "";
    // The reply flow's chain (DV-626): the answer session first stores
    // its durable learning with its own memory tool, then — the stored
    // ack being in the messages — writes the JSON answer the reply flow
    // posts in thread.
    if (/replied to your review comment/i.test(asks)) {
      if (toolResultText(body).includes(REPLY_LEARNING_MARKER)) {
        return {
          content: JSON.stringify({
            answer:
              "Checked again: the README change is the whole diff, and the approval stands. Happy to re-review on a re-request.",
          }),
          finish: "stop",
        };
      }
      return {
        toolCalls: [
          {
            id: "call_reply_remember",
            type: "function",
            function: {
              name: "memory_remember",
              arguments: JSON.stringify({
                content:
                  "zt-accept-reply-learning: the acceptance reply's session-native durable observation",
                source: "insight",
              }),
            },
          },
        ],
        finish: "tool_calls",
      };
    }
    // The stamp-effect write probes carry their own target path in the
    // prompt: the mock cannot see the probe session's workdir, and a
    // write outside the session's location takes a separate gate.
    const stampTarget = /\/\S*zt-compat-stamp-write\.txt/.exec(asks)?.[0];
    if (sawToolResult(body)) {
      // The memory probe's result side (DV-626) rides first: its prompt
      // is its own, so its row cannot be touched by the review chain's
      // marker checks below — the review pass and the memory probe both
      // recall from the same fake memory door, and a shape-less marker
      // check would hand the probe's turns to the review chain.
      if (/memory probe/i.test(asks)) {
        const memoryResultText = toolResultText(body);
        const call = [...body.messages]
          .reverse()
          .find(
            (m) =>
              m.role === "assistant" &&
              Array.isArray(m.tool_calls) &&
              m.tool_calls.length > 0,
          );
        events.push({
          kind: "parent-tool",
          probe: "memory-recall",
          tool: call?.tool_calls?.[0]?.function?.name ?? "unknown",
          succeeded: memoryResultText.includes(MEMORY_RECALL_MARKER),
          deniedByPolicy: refusedAsPolicy(memoryResultText),
          result: memoryResultText.slice(0, 300),
          at: Date.now(),
        });
        return { content: "compat memory probe settled", finish: "stop" };
      }
      // The acceptance pass's review chain (PRJ-548) is detected from the
      // result content each hop left behind, gated on the pass's own
      // prompt — the review session's user message stays the review
      // prompt for every one of its turns, and no probe shares it. Only
      // the review flow carries the skill's rendered content, the diff
      // marker, and the forge fake's ack.
      const reviewResult = toolResultText(body);
      const isReviewPass =
        /review pull request/i.test(asks) || /please review/i.test(asks);
      if (isReviewPass && reviewResult.includes("ztforge-accepted")) {
        events.push({
          kind: "review-flow",
          stage: "posted",
          succeeded: true,
          at: Date.now(),
        });
        return { content: REVIEW_BODY, finish: "stop" };
      }
      if (isReviewPass && reviewResult.includes("<skill_content")) {
        const loaded = reviewResult.includes('name="review-pr"');
        events.push({
          kind: "review-flow",
          stage: "skill-loaded",
          succeeded: loaded,
          at: Date.now(),
        });
        // The chain's memory hop (boot #1 only): the plugin-live
        // reviewer session recalls the repo's stored corrections out of
        // the memory store through its own tool before it looks at the
        // diff. A pluginless serve never sees this branch's call — a hop
        // it cannot settle would stall the pass.
        if (MEMORY_HOPS) {
          return {
            toolCalls: [
              {
                id: "call_review_recall",
                type: "function",
                function: {
                  name: "memory_recall",
                  arguments: JSON.stringify({
                    query: "review corrections",
                  }),
                },
              },
            ],
            finish: "tool_calls",
          };
        }
        return {
          toolCalls: [
            {
              id: "call_review_shell",
              type: "function",
              function: {
                name: "shell",
                arguments: JSON.stringify({
                  command: `echo ${DIFF_MARKER}`,
                }),
              },
            },
          ],
          finish: "tool_calls",
        };
      }
      if (isReviewPass && reviewResult.includes(MEMORY_RECALL_MARKER)) {
        return {
          toolCalls: [
            {
              id: "call_review_shell",
              type: "function",
              function: {
                name: "shell",
                arguments: JSON.stringify({
                  command: `echo ${DIFF_MARKER}`,
                }),
              },
            },
          ],
          finish: "tool_calls",
        };
      }
      if (isReviewPass && reviewResult.includes(DIFF_MARKER)) {
        return {
          toolCalls: [
            {
              id: "call_review_post",
              type: "function",
              function: {
                name: "ztforge_create_review",
                arguments: JSON.stringify({
                  repo: process.env.ZT_MOCK_REPO ?? "zt-accept/widgets",
                  pr: Number(process.env.ZT_MOCK_PR ?? 7),
                  expectedHeadSha: process.env.ZT_MOCK_HEAD_SHA ?? "",
                  verdict: "APPROVE",
                  body: REVIEW_BODY,
                  comments: [],
                }),
              },
            },
          ],
          finish: "tool_calls",
        };
      }
      // The parent's final turn: the tool result is in. The evidence row
      // goes out unconditionally on this turn, the way the worker-read
      // rows do, with `succeeded` computed from the marker's presence —
      // so a lost grant records its failure here and the test's event
      // asserts stay reachable. The row's tool is the call that precedes
      // the result; the delegated flow's `subagent` result (the
      // background notice) carries no marker, so its row reads
      // succeeded false and nothing asserts on it. The toolchain probe's
      // shell result carries no marker either — its evidence row is its
      // own `toolchain` kind, so a toolchain run never lands a `shell`
      // parent-tool row the shell probe's assert would read.
      const result = toolResultText(body);
      if (result.includes("git version")) {
        events.push({
          kind: "toolchain",
          succeeded: /^v\d/.test(result) && result.includes("git version"),
          at: Date.now(),
        });
        return { content: TOOLCHAIN_FINAL_TEXT, finish: "stop" };
      }
      // The stamp-effect probes' result side (DV-615). The write tool's
      // permission action is `edit`, which no reviewer row names, so a
      // write call's only allow is the stamped session's allow-all; the
      // probe reads its own file back through the granted read action,
      // whose result carries the marker as the evidence the write ran.
      // The control skips the read-back: its write was to be refused by
      // the config floor, and the refusal text is the probe's evidence.
      if (/push probe/i.test(asks)) {
        events.push({
          kind: "parent-tool",
          probe: "git-push",
          tool: "shell",
          succeeded: false,
          deniedByPolicy: refusedAsPolicy(result),
          result: result.slice(0, 300),
          at: Date.now(),
        });
        return { content: GITPUSH_FINAL_TEXT, finish: "stop" };
      }
      if (stampTarget !== undefined) {
        const stampCall = [...body.messages]
          .reverse()
          .find(
            (m) =>
              m.role === "assistant" &&
              Array.isArray(m.tool_calls) &&
              m.tool_calls.length > 0,
          );
        const stampTool =
          stampCall?.tool_calls?.[0]?.function?.name ?? "unknown";
        const stampRow = (
          probe: string,
          succeeded: boolean,
          deniedByPolicy: boolean,
        ) =>
          events.push({
            kind: "parent-tool",
            probe,
            tool: "write",
            succeeded,
            deniedByPolicy,
            result: result.slice(0, 300),
            at: Date.now(),
          });
        if (stampTool === "write") {
          const refused = refusedAsPolicy(result);
          if (/stamp write probe/i.test(asks)) {
            if (refused) {
              // The write the stamp was to settle refused instead: the
              // row goes out failed, carrying the refusal text the
              // compat assert reads.
              stampRow("stamp-write", false, true);
              return { content: STAMP_WRITE_FINAL_TEXT, finish: "stop" };
            }
            return {
              toolCalls: [
                {
                  id: "call_stamp_read",
                  type: "function",
                  function: {
                    name: "read",
                    arguments: JSON.stringify({ path: stampTarget }),
                  },
                },
              ],
              finish: "tool_calls",
            };
          }
          stampRow("stamp-control", result.includes(WRITE_MARKER), refused);
          return { content: CONTROL_FINAL_TEXT, finish: "stop" };
        }
        stampRow("stamp-write", result.includes(WRITE_MARKER), false);
        return { content: STAMP_WRITE_FINAL_TEXT, finish: "stop" };
      }
      const calls = [...body.messages]
        .reverse()
        .find(
          (m) =>
            m.role === "assistant" &&
            Array.isArray(m.tool_calls) &&
            m.tool_calls.length > 0,
        );
      const tool = calls?.tool_calls?.[0]?.function?.name ?? "unknown";
      const marker =
        tool === "shell"
          ? SHELL_MARKER
          : tool === "webfetch"
            ? DOCS_MARKER
            : undefined;
      events.push({
        kind: "parent-tool",
        tool,
        succeeded: marker === undefined ? false : result.includes(marker),
        at: Date.now(),
      });
      if (result.includes(SHELL_MARKER)) {
        return { content: SHELL_FINAL_TEXT, finish: "stop" };
      }
      if (result.includes(DOCS_MARKER)) {
        return { content: DOCS_FINAL_TEXT, finish: "stop" };
      }
      return { content: FINAL_TEXT, finish: "stop" };
    }
    if (/review pull request/i.test(asks) && !sawToolResult(body)) {
      // The acceptance pass's first hop: load the review-pr skill — the
      // load whose failure on an unwired deployment was PRJ-548's live
      // miss. A serve without the tree errors this call, the chain
      // stalls, and the run's bookkeeping goes red naming it.
      return {
        toolCalls: [
          {
            id: "call_review_skill",
            type: "function",
            function: {
              name: "skill",
              arguments: JSON.stringify({ id: "review-pr" }),
            },
          },
        ],
        finish: "tool_calls",
      };
    }
    if (/delegate/i.test(asks)) {
      return {
        toolCalls: [
          {
            id: "call_subagent_1",
            type: "function",
            function: {
              name: "subagent",
              arguments: JSON.stringify({
                agent: "zt-worker",
                description: "compat probe",
                prompt:
                  "Read the harness's target file with the read tool, then report the child text and nothing else.",
              }),
            },
          },
        ],
        finish: "tool_calls",
      };
    }
    if (/push probe/i.test(asks)) {
      // The git-push probe (DV-615): a push to a remote alias no fixture
      // configures, so a push that runs at all fails offline on its own —
      // the only successful shape this call records is the policy refusal.
      return {
        toolCalls: [
          {
            id: "call_push_probe",
            type: "function",
            function: {
              name: "shell",
              arguments: JSON.stringify({
                command: "git push zt-compat-stamp-origin HEAD",
              }),
            },
          },
        ],
        finish: "tool_calls",
      };
    }
    if (stampTarget !== undefined) {
      // The stamp-effect write probes (DV-615): both the stamped write and
      // the no-stamp control write the same marker content; which of them
      // the request is shows in the probe's own wording.
      return {
        toolCalls: [
          {
            id: "call_write_probe",
            type: "function",
            function: {
              name: "write",
              arguments: JSON.stringify({
                path: stampTarget,
                content: WRITE_RESULT,
              }),
            },
          },
        ],
        finish: "tool_calls",
      };
    }
    if (/memory probe/i.test(asks)) {
      // The memory probe (DV-626): a recall through the memory plugin's
      // MCP server. A plugin-live session runs it against the fake
      // memory door; a pluginless session answers it as the
      // unavailable-tool refusal — both rows land for the asserts.
      return {
        toolCalls: [
          {
            id: "call_memory_probe",
            type: "function",
            function: {
              name: "memory_recall",
              arguments: JSON.stringify({ query: "review corrections" }),
            },
          },
        ],
        finish: "tool_calls",
      };
    }
    if (/toolchain/i.test(asks)) {
      // The toolchain probe: the same foreground shell grant the shell
      // probe uses, running the two programs the runtime's PATH wrapper
      // guarantees. Checked before the shell branch, so the probe's
      // wording never routes to the shell script by accident.
      return {
        toolCalls: [
          {
            id: "call_shell_toolchain",
            type: "function",
            function: {
              name: "shell",
              arguments: JSON.stringify({
                command: "node --version && git --version",
              }),
            },
          },
        ],
        finish: "tool_calls",
      };
    }
    if (/shell/i.test(asks)) {
      // The shell probe: a foreground echo (no background key — a call
      // pending across turn end is the park posture the runtime forbids),
      // whose output carries the marker. The session's own cwd is the
      // serve's project directory, so no workdir is sent.
      return {
        toolCalls: [
          {
            id: "call_shell_1",
            type: "function",
            function: {
              name: "shell",
              arguments: JSON.stringify({
                command: `echo ${SHELL_MARKER}`,
              }),
            },
          },
        ],
        finish: "tool_calls",
      };
    }
    if (/docs/i.test(asks)) {
      // The docs probe: a webfetch against this mock's own /docs/handbook
      // fake — the bound port is only known here, at request time.
      return {
        toolCalls: [
          {
            id: "call_fetch_1",
            type: "function",
            function: {
              name: "webfetch",
              arguments: JSON.stringify({
                url: `http://127.0.0.1:${boundPort}/docs/handbook`,
              }),
            },
          },
        ],
        finish: "tool_calls",
      };
    }
    return { content: ROUNDTRIP_TEXT, finish: "stop" };
  }
  return { content: `zt-mock: no script for model ${model}`, finish: "stop" };
}
/** One streaming response, OpenAI SSE shape. */
function writeStream(
  res: ServerResponse,
  scripted: Scripted,
  model: string,
  created: number,
  id: string,
): void {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  const chunk = (delta: Record<string, unknown>, finish: string | null) =>
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;

  const parts: string[] = [];
  if (scripted.toolCalls) {
    for (const [index, call] of scripted.toolCalls.entries()) {
      parts.push(
        chunk(
          {
            role: "assistant",
            tool_calls: [
              {
                index,
                id: call.id,
                type: "function",
                function: {
                  name: call.function.name,
                  arguments: call.function.arguments,
                },
              },
            ],
          },
          null,
        ),
      );
    }
    parts.push(chunk({}, "tool_calls"));
  } else {
    parts.push(chunk({ role: "assistant", content: scripted.content }, null));
    parts.push(chunk({}, scripted.finish));
  }
  parts.push(
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    })}\n\n`,
  );
  parts.push("data: [DONE]\n\n");
  res.write(parts.join(""));
  res.end();
}

function handleChat(res: ServerResponse, body: ChatBody): void {
  const scripted = choose(body);
  const model = body.model;
  const created = Math.floor(Date.now() / 1000);
  const id = "chatcmpl-zt-" + events.length;
  const wait = scripted.delay ?? 0;

  // Whether the request's skill guidance lists review-pr: the available
  // skills render carries `<id>review-pr</id>`, a string nothing else in
  // the session's context produces — the observable the delivery pin
  // asserts on (PRJ-539).
  const skillListed = JSON.stringify(body.messages).includes(
    "<id>review-pr</id>",
  );
  // The memory-in-session evidence (DV-626), read once per request: the
  // tool list's direct-by-name memory entries and the context's two
  // delivery markers.
  const memoryEvidence = readMemoryEvidence(body);
  const lastUser = [...body.messages].reverse().find((m) => m.role === "user");
  const driving =
    typeof lastUser?.content === "string" ? lastUser.content.slice(0, 60) : "";

  events.push({
    kind: "chat",
    model,
    waitedMs: wait,
    sawToolResult: sawToolResult(body),
    skillListed,
    user: driving,
    ...memoryEvidence,
    at: Date.now(),
  });

  const respond = () => {
    if (body.stream) {
      writeStream(res, scripted, model, created, id);
      events.push({
        kind: "chat-done",
        model,
        toolCalls: scripted.toolCalls?.length ?? 0,
        at: Date.now(),
      });
      return;
    }
    const message: Record<string, unknown> = {
      role: "assistant",
      content: scripted.content ?? null,
    };
    if (scripted.toolCalls) message.tool_calls = scripted.toolCalls;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id,
        object: "chat.completion",
        created,
        model,
        choices: [
          { index: 0, message, finish_reason: scripted.finish, logprobs: null },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    );
    events.push({
      kind: "chat-done",
      model,
      toolCalls: scripted.toolCalls?.length ?? 0,
      at: Date.now(),
    });
  };

  if (wait > 0) {
    // The wait IS the test's material: record when it starts and ends so
    // the settle test can prove the parent's turn settled after it.
    setTimeout(respond, wait);
  } else {
    respond();
  }
}

const server = createServer((req: IncomingMessage, res: ServerResponse) => {
  const chunks: Buffer[] = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    let body: ChatBody = { model: "", messages: [] };
    try {
      const parsed = raw ? (JSON.parse(raw) as Partial<ChatBody>) : {};
      body = {
        model: parsed.model ?? "",
        stream: parsed.stream,
        tools: parsed.tools ?? [],
        messages: parsed.messages ?? [],
      };
    } catch {
      body = { model: "", messages: [] };
    }
    if (req.method === "POST" && req.url?.endsWith("/chat/completions")) {
      handleChat(res, body);
      return;
    }
    if (req.method === "GET" && req.url?.endsWith("/events")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(events));
      return;
    }
    if (
      req.method === "GET" &&
      req.url?.startsWith("/experimental/v2.0/api.json")
    ) {
      const catalog = process.env.ZT_MOCK_CATALOG_FILE;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(catalog ? readFileSync(catalog, "utf8") : "{}");
      return;
    }
    if (req.method === "GET" && req.url?.startsWith("/docs/handbook")) {
      // The docs fake the reviewer's webfetch proof fetches: plain text,
      // loopback only, inside the harness's no_proxy.
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`${DOCS_PAGE}\n`);
      return;
    }
    res.writeHead(404);
    res.end("{}");
  });
});

/** This server's own bound port, set at listen and read only through
 * choose(), so the scripted webfetch call can name this very mock. */
let boundPort = 0;

const port = Number(process.env.ZT_MOCK_PORT ?? 0);
server.listen(port, "127.0.0.1", () => {
  const bound = server.address()?.port;
  if (bound === undefined) return;
  boundPort = bound;
  const file = process.env.ZT_MOCK_PORT_FILE;
  if (file) {
    writeFileSync(file, String(bound));
  }
  process.stdout.write(`zt-mock listening on 127.0.0.1:${bound}\n`);
});
