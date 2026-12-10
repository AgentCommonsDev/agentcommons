import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { isCode } from "./files.js";
import type { HarnessDefinition } from "./harnesses.js";

export interface ProcessIdentity {
  pid: number;
  birth: string;
}
interface ProcessInfo extends ProcessIdentity {
  parent: number;
  command: string[];
}
/**
 * How long a caller waits for the operating system to describe a process. Hook mode has
 * 150 ms for the whole event (§6.2), so it gives up early and does without the answer.
 * The uploader runs in the background and decides lock ownership on the answer, so it
 * waits: on a busy macOS machine `ps` alone can take hundreds of milliseconds.
 */
export type Patience = "hook" | "uploader";
const PATIENCE_MS: Record<Patience, number> = { hook: 40, uploader: 5000 };
/** The operating system did not answer in time: the process may or may not exist. */
class ProcessUnreadable extends Error {}
let cachedBootId: string | undefined;
/** Fixed for the life of the machine, so the ancestor walk and liveness polls read it once. */
function bootId(): string {
  cachedBootId ??= readFileSync(
    "/proc/sys/kernel/random/boot_id",
    "utf8",
  ).trim();
  return cachedBootId;
}
/** The process, `null` when there is none; throws `ProcessUnreadable` when it cannot tell. */
function processInfo(pid: number, patience: Patience): ProcessInfo | null {
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${String(pid)}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const birth = fields[19];
      if (!birth || fields[0] === "Z") return null;
      return {
        pid,
        birth: `${bootId()}:${birth}`,
        parent: Number(fields[1]),
        command: readFileSync(`/proc/${String(pid)}/cmdline`, "utf8")
          .split("\0")
          .filter(Boolean),
      };
    } catch {
      return null;
    }
  }
  let output: string;
  try {
    output = execFileSync(
      "ps",
      ["-p", String(pid), "-o", "ppid=,lstart=,command="],
      {
        encoding: "utf8",
        timeout: PATIENCE_MS[patience],
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();
  } catch (error) {
    // `ps -p` exits 1 when no process has the id. Anything else (a timeout, a signal) is
    // no answer, and must not be read as "no such process": a live lock owner would be
    // taken for dead.
    if (isExitStatus(error, 1)) return null;
    throw new ProcessUnreadable(`ps did not describe process ${String(pid)}.`, {
      cause: error,
    });
  }
  const match =
    /^(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/.exec(
      output,
    );
  return match?.[2] && match[3]
    ? {
        pid,
        parent: Number(match[1]),
        birth: match[2],
        command: match[3].split(/\s+/),
      }
    : null;
}
function isExitStatus(error: unknown, status: number): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    error.status === status
  );
}
function exists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists and belongs to another user.
    return !isCode(error, "ESRCH");
  }
}
let cachedSelf: ProcessIdentity | undefined;
/** The uploader's own identity, as another process's `isAlive` will read it. */
export function selfIdentity(): ProcessIdentity {
  if (cachedSelf) return cachedSelf;
  const identity = processInfo(process.pid, "uploader");
  if (!identity)
    throw new Error("The uploader process identity is unavailable.");
  cachedSelf = { pid: identity.pid, birth: identity.birth };
  return cachedSelf;
}
/**
 * Whether the identified process is still running. When the operating system does not
 * answer within the caller's patience, a process that holds the id counts as the one
 * identified: taking a live owner for dead would start a second uploader on its session,
 * while taking a recycled id for the owner only delays the takeover to the next check.
 */
export function isAlive(
  identity: ProcessIdentity,
  patience: Patience,
): boolean {
  try {
    return processInfo(identity.pid, patience)?.birth === identity.birth;
  } catch (error) {
    if (!(error instanceof ProcessUnreadable)) throw error;
    return exists(identity.pid);
  }
}
/**
 * The harness process this hook was launched under: the nearest ancestor that looks like
 * the harness, else the nearest ancestor. When no ancestor can be read in hook mode's
 * time, it is the launch this session last recorded if a process still holds its id, so a
 * duplicate callback names the launch its first delivery named; else the hook stands for
 * its own launch, named without asking the operating system.
 */
export function harnessIdentity(
  definition: HarnessDefinition,
  recorded: ProcessIdentity | null,
): ProcessIdentity {
  let pid = process.ppid;
  const deadline = performance.now() + 70;
  let nearest: ProcessInfo | null = null;
  while (pid > 1 && performance.now() < deadline) {
    let info: ProcessInfo | null;
    try {
      info = processInfo(pid, "hook");
    } catch (error) {
      if (!(error instanceof ProcessUnreadable)) throw error;
      break;
    }
    if (!info) break;
    nearest ??= info;
    if (
      info.command
        .slice(0, 4)
        .some((argument) =>
          definition.processMarkers.some(
            (marker) =>
              basename(argument) === marker || argument.includes(`/${marker}/`),
          ),
        )
    )
      return { pid, birth: info.birth };
    pid = info.parent;
  }
  if (!nearest)
    return recorded && exists(recorded.pid)
      ? recorded
      : { pid: process.pid, birth: `self:${String(performance.timeOrigin)}` };
  return { pid: nearest.pid, birth: nearest.birth };
}
export async function terminateExpiredOwner(
  identity: ProcessIdentity,
): Promise<void> {
  if (!isAlive(identity, "uploader")) return;
  if (identity.pid === process.pid)
    throw new Error("The uploader cannot reclaim its own active lock.");
  try {
    process.kill(identity.pid, "SIGTERM");
  } catch (error) {
    if (!isCode(error, "ESRCH")) throw error;
  }
  const deadline = Date.now() + 1000;
  while (isAlive(identity, "uploader") && Date.now() < deadline)
    await sleep(10);
  if (isAlive(identity, "uploader")) {
    try {
      process.kill(identity.pid, "SIGKILL");
    } catch (error) {
      if (!isCode(error, "ESRCH")) throw error;
    }
  }
  const finalDeadline = Date.now() + 1000;
  while (isAlive(identity, "uploader") && Date.now() < finalDeadline)
    await sleep(10);
  if (isAlive(identity, "uploader"))
    throw new Error("The previous uploader has not exited.");
}
