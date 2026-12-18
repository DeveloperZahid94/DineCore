-- =============================================================================
-- V035 — Deleting a restaurant for good, and putting it back from its backup.
--
-- A restaurant that has left the platform can be removed with all its data
-- (plat.tenant_delete_*, R__84), after its backup file has reached the admin's
-- computer; the file can be uploaded again later (plat.tenant_restore).
--
-- The append-only guards (payments, audit log, order events…) refuse every
-- DELETE. They now let one case through: the delete runs as the tables' owner
-- (only the owner's own functions can do that, and the owner could switch the
-- triggers off anyway) inside a transaction that named this very restaurant in
-- the setting dinecore.tenant_rewrite. The app's roles still cannot delete.
--
-- Putting rows back must not re-run what opening a table does (assigning a
-- waiter): that trigger stands aside for the restaurant being restored.
-- Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

-- True only while the owner itself removes or restores this restaurant.
CREATE FUNCTION core.tenant_rewrite_allowed(p_tenant uuid, p_table oid) RETURNS boolean
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT p_tenant IS NOT NULL
       AND current_setting('dinecore.tenant_rewrite', true) = p_tenant::text
       AND current_user = (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = p_table)
$$;

CREATE OR REPLACE FUNCTION core.tg_append_only() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' AND core.tenant_rewrite_allowed(OLD.tenant_id, TG_RELID) THEN
        RETURN OLD;
    END IF;
    RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = 'DC403';
END $$;

CREATE OR REPLACE FUNCTION core.tg_payments_guard() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF core.tenant_rewrite_allowed(OLD.tenant_id, TG_RELID) THEN RETURN OLD; END IF;
        RAISE EXCEPTION 'Payments cannot be deleted' USING ERRCODE = 'DC403';
    END IF;
    IF (NEW.amount, NEW.tendered, NEW.change_due, NEW.bill_id, NEW.recorded_by, NEW.recorded_at, NEW.idempotency_key, NEW.account_id, NEW.method)
       IS DISTINCT FROM (OLD.amount, OLD.tendered, OLD.change_due, OLD.bill_id, OLD.recorded_by, OLD.recorded_at, OLD.idempotency_key, OLD.account_id, OLD.method)
       OR NOT (OLD.status = 'completed' AND NEW.status = 'reversed') THEN
        RAISE EXCEPTION 'Payments are immutable; use a reversal' USING ERRCODE = 'DC403';
    END IF;
    RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION core.tg_account_transfer_immutable() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF core.tenant_rewrite_allowed(OLD.tenant_id, TG_RELID) THEN RETURN OLD; END IF;
        RAISE EXCEPTION 'Transfers cannot be deleted; void them' USING ERRCODE = 'DC403';
    END IF;
    IF (NEW.from_account_id, NEW.to_account_id, NEW.amount, NEW.transfer_date, NEW.note, NEW.idempotency_key, NEW.created_by, NEW.created_at)
       IS DISTINCT FROM (OLD.from_account_id, OLD.to_account_id, OLD.amount, OLD.transfer_date, OLD.note, OLD.idempotency_key, OLD.created_by, OLD.created_at)
       OR OLD.voided_at IS NOT NULL THEN
        RAISE EXCEPTION 'Transfers cannot be changed; void and record again' USING ERRCODE = 'DC409', HINT = 'immutable';
    END IF;
    RETURN NEW;
END $$;

-- A restored table session keeps the waiter it had; nothing new is assigned.
-- (This trigger runs with the owner's rights, so only the setting is checked:
-- skipping an automatic assignment is all it allows.)
CREATE OR REPLACE FUNCTION core.tg_session_assign() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF current_setting('dinecore.tenant_rewrite', true) = NEW.tenant_id::text THEN
        RETURN NULL;
    END IF;
    PERFORM core.assign_fill(NEW.branch_id);
    IF TG_OP = 'INSERT' AND (SELECT assign_mode FROM core.branches WHERE id = NEW.branch_id) = 'auto' THEN
        PERFORM core.assign_session(NEW.id, true);
    END IF;
    RETURN NULL;
END $$;

INSERT INTO meta.schema_migrations (version, name) VALUES ('035', 'tenant_delete');
COMMIT;
