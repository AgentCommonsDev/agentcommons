import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import * as z from "zod";
import { readJsonOr, removeFile, writeExclusive } from "./files.js";
import {
  isAlive,
  selfIdentity,
  terminateExpiredOwner,
  type Patience,
} from "./process.js";

export const MAX_UPLOADER_MS = 5 * 60_000;
const ownerSchema = z.strictObject({
  pid: z.number().int().positive(),
  birth: z.string(),
  since: z.number(),
  token: z.uuid(),
});
type Owner = z.infer<typeof ownerSchema>;
export interface Lock {
  release(): void;
  assertOwned(): void;
}
const ownerAt = (path: string): Owner | null =>
  readJsonOr(path, ownerSchema, null);
export function liveOwner(path: string, patience: Patience): boolean {
  try {
    const owner = ownerAt(path);
    return (
      owner !== null &&
      Date.now() - owner.since <= MAX_UPLOADER_MS &&
      isAlive(owner, patience)
    );
  } catch {
    try {
      return Date.now() - statSync(path).mtimeMs < 1000;
    } catch {
      return false;
    }
  }
}
export async function acquireLock(
  path: string,
  depth = 0,
): Promise<Lock | null> {
  if (depth > 32) throw new Error("Too many interrupted lock recoveries.");
  const owner: Owner = {
    ...selfIdentity(),
    since: Date.now(),
    token: randomUUID(),
  };
  if (!writeExclusive(path, owner)) {
    const previous = ownerAt(path);
    if (!previous) return acquireLock(path, depth + 1);
    if (isAlive(previous, "uploader")) {
      if (Date.now() - previous.since <= MAX_UPLOADER_MS) return null;
      await terminateExpiredOwner(previous);
    }
    // Only one recovery may unlink this exact owner token. A recovery itself uses
    // the same protocol, so killing its process does not leave a permanent gate.
    const recovery = await acquireLock(
      `${path}.recover-${previous.token}`,
      depth + 1,
    );
    if (!recovery) return null;
    try {
      const current = ownerAt(path);
      if (current?.token === previous.token && !isAlive(current, "uploader"))
        removeFile(path);
      if (!writeExclusive(path, owner)) return null;
    } finally {
      recovery.release();
    }
  }
  return {
    assertOwned() {
      if (ownerAt(path)?.token !== owner.token)
        throw new Error("The uploader no longer owns this session.");
    },
    release() {
      if (ownerAt(path)?.token === owner.token) removeFile(path);
    },
  };
}
