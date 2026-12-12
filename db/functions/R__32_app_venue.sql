-- =============================================================================
-- app.* venue: dining areas, tables, QR tokens, kitchen stations.
-- Repeatable. Runs as dinecore_exec.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL ROLE dinecore_exec;

-- -----------------------------------------------------------------------------
-- Dining areas
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.area_create(p_branch_id uuid, p_name text, p_sort_order int DEFAULT 0)
RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_id uuid;
BEGIN
    PERFORM core.assert_permission('table.manage');
    PERFORM core.assert_branch(p_branch_id);
    BEGIN
        INSERT INTO core.dining_areas (tenant_id, branch_id, name, sort_order)
        VALUES (core.ctx_tenant_id(), p_branch_id, trim(p_name), coalesce(p_sort_order, 0))
        RETURNING id INTO v_id;
    EXCEPTION WHEN unique_violation THEN
        RAISE EXCEPTION 'An area named "%" already exists', p_name USING ERRCODE = 'DC409', HINT = 'name_taken';
    END;
    PERFORM core.audit('area.created', 'dining_area', v_id, jsonb_build_object('name', p_name), p_branch_id);
    RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION app.area_update(p_id uuid, p_version int, p_name text, p_sort_order int)
RETURNS int
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_branch uuid; v_version int;
BEGIN
    PERFORM core.assert_permission('table.manage');
    SELECT branch_id INTO v_branch FROM core.dining_areas WHERE id = p_id AND archived_at IS NULL;
    PERFORM core.assert_branch(v_branch);
    BEGIN
        UPDATE core.dining_areas SET name = trim(p_name), sort_order = coalesce(p_sort_order, 0)
         WHERE id = p_id AND version = p_version RETURNING version INTO v_version;
    EXCEPTION WHEN unique_violation THEN
        RAISE EXCEPTION 'An area named "%" already exists', p_name USING ERRCODE = 'DC409', HINT = 'name_taken';
    END;
    IF v_version IS NULL THEN
        RAISE EXCEPTION 'This area was changed by someone else. Reload and try again.' USING ERRCODE = 'DC409', HINT = 'version_conflict';
    END IF;
    PERFORM core.audit('area.updated', 'dining_area', p_id, jsonb_build_object('name', p_name), v_branch);
    RETURN v_version;
END $$;

CREATE OR REPLACE FUNCTION app.area_archive(p_id uuid, p_version int)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_branch uuid;
BEGIN
    PERFORM core.assert_permission('table.manage');
    SELECT branch_id INTO v_branch FROM core.dining_areas WHERE id = p_id AND archived_at IS NULL;
    PERFORM core.assert_branch(v_branch);
    IF EXISTS (SELECT 1 FROM core.tables WHERE area_id = p_id AND archived_at IS NULL) THEN
        RAISE EXCEPTION 'Move or remove the tables in this area first' USING ERRCODE = 'DC422', HINT = 'area_not_empty';
    END IF;
    UPDATE core.dining_areas SET archived_at = now() WHERE id = p_id AND version = p_version;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'This area was changed by someone else. Reload and try again.' USING ERRCODE = 'DC409', HINT = 'version_conflict';
    END IF;
    PERFORM core.audit('area.archived', 'dining_area', p_id, '{}', v_branch);
END $$;

-- -----------------------------------------------------------------------------
-- Tables (+ QR). Listing includes the live session state for the floor view.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.floor(p_branch_id uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM core.assert_permission('table.read');
    PERFORM core.assert_branch(p_branch_id);
    RETURN jsonb_build_object(
        'areas', coalesce((
            SELECT jsonb_agg(jsonb_build_object('id', a.id, 'name', a.name, 'sortOrder', a.sort_order, 'version', a.version)
                             ORDER BY a.sort_order, a.name)
            FROM core.dining_areas a WHERE a.branch_id = p_branch_id AND a.archived_at IS NULL), '[]'),
        'tables', coalesce((
            SELECT jsonb_agg(jsonb_build_object(
                'id', t.id, 'areaId', t.area_id, 'label', t.label, 'seats', t.seats, 'isActive', t.is_active,
                'version', t.version,
                'qrToken', (SELECT q.token FROM core.table_qr_tokens q WHERE q.table_id = t.id AND q.revoked_at IS NULL),
                'session', (
                    SELECT jsonb_build_object(
                        'id', s.id, 'status', s.status, 'confirmed', s.confirmed, 'openedAt', s.opened_at,
                        'guests', (SELECT count(*) FROM core.session_guests g WHERE g.session_id = s.id),
                        'activeOrders', (SELECT count(*) FROM core.orders o WHERE o.session_id = s.id
                                          AND o.status NOT IN ('served','completed','cancelled')),
                        'readyOrders', (SELECT count(*) FROM core.orders o WHERE o.session_id = s.id AND o.status = 'ready'),
                        'awaitingConfirmation', (SELECT count(*) FROM core.orders o WHERE o.session_id = s.id
                                                  AND o.status = 'awaiting_confirmation'),
                        'openRequests', (SELECT coalesce(jsonb_agg(r.kind), '[]') FROM core.service_requests r
                                          WHERE r.session_id = s.id AND r.status <> 'resolved'),
                        'subtotal', (SELECT coalesce(sum(oi.line_total), 0)::text FROM core.order_items oi
                                     JOIN core.orders o ON o.id = oi.order_id
                                     WHERE o.session_id = s.id AND oi.status <> 'cancelled'),
                        'billStatus', (SELECT b.status FROM core.bills b WHERE b.session_id = s.id AND b.status <> 'void'))
                    FROM core.table_sessions s WHERE s.table_id = t.id AND s.status <> 'closed'))
                ORDER BY t.label)
            FROM core.tables t WHERE t.branch_id = p_branch_id AND t.archived_at IS NULL), '[]'));
END $$;

CREATE OR REPLACE FUNCTION app.table_create(
    p_branch_id uuid, p_area_id uuid, p_label text, p_seats int, p_qr_token text
)
RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_id uuid; v_limit int; v_count int;
BEGIN
    PERFORM core.assert_permission('table.manage');
    PERFORM core.assert_branch(p_branch_id);

    SELECT p.max_tables INTO v_limit FROM core.tenants t JOIN core.subscription_plans p ON p.id = t.plan_id
     WHERE t.id = core.ctx_tenant_id() FOR UPDATE OF t;
    SELECT count(*) INTO v_count FROM core.tables WHERE archived_at IS NULL;
    IF v_count >= v_limit THEN
        RAISE EXCEPTION 'Your plan allows % tables. Upgrade to add more.', v_limit USING ERRCODE = 'DC422', HINT = 'plan_limit';
    END IF;

    BEGIN
        INSERT INTO core.tables (tenant_id, branch_id, area_id, label, seats)
        VALUES (core.ctx_tenant_id(), p_branch_id, p_area_id, trim(p_label), coalesce(p_seats, 4))
        RETURNING id INTO v_id;
    EXCEPTION
        WHEN unique_violation THEN
            RAISE EXCEPTION 'Table "%" already exists in this branch', p_label USING ERRCODE = 'DC409', HINT = 'label_taken';
        WHEN foreign_key_violation THEN
            RAISE EXCEPTION 'Dining area not found' USING ERRCODE = 'DC404';
    END;

    INSERT INTO core.table_qr_tokens (tenant_id, table_id, token, created_by)
    VALUES (core.ctx_tenant_id(), v_id, p_qr_token, core.ctx_user_id());

    PERFORM core.audit('table.created', 'table', v_id, jsonb_build_object('label', p_label), p_branch_id);
    RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION app.table_update(
    p_id uuid, p_version int, p_area_id uuid, p_label text, p_seats int, p_is_active boolean
)
RETURNS int
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_branch uuid; v_version int;
BEGIN
    PERFORM core.assert_permission('table.manage');
    SELECT branch_id INTO v_branch FROM core.tables WHERE id = p_id AND archived_at IS NULL;
    PERFORM core.assert_branch(v_branch);
    BEGIN
        UPDATE core.tables SET area_id = p_area_id, label = trim(p_label), seats = p_seats, is_active = p_is_active
         WHERE id = p_id AND version = p_version RETURNING version INTO v_version;
    EXCEPTION
        WHEN unique_violation THEN
            RAISE EXCEPTION 'Table "%" already exists in this branch', p_label USING ERRCODE = 'DC409', HINT = 'label_taken';
        WHEN foreign_key_violation THEN
            RAISE EXCEPTION 'Dining area not found' USING ERRCODE = 'DC404';
    END;
    IF v_version IS NULL THEN
        RAISE EXCEPTION 'This table was changed by someone else. Reload and try again.' USING ERRCODE = 'DC409', HINT = 'version_conflict';
    END IF;
    PERFORM core.audit('table.updated', 'table', p_id, jsonb_build_object('label', p_label, 'active', p_is_active), v_branch);
    RETURN v_version;
END $$;

CREATE OR REPLACE FUNCTION app.table_archive(p_id uuid, p_version int)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_branch uuid;
BEGIN
    PERFORM core.assert_permission('table.manage');
    SELECT branch_id INTO v_branch FROM core.tables WHERE id = p_id AND archived_at IS NULL;
    PERFORM core.assert_branch(v_branch);
    IF EXISTS (SELECT 1 FROM core.table_sessions WHERE table_id = p_id AND status <> 'closed') THEN
        RAISE EXCEPTION 'This table has an open session' USING ERRCODE = 'DC422', HINT = 'session_open';
    END IF;
    UPDATE core.tables SET archived_at = now(), is_active = false WHERE id = p_id AND version = p_version;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'This table was changed by someone else. Reload and try again.' USING ERRCODE = 'DC409', HINT = 'version_conflict';
    END IF;
    UPDATE core.table_qr_tokens SET revoked_at = now() WHERE table_id = p_id AND revoked_at IS NULL;
    PERFORM core.audit('table.archived', 'table', p_id, '{}', v_branch);
END $$;

-- Issue a new QR token (revokes the current one). p_token is generated by the API.
CREATE OR REPLACE FUNCTION app.table_qr_issue(p_table_id uuid, p_token text)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_branch uuid;
BEGIN
    PERFORM core.assert_permission('table.manage');
    SELECT branch_id INTO v_branch FROM core.tables WHERE id = p_table_id AND archived_at IS NULL;
    PERFORM core.assert_branch(v_branch);
    UPDATE core.table_qr_tokens SET revoked_at = now() WHERE table_id = p_table_id AND revoked_at IS NULL;
    INSERT INTO core.table_qr_tokens (tenant_id, table_id, token, created_by)
    VALUES (core.ctx_tenant_id(), p_table_id, p_token, core.ctx_user_id());
    PERFORM core.audit('table.qr_regenerated', 'table', p_table_id, '{}', v_branch);
    RETURN p_token;
END $$;

CREATE OR REPLACE FUNCTION app.table_qr_revoke(p_table_id uuid)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_branch uuid;
BEGIN
    PERFORM core.assert_permission('table.manage');
    SELECT branch_id INTO v_branch FROM core.tables WHERE id = p_table_id AND archived_at IS NULL;
    PERFORM core.assert_branch(v_branch);
    UPDATE core.table_qr_tokens SET revoked_at = now() WHERE table_id = p_table_id AND revoked_at IS NULL;
    PERFORM core.audit('table.qr_revoked', 'table', p_table_id, '{}', v_branch);
END $$;

-- -----------------------------------------------------------------------------
-- Kitchen stations (tenant-level)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.station_list()
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM core.require_tenant(); PERFORM core.require_user();
    RETURN coalesce((SELECT jsonb_agg(jsonb_build_object('id', s.id, 'name', s.name, 'color', s.color,
                                                          'sortOrder', s.sort_order, 'version', s.version)
                                      ORDER BY s.sort_order, s.name)
                     FROM core.kitchen_stations s WHERE s.archived_at IS NULL), '[]');
END $$;

CREATE OR REPLACE FUNCTION app.station_create(p_name text, p_color text, p_sort_order int DEFAULT 0)
RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_id uuid;
BEGIN
    PERFORM core.assert_permission('kitchen.manage');
    BEGIN
        INSERT INTO core.kitchen_stations (tenant_id, name, color, sort_order)
        VALUES (core.ctx_tenant_id(), trim(p_name), coalesce(p_color, '#ff8a3d'), coalesce(p_sort_order, 0))
        RETURNING id INTO v_id;
    EXCEPTION WHEN unique_violation THEN
        RAISE EXCEPTION 'A station named "%" already exists', p_name USING ERRCODE = 'DC409', HINT = 'name_taken';
    END;
    PERFORM core.audit('station.created', 'kitchen_station', v_id, jsonb_build_object('name', p_name));
    RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION app.station_update(p_id uuid, p_version int, p_name text, p_color text, p_sort_order int)
RETURNS int
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_version int;
BEGIN
    PERFORM core.assert_permission('kitchen.manage');
    BEGIN
        UPDATE core.kitchen_stations SET name = trim(p_name), color = p_color, sort_order = coalesce(p_sort_order, 0)
         WHERE id = p_id AND version = p_version AND archived_at IS NULL RETURNING version INTO v_version;
    EXCEPTION WHEN unique_violation THEN
        RAISE EXCEPTION 'A station named "%" already exists', p_name USING ERRCODE = 'DC409', HINT = 'name_taken';
    END;
    IF v_version IS NULL THEN
        RAISE EXCEPTION 'This station was changed by someone else. Reload and try again.' USING ERRCODE = 'DC409', HINT = 'version_conflict';
    END IF;
    PERFORM core.audit('station.updated', 'kitchen_station', p_id, jsonb_build_object('name', p_name));
    RETURN v_version;
END $$;

CREATE OR REPLACE FUNCTION app.station_archive(p_id uuid, p_version int)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
BEGIN
    PERFORM core.assert_permission('kitchen.manage');
    UPDATE core.kitchen_stations SET archived_at = now() WHERE id = p_id AND version = p_version AND archived_at IS NULL;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'This station was changed by someone else. Reload and try again.' USING ERRCODE = 'DC409', HINT = 'version_conflict';
    END IF;
    -- Items routed here fall back to the general (no-station) ticket.
    UPDATE core.menu_items SET station_id = NULL WHERE station_id = p_id;
    PERFORM core.audit('station.archived', 'kitchen_station', p_id);
END $$;

COMMIT;
