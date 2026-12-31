import { relative } from "node:path";
import { BaseSequencer, type TestSpecification } from "vitest/node";

/**
 * Seconds the slowest test files take on a CI runner, from the job logs. Only the balance of
 * the shards depends on them: a file that is missing here or out of date still runs, once.
 * Refresh them when one shard takes much longer than the others.
 */
const recordedSeconds: Record<string, number> = {
  "apps/api/test/csv-subtree-keyset.integration.test.ts": 163,
  "apps/api/test/attribution-scale.integration.test.ts": 160,
  "apps/api/test/read.integration.test.ts": 143,
  "apps/api/test/automation.integration.test.ts": 79,
  "apps/api/test/search-scale.integration.test.ts": 73,
  "apps/api/test/session-read-scale.integration.test.ts": 70,
  "apps/api/test/search-shape.integration.test.ts": 62,
  "packages/traces/test/security.integration.test.ts": 59,
  "apps/api/test/saas-auth.integration.test.ts": 56,
  "apps/api/test/embeddings.integration.test.ts": 50,
  "apps/api/test/jobs.integration.test.ts": 43,
  "packages/traces/test/views.integration.test.ts": 42,
  "apps/api/test/person-dashboard.integration.test.ts": 42,
  "apps/api/test/trace-ingest.integration.test.ts": 38,
  "apps/api/test/search-work.integration.test.ts": 35,
  "apps/api/test/transport.integration.test.ts": 34,
  "apps/api/test/domain-enrollment.integration.test.ts": 32,
  "apps/api/test/agent-get.integration.test.ts": 30,
  "apps/api/test/session-labels.integration.test.ts": 29,
  "apps/api/test/search-adoption.integration.test.ts": 26,
  "apps/api/test/metrics.integration.test.ts": 24,
  "apps/api/test/redaction-engine-cache.integration.test.ts": 22,
  "apps/api/test/large-trace-read.integration.test.ts": 21,
  "apps/api/test/dashboards.integration.test.ts": 20,
};
/** The average of the files not listed above, most of it starting their databases. */
const OTHER_FILE_SECONDS = 10;

/** Splits `count` ways by time: each file, slowest first, joins the shard with the least work. */
export function balancedShards(files: string[], count: number): string[][] {
  const seconds = (file: string) => recordedSeconds[file] ?? OTHER_FILE_SECONDS;
  const shards = Array.from({ length: count }, () => ({
    seconds: 0,
    files: [] as string[],
  }));
  // Every runner computes the same split, so the order may not depend on the file system.
  for (const file of [...files].sort(
    (a, b) => seconds(b) - seconds(a) || (a < b ? -1 : 1),
  )) {
    const least = shards.reduce((a, b) => (b.seconds < a.seconds ? b : a));
    least.seconds += seconds(file);
    least.files.push(file);
  }
  return shards.map((shard) => shard.files);
}

/** Vitest's `--shard` splits by file count, which left one shard twice as long as another. */
export class BalancedSequencer extends BaseSequencer {
  override shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { root, shard } = this.ctx.config;
    if (!shard) return Promise.resolve(files);
    const path = (file: TestSpecification) =>
      relative(root, file.moduleId).replaceAll("\\", "/");
    const own = new Set(
      balancedShards(files.map(path), shard.count)[shard.index - 1],
    );
    return Promise.resolve(files.filter((file) => own.has(path(file))));
  }
}
