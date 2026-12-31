-- Stored labels (ADR 0114). The version of the projection rules that wrote the published
-- revision, and the revision whose rows and search corpus copy that version is known to have
-- written: a session behind either is rebuilt from its raw records. A server without these
-- columns publishes without moving them, so its sessions are found too.
ALTER TABLE public.trace_session_control
  ADD COLUMN projection_version integer NOT NULL DEFAULT 0,
  ADD COLUMN projected_revision bigint NOT NULL DEFAULT 0;
-- A rebuild is a publication with no new records, ordered with uploads by its outbox row.
ALTER TABLE public.trace_outbox DROP CONSTRAINT trace_outbox_kind_check;
ALTER TABLE public.trace_outbox ADD CONSTRAINT trace_outbox_kind_check CHECK (kind = ANY (ARRAY['ingest'::text, 'rescan'::text, 'purge'::text, 'embedding'::text, 'reproject'::text]));

-- The tops of a session's visible parent chain. The walk is the API's own (`sessionLinks`):
-- it follows parents while they are published and not purged. Element 1 is where an admin's
-- walk ends; element 2 where a member's does, which also stops below a private parent. A
-- loop over keyed reads costs a few index lookups per session with a parent, where a
-- recursive query planned and run per row would not finish for a large organization.
CREATE FUNCTION trace_control.visible_roots(organization text, session uuid, parent uuid) RETURNS uuid[]
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  admin_root uuid := session;
  member_root uuid := session;
  all_public boolean := true;
  walked uuid[] := ARRAY[session];
  ancestor uuid := parent;
  above uuid;
  is_public boolean;
BEGIN
  WHILE ancestor IS NOT NULL AND NOT ancestor = ANY (walked) LOOP
    SELECT p.parent_session_id, p.visibility = 'PUBLIC'::public."Visibility" INTO above, is_public
      FROM public.trace_session_control p
      WHERE p.organization_id = organization AND p.id = ancestor
        AND p.published_revision > 0 AND p.purged_at IS NULL;
    EXIT WHEN NOT FOUND;
    all_public := all_public AND is_public;
    admin_root := ancestor;
    IF all_public THEN member_root := ancestor; END IF;
    walked := walked || ancestor;
    ancestor := above;
  END LOOP;
  RETURN ARRAY[admin_root, member_root];
END $$;
REVOKE ALL ON FUNCTION trace_control.visible_roots(text, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION trace_control.visible_roots(text, uuid, uuid) TO ac_trace_control;

-- The control view gains them at the end. The session views show a caller only the element
-- for their authority. PostgreSQL computes the column, and joins the parent, only for a
-- query that asks for it. Most chains end at the parent, which that join answers; only a
-- longer one is walked.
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
    (c.automated)::integer AS automated,
    CASE WHEN p.id IS NULL OR c.purged_at IS NOT NULL THEN ARRAY[c.id, c.id]
    WHEN p.parent_session_id IS NULL THEN ARRAY[p.id, CASE WHEN p.visibility = 'PUBLIC'::public."Visibility" THEN p.id ELSE c.id END]
    ELSE trace_control.visible_roots(c.organization_id, c.id, c.parent_session_id) END AS visible_roots
   FROM ((public.trace_session_control c
     LEFT JOIN trace_control.organization_settings s ON ((s.organization_id = c.organization_id)))
     LEFT JOIN public.trace_session_control p ON (((p.organization_id = c.organization_id) AND (p.id = c.parent_session_id) AND (p.published_revision > 0) AND (p.purged_at IS NULL))));
