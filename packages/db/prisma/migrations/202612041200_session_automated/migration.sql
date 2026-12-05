-- A launcher marks the sessions it starts as automated (AGENTCOMMONS_AUTOMATED=1,
-- ADR 0109). The mark is the one automation fact only control knows: `spawned` reads
-- parent_relation and `no_turn` reads the projection, so the session views derive the
-- public `automation` column from the three. Set once at ingest and never withdrawn.
ALTER TABLE public.trace_session_control ADD COLUMN automated boolean NOT NULL DEFAULT false;

-- The control dictionary view gains the column at the end; ClickHouse reads it by name.
CREATE OR REPLACE VIEW trace_control.session_scope WITH (security_barrier='true') AS
 SELECT c.organization_id,
    c.id AS session_id,
    c.published_revision,
    c.redaction_generation,
    (((c.visibility = 'PUBLIC'::public."Visibility") AND (c.purged_at IS NULL)))::integer AS visible,
    ((c.purged_at IS NOT NULL))::integer AS purged,
    COALESCE(c.embedding_revision, (0)::bigint) AS embedding_revision,
    COALESCE(c.embedding_source_revision, (0)::bigint) AS embedding_source_revision,
    COALESCE(s.embeddings_enabled, 0) AS embeddings_enabled,
    COALESCE(s.paid_embeddings, 0) AS paid_embeddings,
    c.parent_session_id,
    (c.parent_relation)::text AS parent_relation,
    c.parent_native_ref,
    (c.status)::text AS status,
    c.ended_at,
    c.last_activity_at,
    (c.visibility)::text AS visibility,
    c.purged_at,
    c.user_id,
    (c.harness)::text AS harness,
    c.harness_session_id,
    c.ingest_api_key_id,
    c.installation_id,
    c.started_at,
    (c.parent_tool_use_id)::text AS parent_tool_use_id,
    (c.automated)::integer AS automated
   FROM (public.trace_session_control c
     LEFT JOIN trace_control.organization_settings s ON ((s.organization_id = c.organization_id)));
