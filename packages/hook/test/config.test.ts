import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { loadConfig, staleKeyNotice } from "../src/config.js";
import { writeAtomic } from "../src/files.js";

afterEach(() => vi.unstubAllEnvs());
const stored = (fields: Record<string, unknown>): string => {
  const directory = mkdtempSync(join(tmpdir(), "agentcommons-config-"));
  writeAtomic(join(directory, "config.json"), {
    server: "https://example.test",
    installationId: randomUUID(),
    node: "/usr/bin/node",
    ...fields,
  });
  return directory;
};

// @req R-INST-10
it("keeps the stored key when the environment still exports a revoked one", () => {
  const directory = stored({ key: "ac_rotated" });
  vi.stubEnv("AGENTCOMMONS_API_KEY", "ac_revoked");
  const config = loadConfig(directory);
  expect(config.key).toBe("ac_rotated");
  expect(staleKeyNotice(config)).toContain(
    "AGENTCOMMONS_API_KEY in this environment is not the key in config.json",
  );
  expect(staleKeyNotice(config)).toContain("claude daemon stop");
  expect(staleKeyNotice(config)).not.toContain("ac_revoked");
});

// @req R-INST-10
it("uses an exported key only when config.json has none", () => {
  const directory = stored({});
  vi.stubEnv("AGENTCOMMONS_API_KEY", "ac_exported");
  const config = loadConfig(directory);
  expect(config.key).toBe("ac_exported");
  expect(staleKeyNotice(config)).toBeNull();
  vi.stubEnv("AGENTCOMMONS_API_KEY", "");
  expect(() => loadConfig(directory)).toThrow();
});

// @req R-INST-10
it("has nothing to warn about when the export matches or is absent", () => {
  const directory = stored({ key: "ac_current" });
  vi.stubEnv("AGENTCOMMONS_API_KEY", "ac_current");
  expect(staleKeyNotice(loadConfig(directory))).toBeNull();
  vi.stubEnv("AGENTCOMMONS_API_KEY", "");
  expect(staleKeyNotice(loadConfig(directory))).toBeNull();
});
