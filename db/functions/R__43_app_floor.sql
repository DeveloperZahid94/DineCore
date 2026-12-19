-- =============================================================================
-- app.* table management: floor layout, transfers, merges, moving orders
-- between tables (with history), reservations and turnover analytics.
-- Repeatable. Runs as dinecore_exec.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL ROLE dinecore_exec;

-- -----------------------------------------------------------------------------
-- Helpers
-- -----------------------------------------------------------------------------
-- The open session serving a table: its own, or the one it is merged into.
CREATE OR REPLACE FUNCTION app._table_session(p_table_id uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT coalesce(
        (SELECT s.id FROM core.table_sessions s WHERE s.table_id = p_table_id AND s.status <> 'closed'),
        (SELECT l.session_id FROM core.session_tables l WHERE l.table_id = p_table_id AND l.released_at IS NULL))
$$;
REVOKE EXECUTE ON FUNCTION app._table_session(uuid) FROM dinecore_app;

-- Lock two tables in a fixed order (no deadlocks between opposite moves).
CREATE OR REPLACE FUNCTION app._lock_tables(p_a uuid, p_b uuid) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT 1 FROM core.tables WHERE id IN (p_a, p_b) ORDER BY id FOR UPDATE
$$;
REVOKE EXECUTE ON FUNCTION app._lock_tables(uuid, uuid) FROM dinecore_app;

-- A table of this branch that can take guests.
CREATE OR REPLACE FUNCTION app._move_target(p_table_id uuid, p_branch_id uuid) RETURNS core.tables
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_t core.tables%ROWTYPE;
BEGIN
    SELECT * INTO v_t FROM core.tables WHERE id = p_table_id AND archived_at IS NULL;
    IF NOT FOUND OR v_t.branch_id <> p_branch_id THEN
        RAISE EXCEPTION 'Table not found' USING ERRCODE = 'DC404';
    END IF;
    IF NOT v_t.is_active THEN
        RAISE EXCEPTION 'Table % is not accepting guests', v_t.label USING ERRCODE = 'DC422', HINT = 'table_inactive';
    END IF;
    RETURN v_t;
END $$;
REVOKE EXECUTE ON FUNCTION app._move_target(uuid, uuid) FROM dinecore_app;

CREATE OR REPLACE FUNCTION app._clean_reason(p_reason text) RETURNS text
LANGUAGE plpgsql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF length(p_reason) > 200 THEN
        RAISE EXCEPTION 'Keep the reason under 200 characters' USING ERRCODE = 'DC400', HINT = 'reason_too_long';
    END IF;
    RETURN nullif(trim(p_reason), '');
END $$;
REVOKE EXECUTE ON FUNCTION app._clean_reason(text) FROM dinecore_app;

CREATE OR REPLACE FUNCTION app._record_move(
    p_kind text, p_branch_id uuid, p_from_table uuid, p_to_table uuid,
    p_from_session uuid, p_to_session uuid, p_order_id uuid, p_reason text
) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    INSERT INTO core.table_moves (tenant_id, branch_id, kind, from_table_id, to_table_id,
                                  from_session_id, to_session_id, order_id, reason, moved_by)
    VALUES (core.ctx_tenant_id(), p_branch_id, p_kind, p_from_table, p_to_table,
            p_from_session, p_to_session, p_order_id, p_reason, core.ctx_user_id())
$$;
REVOKE EXECUTE ON FUNCTION app._record_move(text, uuid, uuid, uuid, uuid, uuid, uuid, text) FROM dinecore_app;

-- Note on each moved order's own timeline (order history shows where it went).
CREATE OR REPLACE FUNCTION app._note_order_move(p_order_id uuid, p_note text) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    INSERT INTO core.order_events (tenant_id, order_id, from_status, to_status, actor_type, actor_id, note)
    SELECT o.tenant_id, o.id, o.status, o.status, 'user', core.ctx_user_id(), left(p_note, 300)
      FROM core.orders o WHERE o.id = p_order_id
$$;
REVOKE EXECUTE ON FUNCTION app._note_order_move(uuid, text) FROM dinecore_app;

-- -----------------------------------------------------------------------------
-- Floor layout: positions (percent of the area canvas) and shapes.
-- p_items: [{ id, version, x, y, shape }]
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.floor_layout_save(p_branch_id uuid, p_items jsonb)
RETURNS int
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_item jsonb; v_n int := 0;
BEGIN
    PERFORM core.assert_permission('table.manage');
    PERFORM core.assert_branch(p_branch_id);
    IF jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) > 500 THEN
        RAISE EXCEPTION 'Invalid layout' USING ERRCODE = 'DC400';
    END IF;
    FOR v_item IN SELECT * FROM jsonb_array_elements(p_items) LOOP
        UPDATE core.tables
           SET pos_x = round(least(greatest((v_item->>'x')::numeric, 0), 100), 2),
               pos_y = round(least(greatest((v_item->>'y')::numeric, 0), 100), 2),
               shape = coalesce(v_item->>'shape', shape)
         WHERE id = (v_item->>'id')::uuid AND branch_id = p_branch_id AND archived_at IS NULL
           AND version = (v_item->>'version')::int;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'A table was changed by someone else. Reload and try again.' USING ERRCODE = 'DC409', HINT = 'version_conflict';
        END IF;
        v_n := v_n + 1;
    END LOOP;
    PERFORM core.audit('floor.layout_saved', 'branch', p_branch_id, jsonb_build_object('tables', v_n), p_branch_id);
    PERFORM core.emit('floor.changed', p_branch_id, NULL, '{}');
    RETURN v_n;
END $$;

-- -----------------------------------------------------------------------------
-- Transfer: the whole party moves to a free table.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.table_transfer(p_session_id uuid, p_to_table_id uuid, p_reason text)
RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_s core.table_sessions%ROWTYPE; v_to core.tables%ROWTYPE; v_from text; v_reason text;
BEGIN
    PERFORM core.assert_permission('table.move');
    v_reason := app._clean_reason(p_reason);
    SELECT * INTO v_s FROM core.table_sessions WHERE id = p_session_id AND status <> 'closed';
    IF NOT FOUND THEN RAISE EXCEPTION 'Session not found' USING ERRCODE = 'DC404'; END IF;
    PERFORM core.assert_branch(v_s.branch_id);
    v_to := app._move_target(p_to_table_id, v_s.branch_id);

    PERFORM app._lock_tables(v_s.table_id, p_to_table_id);
    SELECT * INTO v_s FROM core.table_sessions WHERE id = p_session_id AND status <> 'closed' FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Session not found' USING ERRCODE = 'DC404'; END IF;
    IF v_s.table_id = p_to_table_id THEN
        RAISE EXCEPTION 'The guests are already at this table' USING ERRCODE = 'DC422', HINT = 'same_table';
    END IF;
    IF app._table_session(p_to_table_id) IS NOT NULL THEN
        RAISE EXCEPTION 'Table % is in use', v_to.label USING ERRCODE = 'DC409', HINT = 'table_in_use';
    END IF;
    SELECT label INTO v_from FROM core.tables WHERE id = v_s.table_id;

    -- The party leaves any tables that were pushed together with theirs.
    UPDATE core.session_tables SET released_at = now() WHERE session_id = p_session_id AND released_at IS NULL;
    UPDATE core.table_sessions SET table_id = p_to_table_id WHERE id = p_session_id;
    UPDATE core.orders SET table_id = p_to_table_id WHERE session_id = p_session_id;
    UPDATE core.service_requests SET table_id = p_to_table_id WHERE session_id = p_session_id AND status <> 'resolved';

    PERFORM app._record_move('transfer', v_s.branch_id, v_s.table_id, p_to_table_id, p_session_id, p_session_id, NULL, v_reason);
    PERFORM core.audit('table.transferred', 'table_session', p_session_id,
                       jsonb_build_object('from', v_from, 'to', v_to.label, 'reason', v_reason), v_s.branch_id);
    PERFORM core.emit('table.session.moved', v_s.branch_id, p_session_id,
                      jsonb_build_object('sessionId', p_session_id, 'fromLabel', v_from, 'tableLabel', v_to.label));
    RETURN p_session_id;
END $$;

-- -----------------------------------------------------------------------------
-- Merge: another table joins this session (one bill). If it had its own
-- guests, their orders, phones and requests move here.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.table_merge(p_session_id uuid, p_table_id uuid, p_reason text)
RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    v_s core.table_sessions%ROWTYPE; v_t core.tables%ROWTYPE; v_main text;
    v_other uuid; v_o uuid; v_reason text;
BEGIN
    PERFORM core.assert_permission('table.move');
    v_reason := app._clean_reason(p_reason);
    SELECT * INTO v_s FROM core.table_sessions WHERE id = p_session_id AND status <> 'closed';
    IF NOT FOUND THEN RAISE EXCEPTION 'Session not found' USING ERRCODE = 'DC404'; END IF;
    PERFORM core.assert_branch(v_s.branch_id);
    v_t := app._move_target(p_table_id, v_s.branch_id);

    PERFORM app._lock_tables(v_s.table_id, p_table_id);
    SELECT * INTO v_s FROM core.table_sessions WHERE id = p_session_id AND status <> 'closed' FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Session not found' USING ERRCODE = 'DC404'; END IF;
    IF v_s.table_id = p_table_id OR app._table_session(p_table_id) = p_session_id THEN
        RAISE EXCEPTION 'Table % is already part of this table', v_t.label USING ERRCODE = 'DC422', HINT = 'already_merged';
    END IF;
    IF EXISTS (SELECT 1 FROM core.session_tables WHERE table_id = p_table_id AND released_at IS NULL) THEN
        RAISE EXCEPTION 'Table % is already merged with another table', v_t.label USING ERRCODE = 'DC409', HINT = 'table_linked';
    END IF;
    SELECT label INTO v_main FROM core.tables WHERE id = v_s.table_id;

    SELECT id INTO v_other FROM core.table_sessions WHERE table_id = p_table_id AND status <> 'closed' FOR UPDATE;
    IF v_other IS NOT NULL THEN
        -- Both bills change: an unpaid bill is voided (the cashier regenerates it).
        PERFORM app._invalidate_bill(v_other, 'Table merged');
        PERFORM app._invalidate_bill(p_session_id, 'Table merged');
        FOR v_o IN SELECT id FROM core.orders WHERE session_id = v_other LOOP
            PERFORM app._note_order_move(v_o, format('Table %s merged into table %s', v_t.label, v_main)
                                              || coalesce(' — ' || v_reason, ''));
        END LOOP;
        UPDATE core.orders SET session_id = p_session_id WHERE session_id = v_other;
        UPDATE core.session_guests SET session_id = p_session_id WHERE session_id = v_other;
        -- One open request per kind: close duplicates, carry the rest over.
        UPDATE core.service_requests r SET status = 'resolved', resolved_at = now(), resolved_by = core.ctx_user_id()
         WHERE r.session_id = v_other AND r.status <> 'resolved'
           AND EXISTS (SELECT 1 FROM core.service_requests x WHERE x.session_id = p_session_id AND x.kind = r.kind AND x.status <> 'resolved');
        UPDATE core.service_requests SET session_id = p_session_id WHERE session_id = v_other AND status <> 'resolved';
        UPDATE core.session_tables SET session_id = p_session_id WHERE session_id = v_other AND released_at IS NULL;
        UPDATE core.table_sessions SET status = 'closed', closed_at = now(), closed_by = core.ctx_user_id(), merged_into = p_session_id
         WHERE id = v_other;
        PERFORM core.emit('table.session.merged', v_s.branch_id, v_other,
                          jsonb_build_object('sessionId', v_other, 'intoSessionId', p_session_id, 'tableLabel', v_main));
    END IF;

    INSERT INTO core.session_tables (tenant_id, branch_id, session_id, table_id, linked_by)
    VALUES (core.ctx_tenant_id(), v_s.branch_id, p_session_id, p_table_id, core.ctx_user_id());

    PERFORM app._record_move('merge', v_s.branch_id, p_table_id, v_s.table_id, v_other, p_session_id, NULL, v_reason);
    PERFORM core.audit('table.merged', 'table_session', p_session_id,
                       jsonb_build_object('table', v_t.label, 'into', v_main, 'hadGuests', v_other IS NOT NULL, 'reason', v_reason),
                       v_s.branch_id);
    PERFORM core.emit('table.session.moved', v_s.branch_id, p_session_id,
                      jsonb_build_object('sessionId', p_session_id, 'tableLabel', v_main, 'merged', v_t.label));
    RETURN p_session_id;
END $$;

-- Split a merged table off again. Its orders stay on the main bill.
CREATE OR REPLACE FUNCTION app.table_unmerge(p_table_id uuid, p_reason text)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_l core.session_tables%ROWTYPE; v_s core.table_sessions%ROWTYPE; v_reason text;
BEGIN
    PERFORM core.assert_permission('table.move');
    v_reason := app._clean_reason(p_reason);
    SELECT * INTO v_l FROM core.session_tables WHERE table_id = p_table_id AND released_at IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'This table is not merged' USING ERRCODE = 'DC404'; END IF;
    PERFORM core.assert_branch(v_l.branch_id);
    SELECT * INTO v_s FROM core.table_sessions WHERE id = v_l.session_id;
    PERFORM app._lock_tables(v_s.table_id, p_table_id);
    UPDATE core.session_tables SET released_at = now() WHERE id = v_l.id AND released_at IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'This table is not merged' USING ERRCODE = 'DC404'; END IF;
    PERFORM app._record_move('split', v_l.branch_id, v_s.table_id, p_table_id, v_s.id, NULL, NULL, v_reason);
    PERFORM core.audit('table.unmerged', 'table_session', v_s.id,
                       jsonb_build_object('table', (SELECT label FROM core.tables WHERE id = p_table_id), 'reason', v_reason),
                       v_l.branch_id);
    PERFORM core.emit('floor.changed', v_l.branch_id, NULL, '{}');
END $$;

-- -----------------------------------------------------------------------------
-- Move one order to another table (opens a session there if needed).
-- Within a merged group it only changes where the food goes.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.order_move(p_order_id uuid, p_to_table_id uuid, p_reason text)
RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    v_o core.orders%ROWTYPE; v_s core.table_sessions%ROWTYPE; v_to core.tables%ROWTYPE;
    v_target uuid; v_from text; v_reason text;
BEGIN
    PERFORM core.assert_permission('table.move');
    v_reason := app._clean_reason(p_reason);
    SELECT * INTO v_o FROM core.orders WHERE id = p_order_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Order not found' USING ERRCODE = 'DC404'; END IF;
    PERFORM core.assert_branch(v_o.branch_id);
    v_to := app._move_target(p_to_table_id, v_o.branch_id);

    PERFORM app._lock_tables(v_o.table_id, p_to_table_id);
    SELECT * INTO v_o FROM core.orders WHERE id = p_order_id FOR UPDATE;
    SELECT * INTO v_s FROM core.table_sessions WHERE id = v_o.session_id;
    IF v_s.status = 'closed' THEN
        RAISE EXCEPTION 'This table has already been closed' USING ERRCODE = 'DC422', HINT = 'session_closed';
    END IF;
    IF v_o.status = 'cancelled' THEN
        RAISE EXCEPTION 'Cancelled orders cannot be moved' USING ERRCODE = 'DC422', HINT = 'order_cancelled';
    END IF;
    IF v_o.table_id = p_to_table_id THEN
        RAISE EXCEPTION 'The order is already on table %', v_to.label USING ERRCODE = 'DC422', HINT = 'same_table';
    END IF;
    SELECT label INTO v_from FROM core.tables WHERE id = v_o.table_id;

    v_target := app._table_session(p_to_table_id);
    IF v_target IS NULL THEN
        v_target := app.session_open(p_to_table_id);
    END IF;
    IF v_target <> v_o.session_id THEN
        PERFORM app._invalidate_bill(v_o.session_id, 'Order moved to another table');
        PERFORM app._invalidate_bill(v_target, 'Order moved from another table');
    END IF;

    PERFORM app._note_order_move(p_order_id, format('Moved from table %s to table %s', v_from, v_to.label)
                                             || coalesce(' — ' || v_reason, ''));
    UPDATE core.orders SET session_id = v_target, table_id = p_to_table_id WHERE id = p_order_id;

    PERFORM app._record_move('order_move', v_o.branch_id, v_o.table_id, p_to_table_id, v_o.session_id, v_target, p_order_id, v_reason);
    PERFORM core.audit('order.moved', 'order', p_order_id,
                       jsonb_build_object('orderNumber', v_o.order_number, 'from', v_from, 'to', v_to.label, 'reason', v_reason),
                       v_o.branch_id);
    PERFORM core.emit('order.moved', v_o.branch_id, v_o.session_id,
                      jsonb_build_object('orderId', p_order_id, 'orderNumber', v_o.order_number, 'fromLabel', v_from, 'tableLabel', v_to.label));
    IF v_target <> v_o.session_id THEN
        PERFORM core.emit('order.moved', NULL, v_target,
                          jsonb_build_object('orderId', p_order_id, 'orderNumber', v_o.order_number, 'tableLabel', v_to.label));
    END IF;
    RETURN v_target;
END $$;

-- Move history for a branch-local day (newest first).
CREATE OR REPLACE FUNCTION app.table_moves_list(p_branch_id uuid, p_day date)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_tz text; v_day date; v_own boolean := app._own_tables_only(); v_me uuid := core.ctx_user_id();
BEGIN
    PERFORM core.assert_permission('table.read');
    PERFORM core.assert_branch(p_branch_id);
    SELECT timezone INTO v_tz FROM core.branches WHERE id = p_branch_id;
    v_day := coalesce(p_day, (now() AT TIME ZONE v_tz)::date);
    RETURN coalesce((
        SELECT jsonb_agg(jsonb_build_object(
            'id', m.id, 'kind', m.kind, 'at', m.at, 'reason', m.reason,
            'fromTable', ft.label, 'toTable', tt.label,
            'orderId', m.order_id, 'orderNumber', o.order_number,
            'movedBy', u.full_name) ORDER BY m.at DESC)
        FROM core.table_moves m
        JOIN core.tables ft ON ft.id = m.from_table_id
        JOIN core.tables tt ON tt.id = m.to_table_id
        LEFT JOIN core.orders o ON o.id = m.order_id
        LEFT JOIN core.users u ON u.id = m.moved_by
        WHERE m.branch_id = p_branch_id
          AND (NOT v_own OR m.to_session_id IS NULL OR m.from_session_id IS NULL OR EXISTS (SELECT 1 FROM core.table_sessions s
                                     WHERE s.id IN (m.to_session_id, m.from_session_id)
                                       AND (s.waiter_id IS NULL OR s.waiter_id = v_me)))
          AND m.at >= v_day::timestamp AT TIME ZONE v_tz
          AND m.at <  (v_day + 1)::timestamp AT TIME ZONE v_tz), '[]');
END $$;

-- -----------------------------------------------------------------------------
-- Reservations
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app._reservation_doc(p_id uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT jsonb_build_object(
        'id', r.id, 'guestName', r.guest_name, 'guestPhone', r.guest_phone, 'partySize', r.party_size,
        'startsAt', r.starts_at, 'durationMinutes', r.duration_minutes, 'status', r.status, 'note', r.note,
        'tableId', r.table_id, 'tableLabel', t.label, 'tableSeats', t.seats, 'sessionId', r.session_id, 'version', r.version,
        'whatsapp', r.whatsapp_phone IS NOT NULL)
    FROM core.reservations r LEFT JOIN core.tables t ON t.id = r.table_id
    WHERE r.id = p_id
$$;
REVOKE EXECUTE ON FUNCTION app._reservation_doc(uuid) FROM dinecore_app;

-- A booked table cannot be double-booked for overlapping times.
CREATE OR REPLACE FUNCTION app._assert_table_free_for(p_table_id uuid, p_from timestamptz, p_minutes int, p_except uuid)
RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_other core.reservations%ROWTYPE;
BEGIN
    SELECT * INTO v_other FROM core.reservations r
     WHERE r.table_id = p_table_id AND r.status = 'booked' AND r.id IS DISTINCT FROM p_except
       AND tstzrange(r.starts_at, r.starts_at + make_interval(mins => r.duration_minutes))
           && tstzrange(p_from, p_from + make_interval(mins => p_minutes))
     LIMIT 1;
    IF FOUND THEN
        RAISE EXCEPTION 'This table is already booked at that time' USING ERRCODE = 'DC409', HINT = 'table_booked';
    END IF;
END $$;
REVOKE EXECUTE ON FUNCTION app._assert_table_free_for(uuid, timestamptz, int, uuid) FROM dinecore_app;

CREATE OR REPLACE FUNCTION app.reservations_list(p_branch_id uuid, p_day date)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_tz text; v_day date;
BEGIN
    PERFORM core.assert_permission('reservation.manage');
    PERFORM core.assert_branch(p_branch_id);
    SELECT timezone INTO v_tz FROM core.branches WHERE id = p_branch_id;
    v_day := coalesce(p_day, (now() AT TIME ZONE v_tz)::date);
    RETURN jsonb_build_object(
        'day', v_day,
        'whatsappEnabled', app._wa_reservations_on(),
        'whatsappCountryCode', coalesce((SELECT s.default_country_code FROM core.tenant_whatsapp_settings s
                                         WHERE s.tenant_id = core.ctx_tenant_id()), '92'),
        'items', coalesce((
            SELECT jsonb_agg(app._reservation_doc(r.id) ORDER BY r.starts_at, r.created_at)
            FROM core.reservations r
            WHERE r.branch_id = p_branch_id
              AND r.starts_at >= v_day::timestamp AT TIME ZONE v_tz
              AND r.starts_at <  (v_day + 1)::timestamp AT TIME ZONE v_tz), '[]'));
END $$;

-- Create (p_id NULL) or edit a booked reservation.
-- p_doc: { guestName, guestPhone?, partySize, startsAt, durationMinutes?, tableId?, note?,
--          whatsappConsent?, whatsappPhone? (E.164, from the API), whatsappWording? }
CREATE OR REPLACE FUNCTION app.reservation_save(p_id uuid, p_version int, p_branch_id uuid, p_doc jsonb)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    v_r core.reservations%ROWTYPE; v_branch uuid; v_table uuid; v_t core.tables%ROWTYPE;
    v_start timestamptz; v_minutes int; v_party int; v_id uuid; v_wa text;
BEGIN
    PERFORM core.assert_permission('reservation.manage');
    IF p_id IS NULL THEN
        v_branch := p_branch_id;
    ELSE
        SELECT * INTO v_r FROM core.reservations WHERE id = p_id;
        v_branch := v_r.branch_id;
    END IF;
    PERFORM core.assert_branch(v_branch);
    IF p_id IS NOT NULL AND v_r.status <> 'booked' THEN
        RAISE EXCEPTION 'Only upcoming reservations can be changed' USING ERRCODE = 'DC422', HINT = 'reservation_closed';
    END IF;

    v_start   := (p_doc->>'startsAt')::timestamptz;
    v_minutes := coalesce((p_doc->>'durationMinutes')::int, 90);
    v_party   := (p_doc->>'partySize')::int;
    v_table   := nullif(p_doc->>'tableId', '')::uuid;
    IF v_start IS NULL OR v_start < now() - interval '1 hour' OR v_start > now() + interval '1 year' THEN
        RAISE EXCEPTION 'Choose a time from now up to a year ahead' USING ERRCODE = 'DC400', HINT = 'reservation_time';
    END IF;

    -- WhatsApp confirmations only when the guest agreed and the restaurant has them on.
    v_wa := CASE WHEN coalesce((p_doc->>'whatsappConsent')::boolean, false) AND app._wa_reservations_on()
                 THEN nullif(p_doc->>'whatsappPhone', '') END;

    IF v_table IS NOT NULL THEN
        SELECT * INTO v_t FROM core.tables WHERE id = v_table AND archived_at IS NULL FOR UPDATE;
        IF NOT FOUND OR v_t.branch_id <> v_branch THEN RAISE EXCEPTION 'Table not found' USING ERRCODE = 'DC404'; END IF;
        PERFORM app._assert_table_free_for(v_table, v_start, v_minutes, p_id);
    END IF;

    BEGIN
        IF p_id IS NULL THEN
            INSERT INTO core.reservations (tenant_id, branch_id, table_id, guest_name, guest_phone, party_size,
                                           starts_at, duration_minutes, note, created_by, whatsapp_phone)
            VALUES (core.ctx_tenant_id(), v_branch, v_table, trim(p_doc->>'guestName'), nullif(trim(p_doc->>'guestPhone'), ''),
                    v_party, v_start, v_minutes, nullif(trim(p_doc->>'note'), ''), core.ctx_user_id(), v_wa)
            RETURNING id INTO v_id;
        ELSE
            UPDATE core.reservations
               SET table_id = v_table, guest_name = trim(p_doc->>'guestName'), guest_phone = nullif(trim(p_doc->>'guestPhone'), ''),
                   party_size = v_party, starts_at = v_start, duration_minutes = v_minutes, note = nullif(trim(p_doc->>'note'), ''),
                   whatsapp_phone = v_wa
             WHERE id = p_id AND version = p_version
            RETURNING id INTO v_id;
            IF v_id IS NULL THEN
                RAISE EXCEPTION 'This reservation was changed by someone else. Reload and try again.' USING ERRCODE = 'DC409', HINT = 'version_conflict';
            END IF;
        END IF;
    EXCEPTION WHEN check_violation OR not_null_violation THEN
        RAISE EXCEPTION 'Check the name, party size and duration' USING ERRCODE = 'DC400', HINT = 'invalid_reservation';
    END;

    IF v_wa IS NOT NULL AND (p_id IS NULL OR v_r.whatsapp_phone IS DISTINCT FROM v_wa) THEN
        PERFORM core._wa_consent(core.ctx_tenant_id(), v_wa, true, 'staff',
                                 coalesce(p_doc->>'whatsappWording', 'Guest agreed to booking messages on WhatsApp'), NULL, v_id, core.ctx_user_id());
    END IF;

    -- No guest name or phone in the audit trail: who/when/how many is enough.
    PERFORM core.audit(CASE WHEN p_id IS NULL THEN 'reservation.created' ELSE 'reservation.updated' END, 'reservation', v_id,
                       jsonb_build_object('startsAt', v_start, 'partySize', v_party, 'table', v_t.label, 'whatsapp', v_wa IS NOT NULL), v_branch);
    PERFORM core.emit('reservation.changed', v_branch, NULL,
                      jsonb_build_object('reservationId', v_id, 'action', CASE WHEN p_id IS NULL THEN 'created' ELSE 'updated' END));
    RETURN app._reservation_doc(v_id);
END $$;

-- Cancel or mark a no-show (or put a mistaken cancellation back).
CREATE OR REPLACE FUNCTION app.reservation_set_status(p_id uuid, p_version int, p_status text)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_r core.reservations%ROWTYPE;
BEGIN
    PERFORM core.assert_permission('reservation.manage');
    SELECT * INTO v_r FROM core.reservations WHERE id = p_id;
    PERFORM core.assert_branch(v_r.branch_id);
    IF p_status NOT IN ('booked', 'cancelled', 'no_show') THEN
        RAISE EXCEPTION 'Invalid status' USING ERRCODE = 'DC400';
    END IF;
    IF v_r.status = 'seated' THEN
        RAISE EXCEPTION 'These guests are already seated' USING ERRCODE = 'DC422', HINT = 'reservation_closed';
    END IF;
    IF p_status = 'booked' AND v_r.table_id IS NOT NULL THEN
        PERFORM app._assert_table_free_for(v_r.table_id, v_r.starts_at, v_r.duration_minutes, p_id);
    END IF;
    UPDATE core.reservations SET status = p_status WHERE id = p_id AND version = p_version;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'This reservation was changed by someone else. Reload and try again.' USING ERRCODE = 'DC409', HINT = 'version_conflict';
    END IF;
    PERFORM core.audit('reservation.' || p_status, 'reservation', p_id, '{}', v_r.branch_id);
    PERFORM core.emit('reservation.changed', v_r.branch_id, NULL,
                      jsonb_build_object('reservationId', p_id, 'action', CASE p_status WHEN 'booked' THEN 'created' ELSE p_status END));
    RETURN app._reservation_doc(p_id);
END $$;

-- The guests arrived: open their table (the booked one unless another is given).
CREATE OR REPLACE FUNCTION app.reservation_seat(p_id uuid, p_table_id uuid)
RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_r core.reservations%ROWTYPE; v_t core.tables%ROWTYPE; v_table uuid; v_session uuid;
BEGIN
    PERFORM core.assert_permission('reservation.manage');
    SELECT * INTO v_r FROM core.reservations WHERE id = p_id FOR UPDATE;
    PERFORM core.assert_branch(v_r.branch_id);
    IF v_r.status <> 'booked' THEN
        RAISE EXCEPTION 'This reservation is not waiting to be seated' USING ERRCODE = 'DC422', HINT = 'reservation_closed';
    END IF;
    v_table := coalesce(p_table_id, v_r.table_id);
    IF v_table IS NULL THEN
        RAISE EXCEPTION 'Choose a table for these guests' USING ERRCODE = 'DC422', HINT = 'table_required';
    END IF;
    v_t := app._move_target(v_table, v_r.branch_id);
    PERFORM 1 FROM core.tables WHERE id = v_table FOR UPDATE;
    IF app._table_session(v_table) IS NOT NULL THEN
        RAISE EXCEPTION 'Table % is in use', v_t.label USING ERRCODE = 'DC409', HINT = 'table_in_use';
    END IF;
    v_session := app.session_open(v_table);
    UPDATE core.table_sessions SET reservation_id = p_id WHERE id = v_session;
    UPDATE core.reservations SET status = 'seated', table_id = v_table, session_id = v_session WHERE id = p_id;
    PERFORM core.audit('reservation.seated', 'reservation', p_id, jsonb_build_object('table', v_t.label), v_r.branch_id);
    PERFORM core.emit('reservation.changed', v_r.branch_id, NULL, jsonb_build_object('reservationId', p_id, 'action', 'seated'));
    RETURN v_session;
END $$;

-- -----------------------------------------------------------------------------
-- Turnover analytics. A "turn" is a closed session with at least one order
-- (merged-away sessions are not counted twice). Dates are branch-local.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.report_tables(p_branch_id uuid, p_from date, p_to date)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_branches uuid[]; v_days int;
BEGIN
    v_branches := app._report_branches(p_branch_id);
    PERFORM app._check_range(p_from, p_to);
    v_days := p_to - p_from + 1;
    RETURN (
        WITH turns AS (
            SELECT s.id, s.table_id, s.branch_id,
                   extract(epoch FROM s.closed_at - s.opened_at) / 60 AS minutes,
                   s.opened_at AT TIME ZONE br.timezone AS local_open,
                   coalesce((SELECT b.total FROM core.bills b WHERE b.session_id = s.id AND b.status = 'paid'), 0) AS revenue
            FROM core.table_sessions s JOIN core.branches br ON br.id = s.branch_id
            WHERE s.branch_id = ANY (v_branches) AND s.status = 'closed' AND s.merged_into IS NULL
              AND s.opened_at >= p_from::timestamp AT TIME ZONE br.timezone AND s.opened_at < (p_to + 1)::timestamp AT TIME ZONE br.timezone
              AND EXISTS (SELECT 1 FROM core.orders o WHERE o.session_id = s.id AND o.status <> 'cancelled')
        ),
        tbl AS (
            SELECT t.id, t.label, t.seats, a.name AS area, br.name AS branch
            FROM core.tables t JOIN core.dining_areas a ON a.id = t.area_id JOIN core.branches br ON br.id = t.branch_id
            WHERE t.branch_id = ANY (v_branches) AND t.archived_at IS NULL
        )
        SELECT jsonb_build_object(
            'days', v_days,
            'tables', (SELECT count(*) FROM tbl),
            'turns', (SELECT count(*) FROM turns),
            'avgDiningMinutes', (SELECT round(avg(minutes)::numeric, 0) FROM turns),
            'medianDiningMinutes', (SELECT round(percentile_cont(0.5) WITHIN GROUP (ORDER BY minutes)::numeric, 0) FROM turns),
            'turnsPerTablePerDay', (SELECT round(count(*)::numeric / nullif((SELECT count(*) FROM tbl) * v_days, 0), 2) FROM turns),
            'revenuePerTurn', (SELECT round(avg(revenue), 2)::text FROM turns),
            'moves', (SELECT jsonb_object_agg(kind, n) FROM (
                         SELECT m.kind, count(*) AS n FROM core.table_moves m JOIN core.branches br ON br.id = m.branch_id
                          WHERE m.branch_id = ANY (v_branches) AND m.at >= p_from::timestamp AT TIME ZONE br.timezone AND m.at < (p_to + 1)::timestamp AT TIME ZONE br.timezone
                          GROUP BY m.kind) x),
            'byTable', coalesce((
                SELECT jsonb_agg(jsonb_build_object(
                    'tableId', tbl.id, 'label', tbl.label, 'area', tbl.area, 'branch', tbl.branch, 'seats', tbl.seats,
                    'turns', x.turns, 'turnsPerDay', round(x.turns::numeric / v_days, 2),
                    'avgMinutes', x.avg_minutes, 'occupiedHours', x.hours, 'revenue', x.revenue::text)
                    ORDER BY x.turns DESC, tbl.label)
                FROM tbl
                CROSS JOIN LATERAL (
                    SELECT count(u.id) AS turns, round(avg(u.minutes)::numeric, 0) AS avg_minutes,
                           round(coalesce(sum(u.minutes), 0)::numeric / 60, 1) AS hours, coalesce(sum(u.revenue), 0) AS revenue
                    FROM turns u WHERE u.table_id = tbl.id) x), '[]'),
            'byHour', coalesce((
                SELECT jsonb_agg(jsonb_build_object('hour', h, 'turns', n, 'avgMinutes', m) ORDER BY h)
                FROM (SELECT extract(hour FROM local_open)::int AS h, count(*) AS n, round(avg(minutes)::numeric, 0) AS m
                      FROM turns GROUP BY 1) x), '[]'),
            'byDay', coalesce((
                SELECT jsonb_agg(jsonb_build_object('day', d, 'turns', n, 'avgMinutes', m) ORDER BY d)
                FROM (SELECT local_open::date AS d, count(*) AS n, round(avg(minutes)::numeric, 0) AS m
                      FROM turns GROUP BY 1) x), '[]'))
    );
END $$;

COMMIT;
