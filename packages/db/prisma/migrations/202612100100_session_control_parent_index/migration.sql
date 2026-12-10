-- A session header names its children from control (ADR 0112), and the bounded session
-- relations filter control by parent for the child count. Both are keyed reads with this
-- index; without it they read every control row of the organization.
CREATE INDEX trace_session_control_organization_id_parent_session_id_idx ON public.trace_session_control USING btree (organization_id, parent_session_id);
