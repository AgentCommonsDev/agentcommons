import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";

const stepSchema = z.object({
  id: z.string().optional(),
  uses: z.string().optional(),
  run: z.string().optional(),
  if: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
  with: z.record(z.string(), z.unknown()).optional(),
});
type Step = z.infer<typeof stepSchema>;
// Third-party actions use major tags, or PyPA's documented release/v1 branch.
// Assertions name the action and accept whichever major the workflow runs.
const actionReference =
  /^[\w.-]+\/[\w.-]+@v\d+$|^pypa\/gh-action-pypi-publish@release\/v1$/;
function actionName(step: Step) {
  return step.uses?.replace(/@(?:release\/)?v\d+$/, "");
}
function usesAction(name: string) {
  return (step: Step) => actionName(step) === name;
}
const compositeActionSchema = z.object({
  runs: z.object({ steps: z.array(stepSchema) }),
});
const jobSchema = z
  .object({
    if: z.string().optional(),
    environment: z.string().optional(),
    permissions: z.record(z.string(), z.string()).optional(),
    needs: z.union([z.string(), z.array(z.string())]).optional(),
    "runs-on": z.unknown().optional(),
    strategy: z.looseObject({ matrix: z.unknown() }).optional(),
    steps: z.array(stepSchema),
  })
  .loose();
const pathTriggerSchema = z.object({ paths: z.array(z.string()) });
const scheduleSchema = z.array(z.object({ cron: z.string().min(1) })).min(1);
function workflow(name: string) {
  return z
    .object({
      on: z.record(z.string(), z.unknown()),
      permissions: z.record(z.string(), z.string()).optional(),
      jobs: z.record(z.string(), jobSchema),
    })
    .parse(
      parse(
        readFileSync(
          new URL(`../../.github/workflows/${name}.yml`, import.meta.url),
          "utf8",
        ),
      ) as unknown,
    );
}
const harnessVersions = z
  .record(z.string(), z.object({ package: z.string(), version: z.string() }))
  .parse(
    JSON.parse(
      readFileSync(
        new URL("../../scripts/harness-versions.json", import.meta.url),
        "utf8",
      ),
    ),
  );
const workflowNames = [
  "ci",
  "deploy",
  "installer",
  "browser-review",
  "live-canary",
];

it("references every third-party action at its maintained major release", () => {
  const steps = readdirSync(
    new URL("../../.github/workflows/", import.meta.url),
  )
    .filter((file) => file.endsWith(".yml"))
    .flatMap((file) => Object.values(workflow(file.slice(0, -4)).jobs))
    .flatMap((job) => job.steps);
  const setup = compositeActionSchema.parse(
    parse(
      readFileSync(
        new URL("../../.github/actions/setup/action.yml", import.meta.url),
        "utf8",
      ),
    ) as unknown,
  ).runs.steps;
  const references = [...steps, ...setup].flatMap((step) =>
    step.uses === undefined || step.uses.startsWith("./") ? [] : [step.uses],
  );
  expect(references.length).toBeGreaterThan(0);
  for (const reference of references)
    expect(reference).toMatch(actionReference);
});

// @req R-SDK-04
it("publishes SDKs only from versioned tags after testing the distributions", () => {
  const config = workflow("release-sdks");
  expect(config.on).toEqual({ push: { tags: ["sdk-v*"] } });
  expect(config.permissions).toEqual({ contents: "read" });
  const build = config.jobs.build;
  expect(build?.steps.map((step) => step.run).join("\n")).toContain(
    'git merge-base --is-ancestor "$GITHUB_SHA" origin/main',
  );
  for (const command of [
    "pnpm sdk:release:check",
    "pnpm sdk:check",
    "pnpm test:sdk:python",
    "twine check --strict",
  ])
    expect(build?.steps.map((step) => step.run).join("\n")).toContain(command);
  for (const registry of ["npm", "pypi"]) {
    const job = config.jobs[registry];
    expect(job).toMatchObject({
      needs: "build",
      environment: registry,
      permissions: { "id-token": "write" },
    });
    expect(
      job?.steps.find(usesAction("actions/download-artifact"))?.with?.name,
    ).toBe(`sdk-${registry}`);
    expect(job?.steps.some(usesAction("actions/checkout"))).toBe(false);
  }
  expect(
    config.jobs.npm?.steps.find((step) => step.run?.startsWith("npm publish"))
      ?.run,
  ).toContain("--access public --provenance --ignore-scripts");
  expect(
    config.jobs.pypi?.steps.some(usesAction("pypa/gh-action-pypi-publish")),
  ).toBe(true);
});
it("sets up every job through the shared composite action right after checkout", () => {
  for (const name of workflowNames)
    for (const job of Object.values(workflow(name).jobs)) {
      const actions = job.steps.map(actionName);
      const checkout = actions.indexOf("actions/checkout");
      expect(checkout).toBeGreaterThanOrEqual(0);
      expect(actions[checkout + 1]).toBe("./.github/actions/setup");
      expect(actions).not.toContain("pnpm/action-setup");
      expect(job.steps.map((step) => step.run)).not.toContain(
        "pnpm install --frozen-lockfile",
      );
    }
});
it("pins the native harness CLIs in one file that the workflows and the canary read", () => {
  const devDependencies = z
    .object({ devDependencies: z.record(z.string(), z.string()) })
    .parse(
      JSON.parse(
        readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
      ),
    ).devDependencies;
  expect(Object.keys(harnessVersions).sort()).toEqual([
    "claude",
    "codex",
    "gemini",
    "opencode",
    "opencode-cli",
    "pi",
  ]);
  for (const entry of Object.values(harnessVersions))
    expect(entry.version).toMatch(/^\d+\.\d+\.\d+$/);
  // pi is installed from the workspace, so its pin is the root devDependency.
  expect(devDependencies[harnessVersions.pi?.package ?? ""]).toBe(
    harnessVersions.pi?.version,
  );
  for (const name of ["browser-review", "live-canary"]) {
    const installs = Object.values(workflow(name).jobs)
      .flatMap((job) => job.steps)
      .filter((step) => step.run?.includes("npm install --global"));
    expect(installs).toHaveLength(1);
    expect(installs[0]?.run).toContain("scripts/harness-versions.json");
    expect(installs[0]?.run).not.toMatch(/@\d+\.\d+\.\d+/);
  }
});
// @req R-INF-03
it("previews same-repository PRs with OIDC and a separate preview role", () => {
  const config = workflow("deploy");
  expect(config.on).toHaveProperty("pull_request");
  expect(config.jobs.preview).toMatchObject({
    environment: "preview",
    permissions: { "id-token": "write" },
  });
  expect(config.jobs.preview?.if).toContain(
    "head.repo.full_name == github.repository",
  );
  expect(
    config.jobs.preview?.steps.find(usesAction("pulumi/actions"))?.with
      ?.command,
  ).toBe("preview");
  expect(
    config.jobs.preview?.steps.find(
      usesAction("aws-actions/configure-aws-credentials"),
    )?.with?.["role-to-assume"],
  ).toBe("${{ vars.AWS_PREVIEW_ROLE_ARN }}");
});
// @req R-INF-03
it("deploys the successful CI commit and puts production behind its GitHub environment", () => {
  const config = workflow("deploy");
  expect(config.jobs.deploy?.if).toMatch(
    /^vars\.DEPLOYMENTS_ENABLED == 'true' && \(/,
  );
  expect(config.on.workflow_run).toMatchObject({
    workflows: ["CI"],
    branches: ["main"],
    types: ["completed"],
  });
  expect(config.jobs.deploy?.if).toContain(
    "github.event.workflow_run.conclusion == 'success'",
  );
  expect(config.jobs.deploy?.if).toContain(
    "github.event.workflow_run.event == 'push'",
  );
  expect(config.jobs.deploy?.if).toContain(
    "github.event.workflow_run.head_repository.full_name == github.repository",
  );
  expect(config.jobs.deploy?.if).toContain("github.ref == 'refs/heads/main'");
  expect(config.jobs.deploy?.environment).toBe("${{ inputs.stack || 'dev' }}");
  expect(
    config.jobs.deploy?.steps.find(usesAction("actions/checkout"))?.with?.ref,
  ).toBe("${{ github.event.workflow_run.head_sha || github.sha }}");
  expect(
    config.jobs.deploy?.steps.find(usesAction("pulumi/actions"))?.with?.command,
  ).toBe("up");
  expect(
    config.jobs.deploy?.steps.find((step) => step.run === "pnpm verify")?.if,
  ).toContain("github.event_name == 'workflow_dispatch'");
});
// @req R-INF-03
it("skips preview and deploy with a notice when the run has no AWS region or role", () => {
  const config = workflow("deploy");
  for (const [job, role] of [
    ["preview", "AWS_PREVIEW_ROLE_ARN"],
    ["deploy", "AWS_DEPLOY_ROLE_ARN"],
  ] as const) {
    const [check, ...rest] = config.jobs[job]?.steps ?? [];
    // Environment-scoped variables bind after the job-level `if`, so the check is the first step
    // and reads them as step environment. Dependabot runs and unconfigured environments have none.
    expect(check?.id).toBe("aws");
    expect(check?.uses).toBeUndefined();
    expect(check?.env).toEqual({
      AWS_REGION: "${{ vars.AWS_REGION }}",
      AWS_ROLE_ARN: `\${{ vars.${role} }}`,
    });
    expect(check?.run).toContain(
      '[ -z "$AWS_REGION" ] || [ -z "$AWS_ROLE_ARN" ]',
    );
    expect(check?.run).toContain(
      `::notice::Skipped: Set AWS_REGION and ${role}`,
    );
    expect(check?.run).toContain("exit 0");
    expect(check?.run).not.toContain("exit 1");
    expect(check?.run).toContain(`echo 'configured=false' >> "$GITHUB_OUTPUT"`);
    expect(check?.run).toContain(`echo 'configured=true' >> "$GITHUB_OUTPUT"`);
    // Every other step, checkout included, waits on that output: a skipped job prints the notice
    // and nothing else.
    expect(rest.length).toBeGreaterThanOrEqual(4);
    for (const step of rest)
      expect(step.if).toContain("steps.aws.outputs.configured == 'true'");
  }
  // OIDC or nothing: the pipeline holds no AWS keys and no secret beyond the Pulumi token.
  const text = readFileSync(
    new URL("../../.github/workflows/deploy.yml", import.meta.url),
    "utf8",
  );
  expect(text).not.toMatch(
    /aws-access-key-id|aws-secret-access-key|AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY/,
  );
  expect(new Set(text.match(/secrets\.[A-Z_]+/g))).toEqual(
    new Set(["secrets.PULUMI_ACCESS_TOKEN"]),
  );
});
// @req R-INF-05
it("runs fixture redaction, integration, E2E, schema drift, and traceability checks in CI", () => {
  // The suites run in parallel jobs; together the jobs run what one job used to.
  const config = workflow("ci");
  const jobs = Object.values(config.jobs).map((job) =>
    job.steps.map((step) => step.run),
  );
  const steps = jobs.flat();
  for (const script of [
    "fixtures:check",
    "test:e2e:services",
    "openapi:check",
    "db:validate",
    "db:diff",
    "spec:check",
  ]) {
    expect(steps).toContain(`pnpm ${script}`);
  }
  // Every shard and every part of `test:e2e:built` has a job.
  for (const suite of ["browser", "saas"])
    expect(steps).toContain(
      `pnpm --filter @agentcommons/dashboard test:${suite}:built`,
    );
  for (const [job, command] of [
    ["integration", "pnpm test:integration"],
    ["workspace", "pnpm --filter @agentcommons/dashboard test:workspace:built"],
  ] as const) {
    const { strategy, steps: own } = config.jobs[job] ?? {};
    const { shard } = z
      .strictObject({ shard: z.array(z.number()) })
      .parse(strategy?.matrix);
    expect(shard).toEqual(shard.map((_, index) => index + 1));
    expect(own?.map((step) => step.run)).toContain(
      `${command} --shard=\${{ matrix.shard }}/\${{ strategy.job-total }}`,
    );
  }
  // The Compose test takes the flag from its job; no other suite reads it.
  expect(config.jobs.e2e).toMatchObject({
    strategy: { matrix: { embeddings: ["false", "true"] } },
    env: { EMBEDDINGS_ENABLED: "${{ matrix.embeddings }}" },
  });
  expect(steps).not.toContain("pnpm test:e2e");
  // Each job builds once, before anything it runs against the build.
  for (const job of jobs) {
    expect(job.filter((step) => step === "pnpm build")).toHaveLength(1);
    const suites = job.flatMap((step, index) =>
      step?.includes("test:") ? [index] : [],
    );
    expect(job.indexOf("pnpm build")).toBeLessThan(Math.min(...suites));
  }
});
// @req R-DASH-07
it("schedules the live browser review and keeps provider credentials out of fork jobs and artifacts", () => {
  const config = workflow("browser-review");
  scheduleSchema.parse(config.on.schedule);
  expect(config.on).toHaveProperty("workflow_dispatch");
  expect(pathTriggerSchema.parse(config.on.pull_request).paths).toContain(
    "apps/dashboard/**",
  );
  expect(config.permissions).toEqual({ contents: "read" });
  const review = config.jobs.review;
  expect(review?.if).toContain(
    "github.event.pull_request.head.repo.full_name == github.repository",
  );
  const credentialSteps =
    review?.steps.filter((step) => step.env?.ANTHROPIC_API_KEY) ?? [];
  expect(credentialSteps).toHaveLength(1);
  expect(credentialSteps[0]?.run).toContain("pnpm test:browser-agent");
  // Without the optional key the scheduled review skips with a notice instead of failing.
  expect(credentialSteps[0]?.run).toContain("::notice::Skipped");
  expect(credentialSteps[0]?.run).toContain("exit 0");
  expect(credentialSteps[0]?.run).not.toContain("exit 1");
  expect(
    review?.steps.find(usesAction("actions/upload-artifact"))?.with?.path,
  ).toBe("test-results/browser-agent/report.json");
});
it("runs the live canary nightly and on every native adapter change, with read-only workflow permissions", () => {
  const config = workflow("live-canary");
  expect(config.on).not.toHaveProperty("push");
  scheduleSchema.parse(config.on.schedule);
  const paths = pathTriggerSchema.parse(config.on.pull_request).paths;
  for (const path of [
    "packages/hook/**",
    "packages/pi-extension/**",
    "packages/traces/**",
    "packages/core/normalizers/**",
    "packages/core/redaction/**",
    "packages/core/schemas/**",
    "packages/core/format/**",
    "apps/api/src/services/trace-projection.ts",
    "apps/api/src/services/trace-audit-projection.ts",
    "scripts/canary-*.ts",
    "scripts/canary/**",
    "scripts/harness-versions.json",
    "apps/api/src/services/jobs.ts",
    "apps/api/src/routes/**",
    "apps/api/src/mcp/**",
    "fixtures/hooks/**",
  ])
    expect(paths).toContain(path);
  expect(config.permissions).toEqual({ contents: "read" });
  const canary = config.jobs.canary;
  expect(canary?.if).toContain(
    "github.event.pull_request.head.repo.full_name == github.repository",
  );
  expect(
    canary?.steps.some((step) => step.run?.includes("pnpm test:canary")),
  ).toBe(true);
  expect(
    canary?.steps.find(usesAction("actions/upload-artifact"))?.with?.path,
  ).toBe(
    "test-results/live-canary/report.json\ntest-results/live-canary/*-mobile.png\n",
  );
});
// @req R-INF-08
it("publishes a signed multi-architecture image per green main commit with only the workflow token", () => {
  const config = workflow("release");
  expect(config.on.workflow_run).toMatchObject({
    workflows: ["CI"],
    branches: ["main"],
    types: ["completed"],
  });
  expect(config.on).toHaveProperty("workflow_dispatch");
  expect(config.permissions).toEqual({
    contents: "read",
    packages: "write",
    "id-token": "write",
  });
  expect(Object.keys(config.jobs)).toEqual(["build", "image"]);
  const build = config.jobs.build;
  const image = config.jobs.image;
  for (const condition of [
    "github.event.workflow_run.event == 'push'",
    "github.event.workflow_run.conclusion == 'success'",
    "github.event.workflow_run.head_branch == 'main'",
    "github.event.workflow_run.head_repository.full_name == github.repository",
    "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main'",
  ])
    expect(build?.if).toContain(condition);
  // The tags are written only after both architectures are pushed.
  expect(image?.needs).toBe("build");
  // Each architecture builds on a runner of its own kind: nothing is emulated.
  expect(build?.strategy?.matrix).toEqual({
    include: [
      { architecture: "amd64", runner: "ubuntu-latest" },
      { architecture: "arm64", runner: "ubuntu-24.04-arm" },
    ],
  });
  expect(build?.["runs-on"]).toBe("${{ matrix.runner }}");
  for (const job of [build, image])
    expect(job?.steps.find(usesAction("actions/checkout"))?.with?.ref).toBe(
      "${{ github.event.workflow_run.head_sha || github.sha }}",
    );
  const actions = [build, image].flatMap(
    (job) => job?.steps.map(actionName) ?? [],
  );
  expect(actions).not.toContain("docker/setup-qemu-action");
  for (const job of [build, image])
    expect(
      job?.steps.find(usesAction("docker/login-action"))?.with,
    ).toMatchObject({
      registry: "ghcr.io",
      password: "${{ secrets.GITHUB_TOKEN }}",
    });
  const push = build?.steps.find(usesAction("docker/build-push-action"))?.with;
  expect(push).toMatchObject({
    context: ".",
    platforms: "linux/${{ matrix.architecture }}",
    outputs:
      "type=image,name=${{ steps.release.outputs.image }},push-by-digest=true,name-canonical=true,push=true",
  });
  // An architecture's build is pushed untagged, so `stable` never names half a release.
  expect(push).not.toHaveProperty("tags");
  expect(z.string().parse(push?.labels)).toContain(
    "org.opencontainers.image.source=",
  );
  // The revision and created stamps travel as build arguments so the Dockerfile writes the
  // labels once, for this workflow and for an on-host build alike (R-INF-14).
  const buildArgs = z.string().parse(push?.["build-args"]);
  for (const argument of [
    "AGENTCOMMONS_VERSION=${{ steps.release.outputs.version }}",
    "AGENTCOMMONS_REVISION=${{ github.event.workflow_run.head_sha || github.sha }}",
    "AGENTCOMMONS_CREATED=${{ steps.release.outputs.created }}",
  ])
    expect(buildArgs).toContain(argument);
  for (const job of [build, image]) {
    const release = job?.steps.find((step) =>
      step.run?.includes("GITHUB_OUTPUT"),
    );
    expect(release?.run).toContain(
      "ghcr.io/${GITHUB_REPOSITORY_OWNER,,}/agentcommons",
    );
    expect(release?.run).toContain("git rev-parse --short=12 HEAD");
  }
  const manifest = image?.steps.find((step) =>
    step.run?.includes("imagetools create"),
  )?.run;
  expect(manifest).toContain(
    '--tag "$IMAGE:sha-$VERSION" --tag "$IMAGE:stable"',
  );
  // Both architectures or no release.
  expect(manifest).toContain('test "$(ls | wc -l)" -eq 2');
  expect(
    image?.steps.some(
      (step) =>
        step.run ===
        'cosign sign --yes "${{ steps.release.outputs.image }}@${{ steps.manifest.outputs.digest }}"',
    ),
  ).toBe(true);
  // No cloud account: no AWS action, no configured secret beyond the workflow's own token.
  expect(actions.some((action) => action?.startsWith("aws-actions/"))).toBe(
    false,
  );
  const text = readFileSync(
    new URL("../../.github/workflows/release.yml", import.meta.url),
    "utf8",
  );
  expect(text).not.toMatch(/aws|pulumi/i);
  expect([...new Set(text.match(/secrets\.[A-Z_]+/g))]).toEqual([
    "secrets.GITHUB_TOKEN",
  ]);
});
