import { z } from "zod";
import { expect, it } from "vitest";
import { ClickHouseError } from "@agentcommons/traces";
import { describeFailure, loggerOptions } from "../src/logger.js";

// @req R-RED-08
it("removes bodies and record lines at the native Pino boundary", () => {
  const value = z
    .object({ remove: z.boolean(), paths: z.array(z.string()) })
    .parse(loggerOptions("info").redact);
  expect(value.remove).toBe(true);
  for (const path of ["body", "records[*].line"])
    expect(value.paths).toContain(path);
});

// @req R-ING-02
it("describes a background failure by the error at the bottom of its cause chain", () => {
  const root = new ClickHouseError({
    message:
      "Cannot reserve 1.00 MiB, not enough space (query: INSERT 'private')",
    code: "243",
    type: "NOT_ENOUGH_SPACE",
  });
  const wrapped = new AggregateError(
    [],
    "Trace publication failed for a fetched batch; its jobs retry.",
    {
      cause: new Error("Trace publication failed; retry the durable outbox.", {
        cause: root,
      }),
    },
  );
  // A native error is named by its code and type; its message can carry values.
  expect(describeFailure(wrapped)).toEqual({
    name: "Error",
    code: "243",
    type: "NOT_ENOUGH_SPACE",
  });
  expect(
    describeFailure(
      new Error("outer", {
        cause: new TypeError("fetch failed in scope SELECT 'private'"),
      }),
    ),
  ).toEqual({ name: "TypeError", message: "fetch failed" });
  expect(describeFailure("a thrown string")).toEqual({
    name: "string",
    message: "a thrown string",
  });
  const loop = new Error("loop");
  loop.cause = loop;
  expect(describeFailure(loop)).toEqual({ name: "Error", message: "loop" });
});
