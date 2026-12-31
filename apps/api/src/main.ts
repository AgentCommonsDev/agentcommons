import { DashboardService } from "./services/dashboards.js";
import { TraceAuditProjectionService } from "./services/trace-audit-projection.js";
import { TraceReaders, TraceRepository } from "@agentcommons/traces";
import { TraceProjectionService } from "./services/trace-projection.js";
import { TraceRebuildService } from "./services/trace-rebuild.js";
import { BillingMeterService } from "./services/billing-meter.js";
import { OrganizationEmbeddingsService } from "./services/organization-embeddings.js";
import { OrganizationSsoService } from "./services/organization-sso.js";
import { createPolicyCache } from "./services/policy-cache.js";
import { EmbeddingService } from "./embeddings/service.js";
import {
  FakeEmbeddingProvider,
  OpenAIEmbeddingProvider,
} from "./embeddings/provider.js";
import { SimilarService } from "./services/similar.js";
import { pathToFileURL } from "node:url";
import { PrismaClient } from "@agentcommons/db";
import { z } from "zod";
import {
  configureRedactionSamples,
  policyDefinitionSchema,
} from "@agentcommons/core";
import { redactionFingerprint } from "./services/redaction-fingerprint.js";
import { createApp } from "./app.js";
import { environment, type Env } from "./env.js";
import { AuthService } from "./services/auth.js";
import { AuditService } from "./services/audit.js";
import { MembershipService } from "./services/membership.js";
import { CursorCodec } from "./services/cursor.js";
import { PolicyService, seedPolicies } from "./services/policies.js";
import { ToolPolicyService, seedToolPolicy } from "./services/tool-policy.js";
import { SearchService } from "./services/search.js";
import { QueryService } from "./services/query.js";
import { SessionService } from "./services/session.js";
import { SessionEventsService } from "./services/session-events.js";
import { IngestService } from "./services/ingest.js";
import { AdminService } from "./services/admin.js";
import { JobService } from "./services/jobs.js";
import { HealthService } from "./services/health.js";
import { BillingService } from "./services/billing.js";
import { operatorActor, operatorContext } from "./auth/bootstrap.js";
import type { Services } from "./routes/services.js";

/** Compose the same services used by REST, MCP, workers, and integration tests. */
export async function createRuntime(env: Env) {
  const extras = z
    .array(policyDefinitionSchema)
    .parse(JSON.parse(env.REDACTION_EXTRA_PATTERNS));
  // Every redactor this process builds records a masked preview, a salted fingerprint and
  // the length for each hit, so the redaction ledger can identify a leaked secret without
  // ever storing it (§5.3, ADR 0076).
  configureRedactionSamples({
    fingerprint: redactionFingerprint(env.BETTER_AUTH_SECRET),
  });
  const prisma = new PrismaClient({ datasourceUrl: env.DATABASE_URL });
  const readers = new TraceReaders(env.clickhouse, prisma, {
    embeddings: env.EMBEDDINGS_ENABLED,
    saas: env.saas,
  });
  const traces = new TraceRepository(env.clickhouse);
  try {
    const policies = createPolicyCache(prisma);
    const audit = new AuditService(prisma, policies);
    const organizations = await prisma.organization.findMany({
      select: { id: true, slug: true },
    });
    const ssoOnlyOrgs = new Set(env.AUTH_SSO_ONLY_ORGS);
    for (const organization of organizations)
      await prisma.$transaction(async (tx) => {
        const inserted = await seedPolicies(tx, organization.id, null, extras);
        if (inserted > 0)
          await audit.write(
            operatorContext(),
            {
              action: "redaction.policies.seed",
              resourceType: "organization",
              resourceIds: [organization.id],
              actor: operatorActor(organization.id),
              detail: { inserted_count: inserted },
            },
            tx,
          );
        const toolPolicySeeded = await seedToolPolicy(tx, organization.id);
        if (toolPolicySeeded > 0)
          await audit.write(
            operatorContext(),
            {
              action: "tool_policy.seed",
              resourceType: "organization",
              resourceIds: [organization.id],
              actor: operatorActor(organization.id),
              detail: { inserted_count: toolPolicySeeded },
            },
            tx,
          );
        // Default-on SSO-only for named organizations (ADR 0093). Idempotent: the row is
        // written only when the setting is not already on, so revision does not churn on boot.
        if (ssoOnlyOrgs.has(organization.slug)) {
          const current = await tx.organizationSettings.findUnique({
            where: { organizationId: organization.id },
            select: { ssoOnly: true },
          });
          if (!current?.ssoOnly) {
            await tx.organizationSettings.upsert({
              where: { organizationId: organization.id },
              create: {
                organizationId: organization.id,
                ssoOnly: true,
                ssoRevision: 1,
              },
              update: { ssoOnly: true, ssoRevision: { increment: 1 } },
            });
            await audit.write(
              operatorContext(),
              {
                action: "organization.sso.reconcile",
                resourceType: "organization",
                resourceIds: [organization.id],
                actor: operatorActor(organization.id),
                detail: { sso_only: true },
              },
              tx,
            );
          }
        }
      });
    const cursors = new CursorCodec(env.BETTER_AUTH_SECRET);
    const provider = env.embeddingProvider
      ? env.embeddingProvider.name === "fake"
        ? new FakeEmbeddingProvider()
        : new OpenAIEmbeddingProvider({ apiKey: env.embeddingProvider.apiKey })
      : undefined;
    const embeddings = provider
      ? new EmbeddingService({
          prisma,
          audit,
          policies,
          traces,
          billing: env.billing,
          dailyTokenBudget: env.EMBEDDINGS_DAILY_TOKEN_BUDGET,
          provider,
        })
      : undefined;
    const dependencies = { prisma, readers, audit, cursors, saas: env.saas };
    const billingMeter =
      env.saas && env.auth.stripe
        ? new BillingMeterService({
            prisma,
            audit,
            stripe: env.auth.stripe.client,
          })
        : undefined;
    const projection: TraceProjectionService = new TraceProjectionService({
      prisma,
      audit,
      repository: traces,
      scheduleEmbeddings: (tx, data) => jobs.schedule(tx, data),
      auth: env.auth,
    });
    const query = new QueryService(dependencies, env.EMBEDDINGS_ENABLED);
    const dashboards = new DashboardService({ prisma, audit, query });
    const reportJobError = (error: Error) => {
      process.stderr.write(`${error.message}\n`);
    };
    const jobs: JobService = new JobService({
      traces: projection,
      rebuild: new TraceRebuildService({
        prisma,
        traces: projection,
        ledger: traces,
        onError: reportJobError,
      }),
      traceAudit: new TraceAuditProjectionService({
        prisma,
        audit,
        traces,
        readers,
        onError: reportJobError,
      }),
      dashboards,
      ...(billingMeter ? { billingMeter } : {}),
      authConfiguration: env.auth,
      prisma,
      audit,
      ...(embeddings ? { embeddings } : {}),
      connectionString: env.DATABASE_URL,
      auditRetentionDays: env.AUDIT_RETENTION_DAYS,
      onError: reportJobError,
    });
    const organizationEmbeddings = new OrganizationEmbeddingsService({
      saas: env.saas,
      prisma,
      audit,
      jobs,
      ...(provider ? { provider } : {}),
    });
    const auth = new AuthService(
      prisma,
      env.auth,
      audit,
      embeddings ? ["similar_sessions"] : [],
      jobs,
    );
    const organizationSso = new OrganizationSsoService({ prisma, audit });
    const services: Services = {
      dashboards,
      organizationEmbeddings,
      organizationSso,
      billing: new BillingService({
        prisma,
        audit,
        configuration: env.billing,
        auth: env.auth,
      }),
      auth,
      audit,
      ...(embeddings
        ? { similar: new SimilarService(dependencies, query) }
        : {}),
      jobs,
      health: new HealthService(prisma, traces),
      members: new MembershipService(prisma, env.auth, audit),
      search: new SearchService(
        dependencies,
        {
          context: env.SEARCH_CONTEXT_DEFAULT,
          limit: env.SEARCH_LIMIT_DEFAULT,
        },
        embeddings,
      ),
      query,
      sessions: new SessionService(dependencies),
      events: new SessionEventsService({ readers, auth, audit }),
      ingest: new IngestService({
        prisma,
        audit,
        billing: env.billing,
        traces: jobs,
      }),
      policies: new PolicyService({ prisma, audit, cursors, cache: policies }),
      toolPolicy: new ToolPolicyService({ prisma, audit, cursors }),
      admin: new AdminService({
        prisma,
        readers,
        audit,
        cursors,
        jobs,
        server: env.server,
      }),
    };
    return {
      services,
      jobs,
      async close() {
        await jobs.stop();
        await readers.close();
        await traces.close();
        await prisma.$disconnect();
      },
    };
  } catch (error) {
    await readers.close();
    await traces.close();
    await prisma.$disconnect();
    throw error;
  }
}

export async function main() {
  const env = environment();
  const runtime = await createRuntime(env);
  const app = await createApp({ env, services: runtime.services });
  app.addHook("onClose", async () => runtime.close());
  try {
    await runtime.jobs.start();
    await app.listen({ port: env.PORT, host: env.HOST });
  } catch (error) {
    await app.close();
    throw error;
  }
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => {
      void app.close().catch(() => {
        process.exitCode = 1;
      });
    });
  return app;
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    await main();
  } catch (error) {
    // The message names the failing setting or migration; values are never included.
    const reason = error instanceof Error ? error.message : String(error);
    process.stderr.write(
      `The server could not start: ${reason}\nCheck its configuration and database migrations.\n`,
    );
    process.exitCode = 1;
  }
}
