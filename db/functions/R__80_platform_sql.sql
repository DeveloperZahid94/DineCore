-- =============================================================================
-- Platform SQL editor (V027). Repeatable.
--
-- Safety does not depend on reading the SQL text:
--   * statements run as dinecore_sql, which owns no table and can only SELECT,
--     and UPDATE / DELETE where granted below, on the views in `data`;
--   * reads go through a cursor in a READ ONLY transaction (one query, no writes);
--   * writes are wrapped in WITH (...), where PostgreSQL accepts no DDL.
--
-- After adding a table or column in a migration, touch this file so the views are
-- rebuilt (db/tests/T021 fails until then). Last change: pay_options, payment_claims, tables.online_pay_allowed (V037), users.pages / shift columns (V038).
-- Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

-- ---- one view per table, without secrets, limited to the chosen restaurant
DO $$
DECLARE
    secrets   text[] := '{password_hash,token_hash,token,stop_token,secret_enc,mfa_secret_enc,doc}';
    hidden    text[] := '{refresh_tokens,password_reset_tokens,platform_sessions}';
    -- History, money records and security: readable, never editable here.
    read_only text[] := '{audit_logs,sql_changes,bill_charges,bill_counters,order_counters,bill_items,bills,consent_events,order_events,
                          outbox_events,payment_claims,payment_reversals,payments,expense_payments,expenses,account_transfers,
                          pay_runs,pay_slips,pay_adjustments,table_moves,table_qr_tokens,tenant_backups}';
    fixed     text[] := '{id,tenant_id,created_at}';
    t record; cols text; upd text; scope text;
BEGIN
    FOR t IN SELECT c.relname::text AS name FROM pg_class c WHERE c.relnamespace = 'core'::regnamespace AND c.relkind = 'r' LOOP
        EXECUTE format('DROP VIEW IF EXISTS data.%I', t.name);
        CONTINUE WHEN t.name = ANY (hidden);
        SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum) FILTER (WHERE attname <> ALL (secrets)),
               string_agg(quote_ident(attname), ', ' ORDER BY attnum) FILTER (WHERE attname <> ALL (secrets || fixed)),
               CASE WHEN t.name = 'tenants' THEN 'id' WHEN bool_or(attname = 'tenant_id') THEN 'tenant_id' END
          INTO cols, upd, scope
          FROM pg_attribute WHERE attrelid = format('core.%I', t.name)::regclass AND attnum > 0 AND NOT attisdropped;
        EXECUTE format('CREATE VIEW data.%I AS SELECT %s FROM core.%I', t.name, cols, t.name)
             || CASE WHEN scope IS NULL THEN '' ELSE format(
                  ' WHERE coalesce(nullif(current_setting(''app.sql_scope'', true), ''''), %1$I::text) = %1$I::text', scope) END;
        EXECUTE format('GRANT SELECT ON data.%I TO dinecore_sql', t.name);
        IF scope IS NOT NULL AND t.name <> ALL (read_only) AND t.name NOT LIKE 'platform\_%' THEN
            EXECUTE format('GRANT UPDATE (%s) ON data.%I TO dinecore_sql', upd, t.name);
            IF t.name <> 'tenants' THEN EXECUTE format('GRANT DELETE ON data.%I TO dinecore_sql', t.name); END IF;
        END IF;
    END LOOP;
END $$;

-- ---- the two functions that run the statement, owned by the restricted role
GRANT CREATE ON SCHEMA data TO dinecore_sql;
SET LOCAL ROLE dinecore_sql;

CREATE OR REPLACE FUNCTION data._read(p_sql text, p_limit int) RETURNS json
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = data, pg_temp
AS $$
DECLARE c refcursor; r record; v_cols json; v_rows json[] := '{}'; v_more boolean := false; n int := 0;
BEGIN
    OPEN c FOR EXECUTE p_sql;                       -- refuses several statements and anything that is not a query
    LOOP
        FETCH c INTO r;
        EXIT WHEN NOT FOUND;
        IF n = p_limit THEN v_more := true; EXIT; END IF;
        n := n + 1;
        IF v_cols IS NULL THEN SELECT json_agg(e.key ORDER BY e.o) INTO v_cols FROM json_each(row_to_json(r)) WITH ORDINALITY AS e(key, value, o); END IF;
        -- Text, so money and large numbers arrive exactly as stored.
        v_rows := v_rows || (SELECT json_agg(left(e.value, 2000) ORDER BY e.o) FROM json_each_text(row_to_json(r)) WITH ORDINALITY AS e(key, value, o));
    END LOOP;
    CLOSE c;
    RETURN json_build_object('columns', coalesce(v_cols, '[]'), 'rows', array_to_json(v_rows), 'more', v_more);
END $$;

CREATE OR REPLACE FUNCTION data._write(p_sql text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = data, pg_temp
AS $$
DECLARE c refcursor; v jsonb;
BEGIN
    -- A cursor, not EXECUTE … INTO: EXECUTE runs every statement in p_sql and keeps only the last
    -- result, so 'UPDATE … ) SELECT …; DELETE …' would slip past the row cap and the undo copy.
    -- A cursor refuses several statements ("cannot open multi-query plan as cursor").
    OPEN c FOR EXECUTE 'WITH w AS (' || p_sql || E'\nRETURNING to_jsonb(old.*) AS o) SELECT coalesce(jsonb_agg(o), ''[]'') FROM w';
    FETCH c INTO v;
    CLOSE c;
    RETURN v;
END $$;

REVOKE ALL ON FUNCTION data._read(text, int), data._write(text) FROM PUBLIC;
RESET ROLE;
REVOKE CREATE ON SCHEMA data FROM dinecore_sql;

-- ---- entry points for the API: a signed-in platform admin only
CREATE OR REPLACE FUNCTION plat.sql_tables() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM plat._require_admin();
    RETURN jsonb_build_object(
        'tables', (SELECT jsonb_agg(jsonb_build_object(
                'name', c.relname, 'update', has_any_column_privilege('dinecore_sql', c.oid, 'UPDATE'), 'delete', has_table_privilege('dinecore_sql', c.oid, 'DELETE'),
                'columns', (SELECT jsonb_agg(jsonb_build_object('name', a.attname, 'type', format_type(a.atttypid, a.atttypmod)) ORDER BY a.attnum)
                              FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped)) ORDER BY c.relname)
            FROM pg_class c WHERE c.relnamespace = 'data'::regnamespace AND c.relkind = 'v'),
        'restaurants', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', id, 'name', name) ORDER BY name), '[]') FROM core.tenants));
END $$;

CREATE OR REPLACE FUNCTION plat.sql_read(p_sql text, p_tenant_id uuid) RETURNS json
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM plat._require_admin();
    PERFORM plat._audit('platform.sql_read', p_tenant_id, jsonb_build_object('sql', left(p_sql, 2000)));
    PERFORM set_config('app.sql_scope', coalesce(p_tenant_id::text, ''), true);
    PERFORM set_config('transaction_read_only', 'on', true);          -- cannot be switched back in this transaction
    RETURN data._read(p_sql, 500);
END $$;

-- p_expected NULL: dry run, everything is undone. Otherwise the number of rows the admin confirmed.
CREATE OR REPLACE FUNCTION plat.sql_write(p_sql text, p_tenant_id uuid, p_expected int) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_admin uuid := plat._require_admin(); v_before jsonb; n int;
BEGIN
    PERFORM set_config('app.sql_scope', coalesce(p_tenant_id::text, ''), true);
    BEGIN
        v_before := data._write(p_sql);
        n := jsonb_array_length(v_before);
        IF p_expected IS NULL THEN RAISE EXCEPTION USING ERRCODE = 'DCDRY', MESSAGE = 'dry run'; END IF;
    EXCEPTION WHEN SQLSTATE 'DCDRY' THEN NULL;       -- undoes the statement; the variables keep their values
    END;
    IF n > 5000 THEN
        RAISE EXCEPTION 'This would change % rows. The limit is 5000 at a time: use a WHERE that matches fewer.', n USING ERRCODE = 'DC422', HINT = 'too_many_rows';
    END IF;
    IF p_expected IS NOT NULL THEN
        IF n <> p_expected THEN
            RAISE EXCEPTION 'The data changed since the preview: % rows now, % confirmed. Nothing was changed.', n, p_expected USING ERRCODE = 'DC409', HINT = 'rows_changed';
        END IF;
        INSERT INTO core.sql_changes (admin_id, scope_id, statement, row_count, rows_before) VALUES (v_admin, p_tenant_id, p_sql, n, v_before);
        PERFORM plat._audit('platform.sql_write', p_tenant_id, jsonb_build_object('sql', left(p_sql, 2000), 'rows', n));
    END IF;
    RETURN jsonb_build_object('rows', n, 'sample', (SELECT coalesce(jsonb_agg(e), '[]') FROM (SELECT e FROM jsonb_array_elements(v_before) e LIMIT 20) s));
END $$;

COMMIT;
