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
DECLARE v_tz text; v_start timestamptz; v_names boolean;
    -- Once per call, not per table (README: permission helpers into a variable).
    v_own boolean := app._own_tables_only(); v_me uuid := core.ctx_user_id();
BEGIN
    PERFORM core.assert_permission('table.read');
    PERFORM core.assert_branch(p_branch_id);
    SELECT timezone INTO v_tz FROM core.branches WHERE id = p_branch_id;
    v_start := (now() AT TIME ZONE v_tz)::date::timestamp AT TIME ZONE v_tz;
    v_names := core.has_permission('reservation.manage');   -- guest names only for those who handle bookings
    RETURN jsonb_build_object(
        'areas', coalesce((
            SELECT jsonb_agg(jsonb_build_object('id', a.id, 'name', a.name, 'sortOrder', a.sort_order, 'version', a.version)
                             ORDER BY a.sort_order, a.name)
            FROM core.dining_areas a WHERE a.branch_id = p_branch_id AND a.archived_at IS NULL), '[]'),
        'tables', coalesce((
            SELECT jsonb_agg(jsonb_build_object(
                'id', t.id, 'areaId', t.area_id, 'label', t.label, 'seats', t.seats, 'isActive', t.is_active,
                'version', t.version, 'posX', t.pos_x, 'posY', t.pos_y, 'shape', t.shape, 'splitBillAllowed', t.split_bill_allowed, 'gamesAllowed', t.games_allowed,
                'onlinePayAllowed', t.online_pay_allowed,
                'qrToken', (SELECT q.token FROM core.table_qr_tokens q WHERE q.table_id = t.id AND q.revoked_at IS NULL),
                -- Merged into another table's session (one bill).
                'linkedTo', (SELECT jsonb_build_object('sessionId', l.session_id, 'tableId', mt.id, 'label', mt.label)
                             FROM core.session_tables l JOIN core.table_sessions ms ON ms.id = l.session_id
                             JOIN core.tables mt ON mt.id = ms.table_id
                             WHERE l.table_id = t.id AND l.released_at IS NULL),
                -- Next booking within three hours (or up to 30 minutes late).
                'reservation', (SELECT jsonb_build_object('id', r.id, 'startsAt', r.starts_at, 'partySize', r.party_size,
                                                          'guestName', CASE WHEN v_names THEN r.guest_name END)
                                FROM core.reservations r
                                WHERE r.table_id = t.id AND r.status = 'booked'
                                  AND r.starts_at BETWEEN now() - interval '30 minutes' AND now() + interval '3 hours'
                                ORDER BY r.starts_at LIMIT 1),
                -- Served by another waiter (waiters only see their own tables).
                'otherWaiter', EXISTS (SELECT 1 FROM core.table_sessions s WHERE s.table_id = t.id AND s.status <> 'closed'
                                        AND v_own AND s.waiter_id IS NOT NULL AND s.waiter_id <> v_me),
                'session', (
                    SELECT jsonb_build_object(
                        'id', s.id, 'status', s.status, 'confirmed', s.confirmed, 'openedAt', s.opened_at,
                        'waiterId', s.waiter_id, 'waiterName', (SELECT w.full_name FROM core.users w WHERE w.id = s.waiter_id),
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
                        'billStatus', (SELECT b.status FROM core.bills b WHERE b.session_id = s.id AND b.status <> 'void'),
                        'linkedTables', (SELECT coalesce(jsonb_agg(jsonb_build_object('tableId', lt.id, 'label', lt.label) ORDER BY lt.label), '[]')
                                         FROM core.session_tables l JOIN core.tables lt ON lt.id = l.table_id
                                         WHERE l.session_id = s.id AND l.released_at IS NULL),
                        'partySize', (SELECT r.party_size FROM core.reservations r WHERE r.id = s.reservation_id))
                    FROM core.table_sessions s WHERE s.table_id = t.id AND s.status <> 'closed'
                      AND (NOT v_own OR s.waiter_id IS NULL OR s.waiter_id = v_me)))
                ORDER BY t.label)
            FROM core.tables t WHERE t.branch_id = p_branch_id AND t.archived_at IS NULL), '[]'),
        -- Dining time and turnover (sessions with at least one order).
        'stats', (
            SELECT jsonb_build_object(
                'avgDiningMinutes', round(avg(extract(epoch FROM s.closed_at - s.opened_at) / 60)
                                          FILTER (WHERE s.closed_at > now() - interval '30 days')::numeric, 0),
                'turnsToday', count(*) FILTER (WHERE s.opened_at >= v_start),
                'reservationsToday', (SELECT count(*) FROM core.reservations r WHERE r.branch_id = p_branch_id
                                       AND r.status IN ('booked', 'seated')
                                       AND r.starts_at >= v_start AND r.starts_at < v_start + interval '1 day'))
            FROM core.table_sessions s
            WHERE s.branch_id = p_branch_id AND s.status = 'closed' AND s.merged_into IS NULL
              AND s.closed_at > least(now() - interval '30 days', v_start)
              AND EXISTS (SELECT 1 FROM core.orders o WHERE o.session_id = s.id AND o.status <> 'cancelled')));
END $$;

DROP FUNCTION IF EXISTS app.table_create(uuid, uuid, text, int, text);
DROP FUNCTION IF EXISTS app.table_create(uuid, uuid, text, int, text, boolean);
DROP FUNCTION IF EXISTS app.table_create(uuid, uuid, text, int, text, boolean, boolean);
CREATE OR REPLACE FUNCTION app.table_create(
    p_branch_id uuid, p_area_id uuid, p_label text, p_seats int, p_qr_token text, p_split_bill boolean DEFAULT false,
    p_games boolean DEFAULT false, p_online_pay boolean DEFAULT false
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
        INSERT INTO core.tables (tenant_id, branch_id, area_id, label, seats, split_bill_allowed, games_allowed, online_pay_allowed)
        VALUES (core.ctx_tenant_id(), p_branch_id, p_area_id, trim(p_label), coalesce(p_seats, 4), coalesce(p_split_bill, false),
                coalesce(p_games, false), coalesce(p_online_pay, false))
        RETURNING id INTO v_id;
    EXCEPTION
        WHEN unique_violation THEN
            RAISE EXCEPTION 'Table "%" already exists in this branch', p_label USING ERRCODE = 'DC409', HINT = 'label_taken';
        WHEN foreign_key_violation THEN
            RAISE EXCEPTION 'Dining area not found' USING ERRCODE = 'DC404';
    END;

    INSERT INTO core.table_qr_tokens (tenant_id, table_id, token, created_by)
    VALUES (core.ctx_tenant_id(), v_id, p_qr_token, core.ctx_user_id());

    PERFORM core.audit('table.created', 'table', v_id, jsonb_build_object('label', p_label, 'splitBill', coalesce(p_split_bill, false), 'games', coalesce(p_games, false),
                                         'onlinePay', coalesce(p_online_pay, false)), p_branch_id);
    RETURN v_id;
END $$;

DROP FUNCTION IF EXISTS app.table_update(uuid, int, uuid, text, int, boolean);
DROP FUNCTION IF EXISTS app.table_update(uuid, int, uuid, text, int, boolean, boolean);
DROP FUNCTION IF EXISTS app.table_update(uuid, int, uuid, text, int, boolean, boolean, boolean);
CREATE OR REPLACE FUNCTION app.table_update(
    p_id uuid, p_version int, p_area_id uuid, p_label text, p_seats int, p_is_active boolean, p_split_bill boolean DEFAULT NULL,
    p_games boolean DEFAULT NULL, p_online_pay boolean DEFAULT NULL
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
        UPDATE core.tables SET area_id = p_area_id, label = trim(p_label), seats = p_seats, is_active = p_is_active,
                               split_bill_allowed = coalesce(p_split_bill, split_bill_allowed),
                               games_allowed = coalesce(p_games, games_allowed),
                               online_pay_allowed = coalesce(p_online_pay, online_pay_allowed)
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
    PERFORM core.audit('table.updated', 'table', p_id, jsonb_build_object('label', p_label, 'active', p_is_active, 'splitBill', p_split_bill, 'games', p_games,
                                         'onlinePay', p_online_pay), v_branch);
    RETURN v_version;
END $$;

-- Turn guest games on or off for every table in a branch at once.
CREATE OR REPLACE FUNCTION app.tables_set_games(p_branch_id uuid, p_allowed boolean)
RETURNS int
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_count int;
BEGIN
    PERFORM core.assert_permission('table.manage');
    PERFORM core.assert_module('games');
    PERFORM core.assert_branch(p_branch_id);
    UPDATE core.tables SET games_allowed = coalesce(p_allowed, false)
     WHERE branch_id = p_branch_id AND archived_at IS NULL AND games_allowed IS DISTINCT FROM coalesce(p_allowed, false);
    GET DIAGNOSTICS v_count = ROW_COUNT;
    PERFORM core.audit('tables.games_set', 'branch', p_branch_id,
        jsonb_build_object('allowed', coalesce(p_allowed, false), 'tables', v_count), p_branch_id);
    RETURN v_count;
END $$;

-- Online payment (scan to pay) on or off for every table in a branch at once.
CREATE OR REPLACE FUNCTION app.tables_set_online_pay(p_branch_id uuid, p_allowed boolean)
RETURNS int
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_count int;
BEGIN
    PERFORM core.assert_permission('table.manage');
    PERFORM core.assert_branch(p_branch_id);
    UPDATE core.tables SET online_pay_allowed = coalesce(p_allowed, false)
     WHERE branch_id = p_branch_id AND archived_at IS NULL AND online_pay_allowed IS DISTINCT FROM coalesce(p_allowed, false);
    GET DIAGNOSTICS v_count = ROW_COUNT;
    PERFORM core.audit('tables.online_pay_set', 'branch', p_branch_id,
        jsonb_build_object('allowed', coalesce(p_allowed, false), 'tables', v_count), p_branch_id);
    RETURN v_count;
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
