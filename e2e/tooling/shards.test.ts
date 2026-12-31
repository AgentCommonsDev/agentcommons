import { expect, it } from "vitest";
import { balancedShards } from "../../vitest.sequencer.js";

const slow = [
  "apps/api/test/csv-subtree-keyset.integration.test.ts",
  "apps/api/test/attribution-scale.integration.test.ts",
  "apps/api/test/read.integration.test.ts",
];
const files = [
  ...slow,
  ...Array.from({ length: 40 }, (_, index) => `new-${String(index)}.test.ts`),
];

it("runs every test file in exactly one shard, recorded or not", () => {
  for (const count of [1, 2, 3, 8, 50]) {
    const shards = balancedShards(files, count);
    expect(shards).toHaveLength(count);
    expect(shards.flat().sort()).toEqual([...files].sort());
  }
});
it("splits the same way on every runner, with the slowest files apart", () => {
  const shards = balancedShards(files, 3);
  expect(balancedShards([...files].reverse(), 3)).toEqual(shards);
  for (const shard of shards)
    expect(shard.filter((file) => slow.includes(file))).toHaveLength(1);
});
