import { join, resolve, sep } from "node:path";
import { realpathSync } from "node:fs";
import * as z from "zod";
import { readJson } from "./files.js";

/** Any JSON object; the shape harness settings files and stored configuration are read as. */
export const objectSchema = z.record(z.string(), z.unknown());
export const configSchema = z.looseObject({
  server: z.url().refine((value) => {
    const url = new URL(value);
    return (
      !url.username &&
      !url.password &&
      ["http:", "https:"].includes(url.protocol)
    );
  }, "Use an HTTP or HTTPS server URL without embedded credentials."),
  key: z.string().min(1),
  installationId: z.uuid(),
  node: z.string().min(1),
  organizationId: z.string().nullable().default(null),
  credentialHash: z.string().nullable().default(null),
  realtime: z.boolean().default(true),
  syncIntervalSeconds: z.number().int().min(1).max(3600).default(10),
  syncBytesThreshold: z
    .number()
    .int()
    .min(1)
    .max(50 * 1024 * 1024)
    .default(65536),
  disabledPaths: z.array(z.string()).default([]),
  /** Flags the installer was run with; self-update re-runs `install` with the same ones. */
  installOptions: z
    .strictObject({
      configHome: z.string().min(1).optional(),
      noShellRc: z.boolean().optional(),
    })
    .optional(),
});
export type HookConfig = z.infer<typeof configSchema>;
export function loadConfig(directory: string): HookConfig {
  return configSchema.parse({
    // The stored key wins; an exported key is only a fallback for a config.json without
    // one. After a rotation, shells and long-running agent daemons keep exporting the
    // revoked key for hours, and it must not override the key the installer stored
    // (ADR 0109).
    key: process.env.AGENTCOMMONS_API_KEY || undefined,
    ...readJson(join(directory, "config.json"), objectSchema),
    ...(process.env.AGENTCOMMONS_SERVER
      ? { server: process.env.AGENTCOMMONS_SERVER }
      : {}),
  });
}
/**
 * The warning `doctor` prints when this process exports a key other than the stored one: a
 * shell or a long-running agent started before a rotation. Not an error, since the hook,
 * the installer and the MCP entries all use the stored key.
 */
export function staleKeyNotice(config: HookConfig): string | null {
  const exported = process.env.AGENTCOMMONS_API_KEY;
  return exported && exported !== config.key
    ? "AGENTCOMMONS_API_KEY in this environment is not the key in config.json. AgentCommons uses config.json; the exported key is probably left over from before a key rotation. Open a new terminal, and restart agents that keep running in the background (for Claude Code, run claude daemon stop) so they stop carrying the old key."
    : null;
}
export function disabled(config: HookConfig, cwd: string): boolean {
  if (process.env.AGENTCOMMONS_DISABLE === "1") return true;
  const canonical = (path: string) => {
    try {
      return realpathSync(path);
    } catch {
      return resolve(path);
    }
  };
  const path = canonical(cwd);
  return config.disabledPaths.some((entry) => {
    const prefix = canonical(entry);
    return (
      path === prefix ||
      path.startsWith(prefix.endsWith(sep) ? prefix : prefix + sep)
    );
  });
}
