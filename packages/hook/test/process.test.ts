import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { harnessIdentity, isAlive, selfIdentity } from "../src/process.js";
import { HARNESSES } from "../src/harnesses.js";

// The setup file fixes one launch per worker; this file tests the lookup itself.
vi.unmock("../src/process.js");

// Linux reads /proc and never waits on a command; this is the `ps` path of macOS.
describe.skipIf(process.platform === "linux")(
  "process identity when ps answers slowly",
  () => {
    const path = process.env.PATH;
    let directory: string;
    /** A `ps` that answers correctly, 300 ms late: a busy machine. */
    beforeEach(() => {
      directory = mkdtempSync(join(tmpdir(), "agentcommons-slow-ps-"));
      writeFileSync(
        join(directory, "ps"),
        '#!/bin/sh\nsleep 0.3\nexec /bin/ps "$@"\n',
      );
      chmodSync(join(directory, "ps"), 0o755);
    });
    afterEach(() => {
      process.env.PATH = path;
      rmSync(directory, { recursive: true, force: true });
    });
    const slow = () => {
      process.env.PATH = `${directory}:${path ?? ""}`;
    };
    function exited(): number {
      const child = spawnSync(process.execPath, ["-e", ""]);
      if (!child.pid) throw new Error("The child did not start.");
      return child.pid;
    }

    // @req R-CAP-04
    it("never takes a live owner for dead, and still sees a dead one", () => {
      const self = selfIdentity();
      slow();
      // Hook mode cannot wait for the answer: the id is held, so the owner counts as live.
      const from = performance.now();
      expect(isAlive(self, "hook")).toBe(true);
      expect(performance.now() - from).toBeLessThan(250);
      // The uploader waits for it.
      expect(isAlive(self, "uploader")).toBe(true);
      expect(isAlive({ ...self, birth: "another process" }, "uploader")).toBe(
        false,
      );
      // A process that is gone is dead at either patience.
      const gone = { pid: exited(), birth: self.birth };
      expect(isAlive(gone, "hook")).toBe(false);
      expect(isAlive(gone, "uploader")).toBe(false);
    });

    // @req R-CAP-01
    it("names the hook's own launch without waiting when no ancestor can be read", () => {
      slow();
      const from = performance.now();
      const identity = harnessIdentity(HARNESSES.claude, null);
      expect(performance.now() - from).toBeLessThan(250);
      expect(identity.pid).toBe(process.pid);
      expect(identity.birth).toMatch(/^self:/);
      // A duplicate callback names the launch its first delivery recorded, while a
      // process still holds that id.
      const recorded = { pid: process.ppid, birth: "recorded earlier" };
      expect(harnessIdentity(HARNESSES.claude, recorded)).toEqual(recorded);
      expect(
        harnessIdentity(HARNESSES.claude, { ...recorded, pid: exited() }),
      ).toEqual(identity);
    });
  },
);
