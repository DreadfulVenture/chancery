import { execFileSync } from "node:child_process";
import fs from "node:fs";

// A process's identity as the watcher compares it: the start time, as the
// platform's source renders it, and the one-letter state ('Z' is a zombie).
// The start time is only ever compared against another read from the same
// source, so its format carries no meaning beyond equality.
type Identity = { state: string; starttime: string };

// The seams pick a source regardless of the host, so the tests cover both
// paths on any machine; production leaves them unset and the platform picks.
function source(): "proc" | "ps" {
  if (process.env.OC_WAKE_PROC_ROOT) return "proc";
  if (process.env.OC_WAKE_PS) return "ps";
  if (process.platform === "linux") return "proc";
  if (process.platform === "darwin") return "ps";
  throw new Error(
    `no process identity source on ${process.platform}: oc-wake reads /proc on Linux and ps on macOS`,
  );
}

// /proc/<pid>/stat, minus the comm field, as tokens: the first token after
// ')' is the state (field 3), the twentieth (field 22) the boot-relative
// starttime. The comm may carry spaces and parens, which is why the split
// waits for the last ')'.
function readProc(pid: string): Identity | undefined {
  const root = process.env.OC_WAKE_PROC_ROOT || "/proc";
  let text: string;
  try {
    text = fs.readFileSync(`${root}/${pid}/stat`, "utf8");
  } catch {
    return undefined;
  }
  const after = text.slice(text.lastIndexOf(")") + 1);
  const tokens = after.split(/\s+/).filter(Boolean);
  return { state: tokens[0], starttime: tokens[19] };
}

// macOS has no /proc; ps answers the same two facts. The absolute path keeps
// a PATH that puts another ps first (procps from a nix shell prints lstart
// differently) from splitting arm and check across two formats, and the
// pinned locale and zone make every read render the start time alike. lstart
// resolves to the second, so a pid recycled within the same second as the
// original start would pass as the same process.
function readPs(pid: string): Identity | undefined {
  let out: string;
  try {
    out = execFileSync(
      process.env.OC_WAKE_PS || "/bin/ps",
      ["-o", "lstart=", "-o", "stat=", "-p", pid],
      {
        encoding: "utf8",
        env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  } catch (error) {
    // ps exits 1 when no process matches the pid.
    if ((error as { status?: unknown }).status === 1) return undefined;
    throw new Error(
      `ps failed reading pid ${pid}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const fields = out.trim().split(/\s+/).filter(Boolean);
  const stat = fields.pop();
  if (stat === undefined || fields.length === 0) return undefined;
  return { state: stat[0], starttime: fields.join(" ") };
}

// undefined means the process is gone; a source that cannot answer throws.
export function readIdentity(pid: string): Identity | undefined {
  return source() === "proc" ? readProc(pid) : readPs(pid);
}
