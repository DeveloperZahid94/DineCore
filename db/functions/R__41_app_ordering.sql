-- =============================================================================
-- app.* ordering: guest menu/session/orders/requests, staff order management,
-- kitchen tickets, serving, service requests.
--
-- Order status is DERIVED from its kitchen tickets (one per station):
--   held tickets            -> awaiting_confirmation
--   all served              -> served
--   all ready/served        -> ready
--   any preparing/ready     -> preparing
--   any accepted            -> accepted
--   otherwise               -> pending
-- Repeatable. Runs as dinecore_exec.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL ROLE dinecore_exec;

-- V010 added "serve together": these gained a parameter.
DROP FUNCTION IF EXISTS app._place_order(uuid, uuid, uuid, uuid, jsonb, text);
DROP FUNCTION IF EXISTS app.guest_place_order(uuid, jsonb, text);
DROP FUNCTION IF EXISTS app.staff_place_order(uuid, uuid, jsonb, text);

-- -----------------------------------------------------------------------------
-- Guest context
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app._require_guest(p_must_be_open boolean) RETURNS core.table_sessions
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_s core.table_sessions%ROWTYPE;
BEGIN
    PERFORM core.require_tenant();
    SELECT s.* INTO v_s FROM core.table_sessions s
     JOIN core.session_guests g ON g.session_id = s.id AND g.id = core.ctx_guest_id()
     WHERE s.id = core.ctx_session_id();
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Your table session has ended. Please scan the QR code again.' USING ERRCODE = 'DC401', HINT = 'session_invalid';
    END IF;
    IF p_must_be_open AND v_s.status = 'closed' THEN
        RAISE EXCEPTION 'This table session is closed. Please scan the QR code again.' USING ERRCODE = 'DC422', HINT = 'session_closed';
    END IF;
    RETURN v_s;
END $$;
REVOKE EXECUTE ON FUNCTION app._require_guest(boolean) FROM dinecore_app;

-- -----------------------------------------------------------------------------
-- Public menu for the guest's branch (PublicMenu contract shape)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.guest_menu()
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_s      core.table_sessions;
    v_t      core.tenants%ROWTYPE;
    v_b      core.branches%ROWTYPE;
    v_pop    jsonb;
    v_addons jsonb;
BEGIN
    v_s := app._require_guest(false);
    SELECT * INTO v_t FROM core.tenants  WHERE id = v_s.tenant_id;
    SELECT * INTO v_b FROM core.branches WHERE id = v_s.branch_id;

    -- "Popular": this branch's top sellers over 30 days (at least 3 ordered), rank 1 = best seller.
    SELECT coalesce(jsonb_object_agg(x.menu_item_id, x.rk), '{}') INTO v_pop
      FROM (SELECT oi.menu_item_id, row_number() OVER (ORDER BY sum(oi.quantity) DESC) AS rk
              FROM core.order_items oi JOIN core.orders o ON o.id = oi.order_id
             WHERE o.branch_id = v_s.branch_id AND o.placed_at > now() - interval '30 days'
               AND o.status <> 'cancelled' AND oi.status <> 'cancelled'
             GROUP BY oi.menu_item_id HAVING sum(oi.quantity) >= 3
             ORDER BY sum(oi.quantity) DESC LIMIT 6) x;

    -- Favourite add-ons per dish (chosen on at least 2 orders in 90 days), most popular first.
    SELECT coalesce(jsonb_object_agg(y.menu_item_id, y.ids), '{}') INTO v_addons
      FROM (SELECT z.menu_item_id, jsonb_agg(z.option_id ORDER BY z.n DESC) AS ids
              FROM (SELECT oi.menu_item_id, op.option_id, count(*) AS n,
                           row_number() OVER (PARTITION BY oi.menu_item_id ORDER BY count(*) DESC) AS r
                      FROM core.order_items oi
                      JOIN core.orders o ON o.id = oi.order_id
                      JOIN core.order_item_options op ON op.order_item_id = oi.id
                     WHERE o.branch_id = v_s.branch_id AND o.placed_at > now() - interval '90 days'
                       AND o.status <> 'cancelled' AND oi.status <> 'cancelled'
                     GROUP BY oi.menu_item_id, op.option_id HAVING count(*) >= 2) z
             WHERE z.r <= 2 GROUP BY z.menu_item_id) y;

    RETURN jsonb_build_object(
        -- Optional guest features of the restaurant's plan (V025 modules).
        'features', jsonb_build_object('ai', core.tenant_module_on(v_s.tenant_id, 'ai'),
                                       'games', core.tenant_module_on(v_s.tenant_id, 'games'),
                                       'whatsapp', core.tenant_module_on(v_s.tenant_id, 'whatsapp')),
        'restaurant', jsonb_build_object('name', v_t.name, 'tagline', v_t.settings->>'tagline', 'currency', v_t.currency,
                                         'locale', v_t.locale, 'brandColor', v_t.brand_color, 'logoUrl', v_t.logo_url,
                                         'theme', v_t.settings->>'theme'),
        'table', jsonb_build_object('label', (SELECT label FROM core.tables WHERE id = v_s.table_id), 'branchName', v_b.name),
        'categories', coalesce((
            SELECT jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name, 'icon', c.icon) ORDER BY c.sort_order, c.name)
            FROM core.menu_categories c
            WHERE c.archived_at IS NULL AND c.is_active
              AND EXISTS (SELECT 1 FROM core.menu_items i WHERE i.category_id = c.id AND i.archived_at IS NULL)), '[]'),
        'items', coalesce((
            SELECT jsonb_agg(jsonb_build_object(
                'id', i.id, 'categoryId', i.category_id, 'name', i.name, 'description', i.description,
                'imageUrl', i.image_url, 'modelUrl', i.model_url, 'basePrice', i.base_price::text,
                'tags', to_jsonb(i.tags), 'prepMinutes', i.prep_minutes, 'calories', i.calories,
                'allergens', to_jsonb(i.allergens),
                'popularRank', (v_pop->>i.id::text)::int,
                'popularAddOnIds', coalesce(v_addons->i.id::text, '[]'),
                'available', i.is_available AND NOT EXISTS (
                    SELECT 1 FROM core.menu_item_branch_settings s
                    WHERE s.item_id = i.id AND s.branch_id = v_s.branch_id AND NOT s.is_available),
                'variants', coalesce((SELECT jsonb_agg(jsonb_build_object('id', v.id, 'name', v.name, 'price', v.price::text)
                                                       ORDER BY v.sort_order, v.price)
                                      FROM core.menu_item_variants v WHERE v.item_id = i.id AND v.archived_at IS NULL), '[]'),
                'addOnGroups', coalesce((
                    SELECT jsonb_agg(jsonb_build_object(
                        'id', g.id, 'name', g.name, 'minSelect', g.min_select, 'maxSelect', g.max_select,
                        'options', coalesce((SELECT jsonb_agg(jsonb_build_object('id', o.id, 'name', o.name, 'price', o.price::text)
                                                              ORDER BY o.sort_order, o.name)
                                             FROM core.add_on_options o
                                             WHERE o.group_id = g.id AND o.archived_at IS NULL AND o.is_available), '[]'))
                        ORDER BY g.sort_order, g.name)
                    FROM core.add_on_groups g WHERE g.item_id = i.id AND g.archived_at IS NULL), '[]'))
                ORDER BY c.sort_order, i.sort_order, i.name)
            FROM core.menu_items i JOIN core.menu_categories c ON c.id = i.category_id
            WHERE i.archived_at IS NULL AND c.archived_at IS NULL AND c.is_active), '[]'));
END $$;

-- -----------------------------------------------------------------------------
-- Order status derivation (+ realtime events)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app._recompute_order(p_order_id uuid) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_o      core.orders%ROWTYPE;
    v_new    text;
    v_total  int; v_held int; v_served int; v_ready int; v_prep int; v_acc int;
BEGIN
    SELECT * INTO v_o FROM core.orders WHERE id = p_order_id FOR UPDATE;
    PERFORM app._assert_sees_session(v_o.session_id);
    IF v_o.status IN ('cancelled', 'completed') THEN RETURN v_o.status; END IF;

    SELECT count(*) FILTER (WHERE status <> 'cancelled'),
           count(*) FILTER (WHERE status = 'held'),
           count(*) FILTER (WHERE status = 'served'),
           count(*) FILTER (WHERE status IN ('ready', 'served')),
           count(*) FILTER (WHERE status IN ('preparing', 'ready', 'served')),
           count(*) FILTER (WHERE status IN ('accepted', 'preparing', 'ready', 'served'))
      INTO v_total, v_held, v_served, v_ready, v_prep, v_acc
      FROM core.kitchen_tickets WHERE order_id = p_order_id;

    v_new := CASE
        WHEN v_total = 0           THEN 'cancelled'
        WHEN v_held > 0            THEN 'awaiting_confirmation'
        WHEN v_served = v_total    THEN 'served'
        WHEN v_ready = v_total     THEN 'ready'
        WHEN v_prep > 0            THEN 'preparing'
        WHEN v_acc > 0             THEN 'accepted'
        ELSE 'pending' END;

    IF v_new IS DISTINCT FROM v_o.status THEN
        UPDATE core.orders SET status = v_new,
               accepted_at  = CASE WHEN v_new IN ('accepted','preparing','ready','served') THEN coalesce(accepted_at, now()) ELSE accepted_at END,
               ready_at     = CASE WHEN v_new IN ('ready','served') THEN coalesce(ready_at, now()) ELSE ready_at END,
               served_at    = CASE WHEN v_new = 'served' THEN coalesce(served_at, now()) ELSE served_at END,
               cancelled_at = CASE WHEN v_new = 'cancelled' THEN coalesce(cancelled_at, now()) ELSE cancelled_at END,
               cancel_reason = CASE WHEN v_new = 'cancelled' THEN coalesce(cancel_reason, 'All items cancelled') ELSE cancel_reason END
         WHERE id = p_order_id;
        INSERT INTO core.order_events (tenant_id, order_id, from_status, to_status, actor_type, actor_id)
        VALUES (v_o.tenant_id, p_order_id, v_o.status, v_new,
                CASE WHEN core.ctx_user_id() IS NULL THEN 'system' ELSE 'user' END, core.ctx_user_id());
        PERFORM core.emit(CASE v_new WHEN 'ready' THEN 'order.ready' WHEN 'served' THEN 'order.served' ELSE 'order.updated' END,
                          v_o.branch_id, v_o.session_id,
                          jsonb_build_object('orderId', p_order_id, 'orderNumber', v_o.order_number, 'status', v_new,
                                             'tableLabel', (SELECT label FROM core.tables WHERE id = v_o.table_id)));
    END IF;
    RETURN v_new;
END $$;
REVOKE EXECUTE ON FUNCTION app._recompute_order(uuid) FROM dinecore_app;

-- Void an unpaid bill when the session's items change (cashier regenerates it).
CREATE OR REPLACE FUNCTION app._invalidate_bill(p_session_id uuid, p_reason text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_bill core.bills%ROWTYPE;
BEGIN
    SELECT * INTO v_bill FROM core.bills WHERE session_id = p_session_id AND status <> 'void' FOR UPDATE;
    IF NOT FOUND THEN RETURN; END IF;
    IF EXISTS (SELECT 1 FROM core.payments WHERE bill_id = v_bill.id AND status = 'completed') THEN
        RAISE EXCEPTION 'Payment has started on this table''s bill. Settle it before changing the order.'
              USING ERRCODE = 'DC422', HINT = 'bill_in_progress';
    END IF;
    UPDATE core.bills SET status = 'void', voided_at = now(), void_reason = p_reason WHERE id = v_bill.id;
END $$;
REVOKE EXECUTE ON FUNCTION app._invalidate_bill(uuid, text) FROM dinecore_app;

-- -----------------------------------------------------------------------------
-- Place an order (shared by guests and staff). Server-side pricing only.
-- p_items: [{ menuItemId, variantId?, optionIds?: [], quantity, note? }]
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app._place_order(
    p_session_id uuid, p_guest_id uuid, p_user_id uuid, p_idem uuid, p_items jsonb, p_note text,
    p_serve_together boolean
)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    v_s        core.table_sessions%ROWTYPE;
    v_b        core.branches%ROWTYPE;
    v_tn       core.tenants%ROWTYPE;
    v_tbl      core.tables%ROWTYPE;
    v_existing core.orders%ROWTYPE;
    v_line     jsonb;
    v_item     core.menu_items%ROWTYPE;
    v_variant  core.menu_item_variants%ROWTYPE;
    v_opt_ids  uuid[];
    v_unit     numeric(12,2);
    v_qty      int;
    v_station  uuid;
    v_sname    text;
    v_lines    jsonb := '[]';
    v_subtotal numeric(12,2) := 0;
    v_held     boolean;
    v_day      date;
    v_number   int;
    v_order    uuid;
    v_ticket   uuid;
    v_oi       uuid;
    v_grp      record;
    v_l        jsonb;
    v_o        record;
    v_prep     int;
    v_max_prep int := 1;
BEGIN
    -- Idempotency: the same key always yields the same order.
    SELECT * INTO v_existing FROM core.orders WHERE idempotency_key = p_idem;
    IF FOUND THEN
        IF v_existing.session_id <> p_session_id THEN
            RAISE EXCEPTION 'Duplicate request key' USING ERRCODE = 'DC409', HINT = 'idempotency_conflict';
        END IF;
        RETURN jsonb_build_object('orderId', v_existing.id, 'orderNumber', v_existing.order_number,
                                  'status', v_existing.status, 'duplicate', true);
    END IF;

    SELECT * INTO v_s FROM core.table_sessions WHERE id = p_session_id FOR UPDATE;
    -- Again under the lock: a retry that waited for the first attempt now sees its order
    -- (instead of failing on the unique key).
    SELECT * INTO v_existing FROM core.orders WHERE idempotency_key = p_idem;
    IF FOUND AND v_existing.session_id = p_session_id THEN
        RETURN jsonb_build_object('orderId', v_existing.id, 'orderNumber', v_existing.order_number,
                                  'status', v_existing.status, 'duplicate', true);
    ELSIF FOUND THEN
        RAISE EXCEPTION 'Duplicate request key' USING ERRCODE = 'DC409', HINT = 'idempotency_conflict';
    END IF;
    IF v_s.id IS NULL OR v_s.status = 'closed' THEN
        RAISE EXCEPTION 'This table session is closed' USING ERRCODE = 'DC422', HINT = 'session_closed';
    END IF;
    SELECT * INTO v_b   FROM core.branches WHERE id = v_s.branch_id;
    SELECT * INTO v_tn  FROM core.tenants  WHERE id = v_s.tenant_id;
    SELECT * INTO v_tbl FROM core.tables   WHERE id = v_s.table_id;
    IF core.service_stopped(v_tn.id) THEN
        RAISE EXCEPTION 'The service is paused right now' USING ERRCODE = 'DC422', HINT = 'service_stopped';
    END IF;
    IF core.plan_state(v_tn) = 'ended' THEN
        IF p_user_id IS NULL THEN RAISE EXCEPTION 'The restaurant is not accepting orders right now' USING ERRCODE = 'DC422', HINT = 'not_accepting'; END IF;
        RAISE EXCEPTION 'Your DineCore plan has ended, so new orders are paused. Open bills can still be paid.' USING ERRCODE = 'DC422', HINT = 'plan_ended';
    END IF;
    IF v_tn.status <> 'active' OR NOT v_b.is_active OR v_b.archived_at IS NOT NULL THEN
        RAISE EXCEPTION 'The restaurant is not accepting orders right now' USING ERRCODE = 'DC422', HINT = 'not_accepting';
    END IF;

    IF jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 OR jsonb_array_length(p_items) > 30 THEN
        RAISE EXCEPTION 'An order needs between 1 and 30 lines' USING ERRCODE = 'DC400', HINT = 'items';
    END IF;

    PERFORM app._invalidate_bill(p_session_id, 'New order added');

    -- Validate & price every line from the LIVE menu.
    FOR v_line IN SELECT * FROM jsonb_array_elements(p_items) LOOP
        v_qty := (v_line->>'quantity')::int;
        IF v_qty IS NULL OR v_qty < 1 OR v_qty > 50 THEN
            RAISE EXCEPTION 'Quantity must be between 1 and 50' USING ERRCODE = 'DC400', HINT = 'quantity';
        END IF;

        SELECT i.* INTO v_item FROM core.menu_items i JOIN core.menu_categories c ON c.id = i.category_id
         WHERE i.id = (v_line->>'menuItemId')::uuid AND i.archived_at IS NULL
           AND c.archived_at IS NULL AND c.is_active;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'A dish in your order is no longer on the menu' USING ERRCODE = 'DC422', HINT = 'item_unavailable';
        END IF;
        IF NOT v_item.is_available OR EXISTS (SELECT 1 FROM core.menu_item_branch_settings s
                                              WHERE s.item_id = v_item.id AND s.branch_id = v_s.branch_id AND NOT s.is_available) THEN
            RAISE EXCEPTION '% is sold out', v_item.name USING ERRCODE = 'DC422', HINT = 'item_unavailable';
        END IF;

        -- Variant
        v_variant := NULL;
        IF EXISTS (SELECT 1 FROM core.menu_item_variants WHERE item_id = v_item.id AND archived_at IS NULL) THEN
            SELECT * INTO v_variant FROM core.menu_item_variants
             WHERE id = (v_line->>'variantId')::uuid AND item_id = v_item.id AND archived_at IS NULL;
            IF NOT FOUND THEN
                RAISE EXCEPTION 'Choose a size for %', v_item.name USING ERRCODE = 'DC400', HINT = 'variant';
            END IF;
            v_unit := v_variant.price;
        ELSE
            IF v_line->>'variantId' IS NOT NULL THEN
                RAISE EXCEPTION 'Invalid size for %', v_item.name USING ERRCODE = 'DC400', HINT = 'variant';
            END IF;
            v_unit := v_item.base_price;
        END IF;

        -- Options: must belong to this item, be available, unique, and respect group limits.
        SELECT coalesce(array_agg(x::uuid), '{}') INTO v_opt_ids
          FROM jsonb_array_elements_text(coalesce(v_line->'optionIds', '[]')) x;
        IF array_length(v_opt_ids, 1) IS DISTINCT FROM (SELECT count(DISTINCT u) FROM unnest(v_opt_ids) u)::int
           AND array_length(v_opt_ids, 1) IS NOT NULL THEN
            RAISE EXCEPTION 'Duplicate options' USING ERRCODE = 'DC400', HINT = 'options';
        END IF;
        IF (SELECT count(*) FROM core.add_on_options o JOIN core.add_on_groups g ON g.id = o.group_id
             WHERE o.id = ANY (v_opt_ids) AND g.item_id = v_item.id
               AND o.archived_at IS NULL AND o.is_available AND g.archived_at IS NULL) <> coalesce(array_length(v_opt_ids, 1), 0) THEN
            RAISE EXCEPTION 'An option you picked for % is unavailable', v_item.name USING ERRCODE = 'DC422', HINT = 'option_unavailable';
        END IF;
        FOR v_grp IN
            SELECT g.name, g.min_select, g.max_select,
                   (SELECT count(*) FROM core.add_on_options o WHERE o.group_id = g.id AND o.id = ANY (v_opt_ids)) AS picked
              FROM core.add_on_groups g WHERE g.item_id = v_item.id AND g.archived_at IS NULL
        LOOP
            IF v_grp.picked < v_grp.min_select OR v_grp.picked > v_grp.max_select THEN
                RAISE EXCEPTION '% — "%" needs % to % choices', v_item.name, v_grp.name, v_grp.min_select, v_grp.max_select
                      USING ERRCODE = 'DC400', HINT = 'options';
            END IF;
        END LOOP;
        v_unit := v_unit + coalesce((SELECT sum(price) FROM core.add_on_options WHERE id = ANY (v_opt_ids)), 0);

        SELECT s.id, s.name INTO v_station, v_sname FROM core.kitchen_stations s
         WHERE s.id = v_item.station_id AND s.archived_at IS NULL;

        -- Expected cooking time: this branch's median over the last 30 days once it
        -- has 3+ finished samples, otherwise the menu's prep time, otherwise 10 min.
        SELECT round(percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM oi.ready_at - oi.started_at) / 60))::int
          INTO v_prep
          FROM core.order_items oi JOIN core.orders o ON o.id = oi.order_id
         WHERE oi.tenant_id = v_s.tenant_id AND oi.menu_item_id = v_item.id AND o.branch_id = v_s.branch_id
           AND oi.ready_at > now() - interval '30 days' AND oi.started_at IS NOT NULL AND oi.ready_at > oi.started_at
        HAVING count(*) >= 3;
        v_prep := least(greatest(coalesce(v_prep, v_item.prep_minutes, 10), 1), 240);
        v_max_prep := greatest(v_max_prep, v_prep);

        v_lines := v_lines || jsonb_build_object(
            'itemId', v_item.id, 'name', v_item.name, 'variantId', v_variant.id, 'variantName', v_variant.name,
            'unit', v_unit, 'qty', v_qty, 'note', left(nullif(trim(v_line->>'note'), ''), 200),
            'stationId', v_station, 'stationName', v_sname, 'optionIds', to_jsonb(v_opt_ids), 'prep', v_prep);
        v_subtotal := v_subtotal + v_unit * v_qty;
        v_station := NULL; v_sname := NULL;
    END LOOP;

    -- Human-friendly order number per branch per local day.
    v_day := (now() AT TIME ZONE v_b.timezone)::date;
    INSERT INTO core.order_counters (branch_id, day, last_number) VALUES (v_b.id, v_day, 1)
    ON CONFLICT (branch_id, day) DO UPDATE SET last_number = core.order_counters.last_number + 1
    RETURNING last_number INTO v_number;

    -- Held until a waiter vouches for the table: the branch asks for that, or (V034) this
    -- phone could not show it is at the restaurant.
    v_held := p_user_id IS NULL AND NOT v_s.confirmed
              AND (v_b.require_order_confirmation
                   OR (v_b.geo_mode <> 'off'
                       AND coalesce((SELECT g.location FROM core.session_guests g WHERE g.id = p_guest_id), 'unknown') <> 'inside'));

    INSERT INTO core.orders (tenant_id, branch_id, session_id, table_id, guest_id, placed_by_user, order_day, order_number,
                             status, idempotency_key, note, subtotal, serve_together)
    VALUES (v_s.tenant_id, v_s.branch_id, v_s.id, v_s.table_id, p_guest_id, p_user_id, v_day, v_number,
            CASE WHEN v_held THEN 'awaiting_confirmation' ELSE 'pending' END, p_idem,
            left(nullif(trim(p_note), ''), 300), v_subtotal, coalesce(p_serve_together, false))
    RETURNING id INTO v_order;

    -- One ticket per station; then its items and option snapshots.
    FOR v_o IN SELECT DISTINCT l->>'stationId' AS station_id, l->>'stationName' AS station_name
                 FROM jsonb_array_elements(v_lines) l
    LOOP
        INSERT INTO core.kitchen_tickets (tenant_id, branch_id, order_id, station_id, station_name, status, released_at)
        VALUES (v_s.tenant_id, v_s.branch_id, v_order, v_o.station_id::uuid, v_o.station_name,
                CASE WHEN v_held THEN 'held' ELSE 'new' END, CASE WHEN v_held THEN NULL ELSE now() END)
        RETURNING id INTO v_ticket;

        FOR v_l IN SELECT l FROM jsonb_array_elements(v_lines) l WHERE (l->>'stationId') IS NOT DISTINCT FROM v_o.station_id LOOP
            INSERT INTO core.order_items (tenant_id, order_id, ticket_id, menu_item_id, name, variant_id, variant_name,
                                          unit_price, quantity, line_total, note, prep_minutes, fire_after_seconds)
            VALUES (v_s.tenant_id, v_order, v_ticket, (v_l->>'itemId')::uuid, v_l->>'name', (v_l->>'variantId')::uuid,
                    v_l->>'variantName', (v_l->>'unit')::numeric, (v_l->>'qty')::int,
                    (v_l->>'unit')::numeric * (v_l->>'qty')::int, v_l->>'note', (v_l->>'prep')::int,
                    -- Together: the longest dish starts now, shorter ones start later to finish at the same time.
                    CASE WHEN coalesce(p_serve_together, false) THEN (v_max_prep - (v_l->>'prep')::int) * 60 ELSE 0 END)
            RETURNING id INTO v_oi;

            INSERT INTO core.order_item_options (tenant_id, order_item_id, option_id, group_name, option_name, price)
            SELECT v_s.tenant_id, v_oi, o.id, g.name, o.name, o.price
              FROM core.add_on_options o JOIN core.add_on_groups g ON g.id = o.group_id
             WHERE o.id IN (SELECT x::uuid FROM jsonb_array_elements_text(v_l->'optionIds') x);
        END LOOP;
    END LOOP;

    IF p_user_id IS NOT NULL AND NOT v_s.confirmed THEN
        UPDATE core.table_sessions SET confirmed = true WHERE id = v_s.id;
    END IF;

    INSERT INTO core.order_events (tenant_id, order_id, to_status, actor_type, actor_id)
    VALUES (v_s.tenant_id, v_order, CASE WHEN v_held THEN 'awaiting_confirmation' ELSE 'pending' END,
            CASE WHEN p_user_id IS NULL THEN 'customer' ELSE 'user' END, coalesce(p_user_id, p_guest_id));

    PERFORM core.emit('order.created', v_s.branch_id, v_s.id,
        jsonb_build_object('orderId', v_order, 'orderNumber', v_number, 'tableLabel', v_tbl.label,
                           'status', CASE WHEN v_held THEN 'awaiting_confirmation' ELSE 'pending' END, 'held', v_held));

    RETURN jsonb_build_object('orderId', v_order, 'orderNumber', v_number,
                              'status', CASE WHEN v_held THEN 'awaiting_confirmation' ELSE 'pending' END,
                              'subtotal', v_subtotal::text, 'duplicate', false, 'serveTogether', coalesce(p_serve_together, false),
                              'readyInMinutes', v_max_prep);
END $$;
REVOKE EXECUTE ON FUNCTION app._place_order(uuid, uuid, uuid, uuid, jsonb, text, boolean) FROM dinecore_app;

-- Per-dish timing helpers.
--   fire at  : when the kitchen should start it (released + delay for "together"), NULL while held
--   ready by : finished time if ready, else started + prep, else max(now, fire at) + prep
CREATE OR REPLACE FUNCTION app._item_fire_at(oi core.order_items, k core.kitchen_tickets) RETURNS timestamptz
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$ SELECT k.released_at + make_interval(secs => oi.fire_after_seconds) $$;
REVOKE EXECUTE ON FUNCTION app._item_fire_at(core.order_items, core.kitchen_tickets) FROM dinecore_app;

CREATE OR REPLACE FUNCTION app._item_ready_by(oi core.order_items, k core.kitchen_tickets) RETURNS timestamptz
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
    SELECT CASE
        WHEN oi.status IN ('ready', 'served') THEN oi.ready_at
        WHEN oi.status = 'cancelled' OR k.released_at IS NULL THEN NULL
        WHEN oi.started_at IS NOT NULL THEN oi.started_at + make_interval(mins => oi.prep_minutes)
        ELSE greatest(now(), k.released_at + make_interval(secs => oi.fire_after_seconds)) + make_interval(mins => oi.prep_minutes)
    END
$$;
REVOKE EXECUTE ON FUNCTION app._item_ready_by(core.order_items, core.kitchen_tickets) FROM dinecore_app;

-- Order detail document (shared by guest & staff views).
CREATE OR REPLACE FUNCTION app._order_doc(p_order_id uuid, p_staff boolean) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT jsonb_build_object(
        'id', o.id, 'orderNumber', o.order_number, 'status', o.status, 'note', o.note,
        'subtotal', o.subtotal::text, 'placedAt', o.placed_at, 'acceptedAt', o.accepted_at,
        'readyAt', o.ready_at, 'servedAt', o.served_at, 'cancelledAt', o.cancelled_at, 'cancelReason', o.cancel_reason,
        'tableLabel', t.label, 'sessionId', o.session_id, 'version', o.version,
        'placedByStaff', o.placed_by_user IS NOT NULL,
        'serveTogether', o.serve_together,
        -- Staff only: who serves the table.
        'waiterName', CASE WHEN p_staff THEN (SELECT u.full_name FROM core.table_sessions s JOIN core.users u ON u.id = s.waiter_id
                                               WHERE s.id = o.session_id) END,
        'itemsTotal', (SELECT count(*) FROM core.order_items x WHERE x.order_id = o.id AND x.status <> 'cancelled'),
        'itemsReady', (SELECT count(*) FROM core.order_items x WHERE x.order_id = o.id AND x.status IN ('ready', 'served')),
        'itemsServed', (SELECT count(*) FROM core.order_items x WHERE x.order_id = o.id AND x.status = 'served'),
        -- When the whole order should be ready (latest dish estimate).
        'readyBy', (SELECT max(app._item_ready_by(x, k2)) FROM core.order_items x JOIN core.kitchen_tickets k2 ON k2.id = x.ticket_id
                     WHERE x.order_id = o.id AND x.status <> 'cancelled'),
        'items', coalesce((
            SELECT jsonb_agg(jsonb_build_object(
                'id', oi.id, 'name', oi.name, 'variantName', oi.variant_name, 'quantity', oi.quantity,
                'unitPrice', oi.unit_price::text, 'lineTotal', oi.line_total::text, 'note', oi.note,
                'status', oi.status, 'ticketId', oi.ticket_id,
                'prepMinutes', oi.prep_minutes, 'startedAt', oi.started_at, 'readyAt', oi.ready_at, 'servedAt', oi.served_at,
                'fireAt', app._item_fire_at(oi, ki), 'readyBy', app._item_ready_by(oi, ki),
                'options', coalesce((SELECT jsonb_agg(jsonb_build_object('group', x.group_name, 'name', x.option_name,
                                                                         'price', x.price::text))
                                     FROM core.order_item_options x WHERE x.order_item_id = oi.id), '[]'))
                ORDER BY oi.name)
            FROM core.order_items oi JOIN core.kitchen_tickets ki ON ki.id = oi.ticket_id WHERE oi.order_id = o.id), '[]'),
        'tickets', CASE WHEN p_staff THEN coalesce((
            SELECT jsonb_agg(jsonb_build_object('id', k.id, 'stationId', k.station_id, 'stationName', k.station_name,
                                                'status', k.status, 'releasedAt', k.released_at, 'acceptedAt', k.accepted_at,
                                                'startedAt', k.started_at, 'readyAt', k.ready_at, 'servedAt', k.served_at,
                                                'prepSeconds', CASE WHEN k.ready_at IS NOT NULL
                                                    THEN extract(epoch FROM k.ready_at - coalesce(k.released_at, k.created_at))::int END)
                             ORDER BY k.station_name NULLS FIRST)
            FROM core.kitchen_tickets k WHERE k.order_id = o.id), '[]') END,
        'events', CASE WHEN p_staff THEN coalesce((
            SELECT jsonb_agg(jsonb_build_object('from', e.from_status, 'to', e.to_status, 'actorType', e.actor_type,
                                                'actorName', u.full_name, 'note', e.note, 'at', e.at) ORDER BY e.at)
            FROM core.order_events e LEFT JOIN core.users u ON u.id = e.actor_id
            WHERE e.order_id = o.id), '[]') END)
    FROM core.orders o JOIN core.tables t ON t.id = o.table_id
    WHERE o.id = p_order_id
$$;
REVOKE EXECUTE ON FUNCTION app._order_doc(uuid, boolean) FROM dinecore_app;

-- -----------------------------------------------------------------------------
-- Guest API
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.guest_place_order(p_idem uuid, p_items jsonb, p_note text, p_serve_together boolean DEFAULT false)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_s core.table_sessions;
BEGIN
    v_s := app._require_guest(true);
    -- Strict location check turned on after this phone joined: it must show it is here first.
    IF (SELECT geo_mode FROM core.branches WHERE id = v_s.branch_id) = 'strict'
       AND coalesce((SELECT location FROM core.session_guests WHERE id = core.ctx_guest_id()), 'unknown') <> 'inside' THEN
        RAISE EXCEPTION 'Please share your location, so we can check you are at the restaurant.'
              USING ERRCODE = 'DC403', HINT = 'location_needed';
    END IF;
    RETURN app._place_order(v_s.id, core.ctx_guest_id(), NULL, p_idem, p_items, p_note, p_serve_together);
END $$;

CREATE OR REPLACE FUNCTION app.guest_session()
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_s    core.table_sessions;
    v_bill core.bills%ROWTYPE;
BEGIN
    v_s := app._require_guest(false);
    SELECT * INTO v_bill FROM core.bills WHERE session_id = v_s.id AND status <> 'void';
    RETURN jsonb_build_object(
        'sessionId', v_s.id, 'status', v_s.status, 'openedAt', v_s.opened_at, 'closedAt', v_s.closed_at,
        'tableLabel', (SELECT label FROM core.tables WHERE id = v_s.table_id),
        -- V034. check: off | confirm | strict; here: inside | unknown | null;
        -- waits: this phone's orders wait for a waiter until it shares its location.
        'location', (SELECT jsonb_build_object(
                         'check', b.geo_mode, 'here', g.location,
                         'waits', b.geo_mode <> 'off' AND coalesce(g.location, 'unknown') <> 'inside' AND NOT v_s.confirmed)
                       FROM core.branches b, core.session_guests g
                      WHERE b.id = v_s.branch_id AND g.id = core.ctx_guest_id()),
        'whatsapp', app._guest_whatsapp(v_s.id),
        'voice', app._guest_voice(v_s.branch_id),
        'review', app._guest_review(v_s.id),
        'gamesAllowed', (SELECT t.games_allowed AND core.tenant_module_on(v_s.tenant_id, 'games') FROM core.tables t WHERE t.id = v_s.table_id),
        -- Scan to pay (V037, R__66): options and this table's "I've paid" claims.
        'onlinePay', app._guest_online_pay(v_s),
        'waiter', (SELECT jsonb_build_object('name', app._first_name(u.full_name)) FROM core.users u WHERE u.id = v_s.waiter_id),
        'split', jsonb_build_object('allowed', (SELECT t.split_bill_allowed FROM core.tables t WHERE t.id = v_s.table_id),
                                    'preference', v_s.split_preference,
                                    'phones', (SELECT count(DISTINCT o.guest_id) FROM core.orders o
                                                WHERE o.session_id = v_s.id AND o.status <> 'cancelled' AND o.guest_id IS NOT NULL)),
        'orders', coalesce((SELECT jsonb_agg(app._order_doc(o.id, false) ORDER BY o.placed_at DESC)
                            FROM core.orders o WHERE o.session_id = v_s.id), '[]'),
        'openRequests', coalesce((SELECT jsonb_agg(jsonb_build_object('id', r.id, 'kind', r.kind, 'status', r.status,
                                                                      'createdAt', r.created_at, 'note', r.note,
                                                                      'comingName', (SELECT app._first_name(u.full_name) FROM core.users u
                                                                                      WHERE u.id = r.acknowledged_by)))
                                  FROM core.service_requests r WHERE r.session_id = v_s.id AND r.status <> 'resolved'), '[]'),
        -- The issued bill (itemised, with every tax line) ...
        'bill', CASE WHEN v_bill.id IS NULL THEN NULL ELSE
            (SELECT jsonb_build_object(
                 'billNumber', d->>'billNumber', 'status', d->>'status', 'subtotal', d->>'subtotal',
                 'serviceCharge', d->>'serviceCharge', 'tax', d->>'tax', 'total', d->>'total',
                 'paid', d->>'paid', 'remaining', d->>'remaining', 'items', d->'items', 'charges', d->'charges',
                 'taxRegistration', d->>'taxRegistration', 'createdAt', d->>'createdAt',
                 'splitMode', d->>'splitMode', 'parts', d->'parts')
               FROM app._bill_doc(v_bill.id) d)
        END,
        -- ... or, until the cashier issues it, a live preview with the same maths.
        'estimate', CASE WHEN v_bill.id IS NOT NULL THEN NULL ELSE
            (SELECT app._compute_charges(v_s.tenant_id, app._session_subtotal(v_s.id))
                    || jsonb_build_object('items', app._session_lines(v_s.id))
              WHERE app._session_subtotal(v_s.id) > 0)
        END);
END $$;

CREATE OR REPLACE FUNCTION app.guest_cancel_order(p_order_id uuid)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_s core.table_sessions; v_o core.orders%ROWTYPE;
BEGIN
    v_s := app._require_guest(true);
    SELECT * INTO v_o FROM core.orders WHERE id = p_order_id AND session_id = v_s.id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Order not found' USING ERRCODE = 'DC404'; END IF;
    IF v_o.status NOT IN ('awaiting_confirmation', 'pending') THEN
        RAISE EXCEPTION 'The kitchen has already started this order. Please ask a waiter.' USING ERRCODE = 'DC422', HINT = 'too_late';
    END IF;
    PERFORM app._invalidate_bill(v_s.id, 'Order cancelled');
    UPDATE core.kitchen_tickets SET status = 'cancelled' WHERE order_id = p_order_id;
    UPDATE core.order_items SET status = 'cancelled' WHERE order_id = p_order_id;
    UPDATE core.orders SET status = 'cancelled', cancelled_at = now(), cancel_reason = 'Cancelled by guest' WHERE id = p_order_id;
    INSERT INTO core.order_events (tenant_id, order_id, from_status, to_status, actor_type, actor_id, note)
    VALUES (v_o.tenant_id, p_order_id, v_o.status, 'cancelled', 'customer', core.ctx_guest_id(), 'Cancelled by guest');
    PERFORM core.emit('order.cancelled', v_o.branch_id, v_o.session_id,
                      jsonb_build_object('orderId', p_order_id, 'orderNumber', v_o.order_number, 'status', 'cancelled'));
END $$;

-- Call a waiter / ask for the bill / water / cutlery. Idempotent per open request kind.
CREATE OR REPLACE FUNCTION app.guest_request(p_kind text, p_note text)
RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_s core.table_sessions; v_id uuid; v_label text;
BEGIN
    v_s := app._require_guest(true);
    SELECT id INTO v_id FROM core.service_requests WHERE session_id = v_s.id AND kind = p_kind AND status <> 'resolved';
    IF v_id IS NOT NULL THEN RETURN v_id; END IF;
    IF p_kind = 'bill' AND NOT EXISTS (SELECT 1 FROM core.orders WHERE session_id = v_s.id AND status <> 'cancelled') THEN
        RAISE EXCEPTION 'There is nothing to pay for yet' USING ERRCODE = 'DC422', HINT = 'nothing_to_bill';
    END IF;
    INSERT INTO core.service_requests (tenant_id, branch_id, session_id, table_id, kind, note, assigned_to)
    VALUES (v_s.tenant_id, v_s.branch_id, v_s.id, v_s.table_id, p_kind, left(nullif(trim(p_note), ''), 200), v_s.waiter_id)
    RETURNING id INTO v_id;
    SELECT label INTO v_label FROM core.tables WHERE id = v_s.table_id;
    IF p_kind = 'bill' THEN
        UPDATE core.table_sessions SET status = 'bill_requested' WHERE id = v_s.id AND status = 'open';
        PERFORM core.emit('bill.requested', v_s.branch_id, v_s.id,
                          jsonb_build_object('requestId', v_id, 'sessionId', v_s.id, 'tableLabel', v_label));
    END IF;
    PERFORM core.emit('service.request.created', v_s.branch_id, v_s.id,
                      jsonb_build_object('requestId', v_id, 'kind', p_kind, 'tableLabel', v_label, 'assignedTo', v_s.waiter_id,
                                         'note', left(nullif(trim(p_note), ''), 200)));
    RETURN v_id;
END $$;

-- -----------------------------------------------------------------------------
-- Staff: sessions & orders
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.session_open(p_table_id uuid)
RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_t core.tables%ROWTYPE; v_id uuid;
BEGIN
    IF NOT core.has_permission('service.operate') THEN PERFORM core.assert_permission('order.manage'); END IF;
    PERFORM core.require_tenant();
    SELECT * INTO v_t FROM core.tables WHERE id = p_table_id AND archived_at IS NULL;
    PERFORM core.assert_branch(v_t.branch_id);
    -- Serialise with merges/transfers on this table, then use its own session or
    -- the one it is merged into.
    -- NO KEY UPDATE, not SHARE: two shared locks don't conflict, so two devices opening the
    -- same table would both insert and one would fail on one_open_session_per_table.
    PERFORM 1 FROM core.tables WHERE id = p_table_id FOR NO KEY UPDATE;
    v_id := app._table_session(p_table_id);
    IF v_id IS NULL THEN
        INSERT INTO core.table_sessions (tenant_id, branch_id, table_id, confirmed)
        VALUES (core.ctx_tenant_id(), v_t.branch_id, p_table_id, true) RETURNING id INTO v_id;
        PERFORM core.emit('table.session.opened', v_t.branch_id, v_id,
                          jsonb_build_object('sessionId', v_id, 'tableId', p_table_id, 'tableLabel', v_t.label));
        PERFORM core.audit('session.opened', 'table_session', v_id, jsonb_build_object('table', v_t.label), v_t.branch_id);
    END IF;
    RETURN v_id;
END $$;

-- Vouch for a session: releases any held (unconfirmed) orders to the kitchen.
CREATE OR REPLACE FUNCTION app.session_confirm(p_session_id uuid)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_s core.table_sessions%ROWTYPE; v_o uuid;
BEGIN
    PERFORM core.assert_permission('order.manage');
    SELECT * INTO v_s FROM core.table_sessions WHERE id = p_session_id AND status <> 'closed' FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Session not found' USING ERRCODE = 'DC404'; END IF;
    PERFORM core.assert_branch(v_s.branch_id);
    PERFORM app._assert_sees_session(v_s.id);
    UPDATE core.table_sessions SET confirmed = true WHERE id = p_session_id;
    FOR v_o IN SELECT id FROM core.orders WHERE session_id = p_session_id AND status = 'awaiting_confirmation' ORDER BY id FOR UPDATE LOOP
        UPDATE core.kitchen_tickets SET status = 'new', released_at = now() WHERE order_id = v_o AND status = 'held';
        PERFORM app._recompute_order(v_o);
        PERFORM core.emit('order.created', v_s.branch_id, v_s.id,
            jsonb_build_object('orderId', v_o, 'orderNumber', (SELECT order_number FROM core.orders WHERE id = v_o),
                               'tableLabel', (SELECT label FROM core.tables WHERE id = v_s.table_id),
                               'status', 'pending', 'held', false));
    END LOOP;
    PERFORM core.audit('session.confirmed', 'table_session', p_session_id, '{}', v_s.branch_id);
END $$;

CREATE OR REPLACE FUNCTION app.order_confirm(p_order_id uuid)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_session uuid;
BEGIN
    PERFORM core.assert_permission('order.manage');
    SELECT session_id INTO v_session FROM core.orders WHERE id = p_order_id;
    IF v_session IS NULL THEN RAISE EXCEPTION 'Order not found' USING ERRCODE = 'DC404'; END IF;
    PERFORM app._assert_sees_session(v_session);
    PERFORM app.session_confirm(v_session);
END $$;

-- Waiter places an order for a table (opens the session if needed).
CREATE OR REPLACE FUNCTION app.staff_place_order(p_table_id uuid, p_idem uuid, p_items jsonb, p_note text,
                                                  p_serve_together boolean DEFAULT false)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_session uuid;
BEGIN
    PERFORM core.assert_permission('order.manage');
    v_session := app.session_open(p_table_id);
    PERFORM app._assert_sees_session(v_session);
    RETURN app._place_order(v_session, NULL, core.ctx_user_id(), p_idem, p_items, p_note, p_serve_together);
END $$;

CREATE OR REPLACE FUNCTION app.orders_list(p_branch_id uuid, p_scope text DEFAULT 'active', p_limit int DEFAULT 200)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_tz text; v_own boolean := app._own_tables_only(); v_me uuid := core.ctx_user_id();
BEGIN
    PERFORM core.assert_permission('order.read');
    PERFORM core.assert_branch(p_branch_id);
    SELECT timezone INTO v_tz FROM core.branches WHERE id = p_branch_id;
    RETURN coalesce((
        SELECT jsonb_agg(app._order_doc(o.id, true) ORDER BY o.placed_at DESC)
        FROM (SELECT o.id, o.placed_at FROM core.orders o
              WHERE o.branch_id = p_branch_id
                -- waiters: their own tables only (checked once, not per order)
                AND (NOT v_own OR o.session_id IS NULL OR EXISTS (SELECT 1 FROM core.table_sessions s
                       WHERE s.id = o.session_id AND (s.waiter_id IS NULL OR s.waiter_id = v_me)))
                AND CASE p_scope
                      WHEN 'active' THEN o.status NOT IN ('served', 'completed', 'cancelled')
                      WHEN 'today'  THEN o.order_day = (now() AT TIME ZONE v_tz)::date
                      ELSE true END
              ORDER BY o.placed_at DESC
              LIMIT least(greatest(p_limit, 1), 500)) o), '[]');
END $$;

CREATE OR REPLACE FUNCTION app.order_get(p_order_id uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_branch uuid;
BEGIN
    PERFORM core.assert_permission('order.read');
    SELECT branch_id INTO v_branch FROM core.orders WHERE id = p_order_id;
    PERFORM core.assert_branch(v_branch);
    PERFORM app._assert_sees_session((SELECT session_id FROM core.orders WHERE id = p_order_id));
    RETURN app._order_doc(p_order_id, true);
END $$;

CREATE OR REPLACE FUNCTION app.order_cancel(p_order_id uuid, p_reason text)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_o core.orders%ROWTYPE;
BEGIN
    PERFORM core.assert_permission('order.cancel');
    IF p_reason IS NULL OR length(trim(p_reason)) < 3 THEN
        RAISE EXCEPTION 'A cancellation reason is required' USING ERRCODE = 'DC400', HINT = 'reason';
    END IF;
    SELECT * INTO v_o FROM core.orders WHERE id = p_order_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Order not found' USING ERRCODE = 'DC404'; END IF;
    PERFORM core.assert_branch(v_o.branch_id);
    IF v_o.status IN ('served', 'completed', 'cancelled') THEN
        RAISE EXCEPTION 'This order can no longer be cancelled' USING ERRCODE = 'DC422', HINT = 'too_late';
    END IF;
    PERFORM app._invalidate_bill(v_o.session_id, 'Order cancelled');
    UPDATE core.kitchen_tickets SET status = 'cancelled' WHERE order_id = p_order_id AND status <> 'served';
    UPDATE core.order_items SET status = 'cancelled' WHERE order_id = p_order_id;
    UPDATE core.orders SET status = 'cancelled', cancelled_at = now(), cancel_reason = trim(p_reason),
                           cancelled_by = core.ctx_user_id()
     WHERE id = p_order_id;
    INSERT INTO core.order_events (tenant_id, order_id, from_status, to_status, actor_type, actor_id, note)
    VALUES (v_o.tenant_id, p_order_id, v_o.status, 'cancelled', 'user', core.ctx_user_id(), trim(p_reason));
    PERFORM core.emit('order.cancelled', v_o.branch_id, v_o.session_id,
                      jsonb_build_object('orderId', p_order_id, 'orderNumber', v_o.order_number, 'status', 'cancelled'));
    PERFORM core.audit('order.cancelled', 'order', p_order_id, jsonb_build_object('reason', trim(p_reason)), v_o.branch_id);
END $$;

-- -----------------------------------------------------------------------------
-- Kitchen display
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.kitchen_board(p_branch_id uuid, p_station_id uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF NOT core.has_permission('service.operate') THEN PERFORM core.assert_permission('kitchen.operate'); END IF;
    PERFORM core.assert_branch(p_branch_id);
    RETURN coalesce((
        SELECT jsonb_agg(jsonb_build_object(
            'id', k.id, 'orderId', o.id, 'orderNumber', o.order_number, 'tableLabel', t.label,
            'stationId', k.station_id, 'stationName', k.station_name, 'status', k.status, 'orderNote', o.note,
            'createdAt', coalesce(k.released_at, k.created_at), 'acceptedAt', k.accepted_at, 'startedAt', k.started_at,
            'readyAt', k.ready_at, 'version', k.version, 'serveTogether', o.serve_together,
            'items', (SELECT jsonb_agg(jsonb_build_object(
                          'id', oi.id, 'name', oi.name, 'variantName', oi.variant_name, 'quantity', oi.quantity,
                          'note', oi.note, 'status', oi.status, 'prepMinutes', oi.prep_minutes,
                          'startedAt', oi.started_at, 'fireAt', app._item_fire_at(oi, k), 'readyBy', app._item_ready_by(oi, k),
                          'options', coalesce((SELECT jsonb_agg(x.option_name) FROM core.order_item_options x
                                               WHERE x.order_item_id = oi.id), '[]')) ORDER BY oi.name)
                      FROM core.order_items oi WHERE oi.ticket_id = k.id AND oi.status NOT IN ('cancelled', 'served')))
            ORDER BY coalesce(k.released_at, k.created_at))
        FROM core.kitchen_tickets k
        JOIN core.orders o ON o.id = k.order_id
        JOIN core.tables t ON t.id = o.table_id
        WHERE k.branch_id = p_branch_id
          AND k.status IN ('new', 'accepted', 'preparing', 'ready')
          AND (p_station_id IS NULL OR k.station_id = p_station_id)), '[]');
END $$;

CREATE OR REPLACE FUNCTION app.ticket_set_status(p_ticket_id uuid, p_status text)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_k core.kitchen_tickets%ROWTYPE; v_ok boolean;
BEGIN
    -- Lock order: order -> ticket -> dishes, the same in every kitchen and cancel path,
    -- so a whole-ticket tap and a single-dish tap (or a cancel) cannot deadlock.
    PERFORM 1 FROM core.orders WHERE id = (SELECT order_id FROM core.kitchen_tickets WHERE id = p_ticket_id) FOR UPDATE;
    SELECT * INTO v_k FROM core.kitchen_tickets WHERE id = p_ticket_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Ticket not found' USING ERRCODE = 'DC404'; END IF;
    PERFORM core.assert_branch(v_k.branch_id);

    IF p_status = 'served' THEN
        PERFORM core.assert_permission('service.operate');
        v_ok := v_k.status = 'ready';
    ELSE
        PERFORM core.assert_permission('kitchen.operate');
        v_ok := (v_k.status, p_status) IN (('new','accepted'), ('new','preparing'), ('accepted','preparing'),
                                           ('new','ready'), ('accepted','ready'), ('preparing','ready'),
                                           ('ready','preparing'));
    END IF;
    IF NOT v_ok THEN
        RAISE EXCEPTION 'Cannot move a % ticket to %', v_k.status, p_status USING ERRCODE = 'DC422', HINT = 'invalid_transition';
    END IF;

    UPDATE core.kitchen_tickets SET status = p_status,
           accepted_at = CASE WHEN p_status IN ('accepted','preparing','ready') THEN coalesce(accepted_at, now()) ELSE accepted_at END,
           started_at  = CASE WHEN p_status IN ('preparing','ready') THEN coalesce(started_at, now()) ELSE started_at END,
           ready_at    = CASE WHEN p_status = 'ready' THEN now() WHEN p_status = 'preparing' THEN NULL ELSE ready_at END,
           served_at   = CASE WHEN p_status = 'served' THEN now() ELSE served_at END
     WHERE id = p_ticket_id;
    -- Dishes follow a whole-ticket action.
    IF p_status = 'preparing' AND v_k.status = 'ready' THEN          -- recall
        UPDATE core.order_items SET status = 'preparing', ready_at = NULL WHERE ticket_id = p_ticket_id AND status = 'ready';
    ELSIF p_status = 'preparing' THEN                                -- "Start all"
        UPDATE core.order_items SET status = 'preparing', started_at = now() WHERE ticket_id = p_ticket_id AND status = 'pending';
    ELSIF p_status = 'ready' THEN
        UPDATE core.order_items SET status = 'ready', started_at = coalesce(started_at, now()), ready_at = now()
         WHERE ticket_id = p_ticket_id AND status IN ('pending', 'preparing');
    ELSIF p_status = 'served' THEN
        UPDATE core.order_items SET status = 'served', served_at = now() WHERE ticket_id = p_ticket_id AND status = 'ready';
    END IF;

    INSERT INTO core.order_events (tenant_id, order_id, ticket_id, from_status, to_status, actor_type, actor_id)
    VALUES (v_k.tenant_id, v_k.order_id, p_ticket_id, v_k.status, p_status, 'user', core.ctx_user_id());
    PERFORM core.emit('kitchen.ticket.updated', v_k.branch_id, NULL,
                      jsonb_build_object('ticketId', p_ticket_id, 'orderId', v_k.order_id, 'status', p_status,
                                         'stationId', v_k.station_id));
    PERFORM app._recompute_order(v_k.order_id);
    RETURN p_status;
END $$;

-- -----------------------------------------------------------------------------
-- Per-dish actions. The station ticket follows its dishes:
--   all served -> served, all ready/served -> ready, any started -> preparing.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app._sync_ticket(p_ticket_id uuid)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_k core.kitchen_tickets%ROWTYPE; v_total int; v_served int; v_ready int; v_active int; v_new text;
BEGIN
    SELECT * INTO v_k FROM core.kitchen_tickets WHERE id = p_ticket_id FOR UPDATE;
    SELECT count(*) FILTER (WHERE status <> 'cancelled'),
           count(*) FILTER (WHERE status = 'served'),
           count(*) FILTER (WHERE status IN ('ready', 'served')),
           count(*) FILTER (WHERE status IN ('preparing', 'ready', 'served'))
      INTO v_total, v_served, v_ready, v_active
      FROM core.order_items WHERE ticket_id = p_ticket_id;
    v_new := CASE
        WHEN v_k.status IN ('held', 'cancelled') OR v_total = 0 THEN v_k.status
        WHEN v_served = v_total THEN 'served'
        WHEN v_ready = v_total  THEN 'ready'
        WHEN v_active > 0       THEN 'preparing'
        WHEN v_k.status IN ('preparing', 'ready') THEN 'accepted'
        ELSE v_k.status END;
    IF v_new <> v_k.status THEN
        UPDATE core.kitchen_tickets SET status = v_new,
               accepted_at = CASE WHEN v_new IN ('accepted','preparing','ready','served') THEN coalesce(accepted_at, now()) ELSE accepted_at END,
               started_at  = CASE WHEN v_new IN ('preparing','ready','served') THEN coalesce(started_at, now()) ELSE started_at END,
               ready_at    = CASE WHEN v_new IN ('ready','served') THEN coalesce(ready_at, now()) ELSE NULL END,
               served_at   = CASE WHEN v_new = 'served' THEN now() ELSE served_at END
         WHERE id = p_ticket_id;
        INSERT INTO core.order_events (tenant_id, order_id, ticket_id, from_status, to_status, actor_type, actor_id)
        VALUES (v_k.tenant_id, v_k.order_id, p_ticket_id, v_k.status, v_new, 'user', core.ctx_user_id());
    END IF;
    PERFORM core.emit('kitchen.ticket.updated', v_k.branch_id, NULL,
                      jsonb_build_object('ticketId', p_ticket_id, 'orderId', v_k.order_id, 'status', v_new, 'stationId', v_k.station_id));
    PERFORM app._recompute_order(v_k.order_id);
    RETURN v_new;
END $$;
REVOKE EXECUTE ON FUNCTION app._sync_ticket(uuid) FROM dinecore_app;

-- Kitchen moves ONE dish: pending -> preparing -> ready (and back, to undo a tap).
CREATE OR REPLACE FUNCTION app.order_item_set_status(p_item_id uuid, p_status text)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_i core.order_items%ROWTYPE; v_k core.kitchen_tickets%ROWTYPE; v_o core.orders%ROWTYPE;
BEGIN
    PERFORM core.assert_permission('kitchen.operate');
    -- Lock order: order -> ticket -> dish (see ticket_set_status).
    PERFORM 1 FROM core.orders WHERE id = (SELECT order_id FROM core.order_items WHERE id = p_item_id) FOR UPDATE;
    PERFORM 1 FROM core.kitchen_tickets WHERE id = (SELECT ticket_id FROM core.order_items WHERE id = p_item_id) FOR UPDATE;
    SELECT * INTO v_i FROM core.order_items WHERE id = p_item_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Dish not found' USING ERRCODE = 'DC404'; END IF;
    SELECT * INTO v_k FROM core.kitchen_tickets WHERE id = v_i.ticket_id;
    PERFORM core.assert_branch(v_k.branch_id);
    PERFORM app._assert_sees_session((SELECT session_id FROM core.orders WHERE id = v_i.order_id));
    IF v_k.status NOT IN ('new', 'accepted', 'preparing', 'ready') THEN
        RAISE EXCEPTION 'This ticket is no longer in the kitchen' USING ERRCODE = 'DC422', HINT = 'invalid_transition';
    END IF;
    IF NOT (v_i.status, p_status) IN (('pending','preparing'), ('pending','ready'), ('preparing','ready'),
                                       ('ready','preparing'), ('preparing','pending')) THEN
        RAISE EXCEPTION 'Cannot move a % dish to %', v_i.status, p_status USING ERRCODE = 'DC422', HINT = 'invalid_transition';
    END IF;
    UPDATE core.order_items
       SET status = p_status,
           started_at = CASE WHEN p_status = 'pending' THEN NULL ELSE coalesce(started_at, now()) END,
           ready_at   = CASE WHEN p_status = 'ready' THEN now() ELSE NULL END
     WHERE id = p_item_id;
    PERFORM app._sync_ticket(v_k.id);
    -- The guest's tracker follows each dish.
    SELECT * INTO v_o FROM core.orders WHERE id = v_i.order_id;
    PERFORM core.emit('order.updated', v_o.branch_id, v_o.session_id,
                      jsonb_build_object('orderId', v_o.id, 'orderNumber', v_o.order_number, 'status', v_o.status,
                                         'itemId', p_item_id, 'itemStatus', p_status));
    RETURN p_status;
END $$;

-- Kept for older clients: tick a dish ready / not ready.
CREATE OR REPLACE FUNCTION app.ticket_item_set_ready(p_item_id uuid, p_ready boolean)
RETURNS text
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$ SELECT app.order_item_set_status(p_item_id, CASE WHEN p_ready THEN 'ready' ELSE 'preparing' END) $$;

-- Waiter serves dishes that are ready (any subset: "deliver what is ready").
CREATE OR REPLACE FUNCTION app.order_items_serve(p_item_ids uuid[])
RETURNS int
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_t uuid; v_n int; v_b uuid; v_o record;
BEGIN
    PERFORM core.assert_permission('service.operate');
    IF p_item_ids IS NULL OR cardinality(p_item_ids) = 0 OR cardinality(p_item_ids) > 100 THEN
        RAISE EXCEPTION 'Choose the dishes to serve' USING ERRCODE = 'DC400', HINT = 'items';
    END IF;
    FOR v_b IN SELECT DISTINCT k.branch_id FROM core.order_items oi JOIN core.kitchen_tickets k ON k.id = oi.ticket_id
                WHERE oi.id = ANY (p_item_ids) LOOP
        PERFORM core.assert_branch(v_b);
    END LOOP;
    FOR v_b IN SELECT DISTINCT o.session_id FROM core.order_items oi JOIN core.orders o ON o.id = oi.order_id
                WHERE oi.id = ANY (p_item_ids) LOOP
        PERFORM app._assert_sees_session(v_b);
    END LOOP;
    -- Lock order: orders -> tickets -> dishes, each in id order (see ticket_set_status).
    PERFORM 1 FROM core.orders WHERE id IN (SELECT order_id FROM core.order_items WHERE id = ANY (p_item_ids)) ORDER BY id FOR UPDATE;
    PERFORM 1 FROM core.kitchen_tickets WHERE id IN (SELECT ticket_id FROM core.order_items WHERE id = ANY (p_item_ids)) ORDER BY id FOR UPDATE;
    UPDATE core.order_items SET status = 'served', served_at = now()
     WHERE id = ANY (p_item_ids) AND status = 'ready';
    GET DIAGNOSTICS v_n = ROW_COUNT;
    IF v_n = 0 THEN
        RAISE EXCEPTION 'Nothing is ready to serve' USING ERRCODE = 'DC422', HINT = 'nothing_ready';
    END IF;
    FOR v_t IN SELECT DISTINCT ticket_id FROM core.order_items WHERE id = ANY (p_item_ids) LOOP
        PERFORM app._sync_ticket(v_t);
    END LOOP;
    FOR v_o IN SELECT DISTINCT o.id, o.branch_id, o.session_id, o.order_number, o.status
                 FROM core.orders o JOIN core.order_items oi ON oi.order_id = o.id WHERE oi.id = ANY (p_item_ids) LOOP
        PERFORM core.emit('order.updated', v_o.branch_id, v_o.session_id,
                          jsonb_build_object('orderId', v_o.id, 'orderNumber', v_o.order_number, 'status', v_o.status, 'served', v_n));
    END LOOP;
    RETURN v_n;
END $$;

-- Waiter serves everything that is ready for an order.
CREATE OR REPLACE FUNCTION app.order_serve(p_order_id uuid)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_ids uuid[]; v_branch uuid;
BEGIN
    PERFORM core.assert_permission('service.operate');
    SELECT branch_id INTO v_branch FROM core.orders WHERE id = p_order_id;
    PERFORM core.assert_branch(v_branch);
    PERFORM app._assert_sees_session((SELECT session_id FROM core.orders WHERE id = p_order_id));
    SELECT array_agg(id) INTO v_ids FROM core.order_items WHERE order_id = p_order_id AND status = 'ready';
    IF v_ids IS NULL THEN
        RAISE EXCEPTION 'Nothing is ready to serve for this order' USING ERRCODE = 'DC422', HINT = 'nothing_ready';
    END IF;
    PERFORM app.order_items_serve(v_ids);
    RETURN (SELECT status FROM core.orders WHERE id = p_order_id);
END $$;

-- -----------------------------------------------------------------------------
-- Service requests (waiter view)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.service_requests_list(p_branch_id uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_own boolean := app._own_tables_only(); v_me uuid := core.ctx_user_id();
BEGIN
    IF NOT core.has_permission('bill.manage') THEN PERFORM core.assert_permission('service.operate'); END IF;
    PERFORM core.assert_branch(p_branch_id);
    -- assignedTo: the table's waiter. escalated: still open after the branch's
    -- wait, so everyone on the floor should help.
    RETURN coalesce((
        SELECT jsonb_agg(jsonb_build_object('id', r.id, 'kind', r.kind, 'note', r.note, 'status', r.status,
                                            'tableLabel', t.label, 'tableId', r.table_id, 'sessionId', r.session_id,
                                            'createdAt', r.created_at, 'acknowledgedAt', r.acknowledged_at,
                                            'acknowledgedBy', u.full_name,
                                            'assignedTo', r.assigned_to, 'assignedName', w.full_name,
                                            'mine', r.assigned_to = core.ctx_user_id(),
                                            'escalated', r.status = 'open' AND (r.assigned_to IS NULL
                                                OR now() - r.created_at > make_interval(secs => b.call_escalate_seconds)))
                         ORDER BY r.created_at)
        FROM core.service_requests r JOIN core.tables t ON t.id = r.table_id
        JOIN core.branches b ON b.id = r.branch_id
        LEFT JOIN core.users u ON u.id = r.acknowledged_by
        LEFT JOIN core.users w ON w.id = r.assigned_to
        WHERE r.branch_id = p_branch_id AND r.status <> 'resolved'
          AND (NOT v_own OR r.assigned_to IS NULL OR r.assigned_to = v_me
               OR (r.status = 'open' AND now() - r.created_at > make_interval(secs => b.call_escalate_seconds)))), '[]');
END $$;

CREATE OR REPLACE FUNCTION app.service_request_update(p_id uuid, p_status text)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_r core.service_requests%ROWTYPE;
BEGIN
    IF NOT core.has_permission('bill.manage') THEN PERFORM core.assert_permission('service.operate'); END IF;
    SELECT * INTO v_r FROM core.service_requests WHERE id = p_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Request not found' USING ERRCODE = 'DC404'; END IF;
    PERFORM core.assert_branch(v_r.branch_id);
    -- Waiters answer their own tables, tables nobody has, and calls left too long.
    IF app._own_tables_only() AND v_r.assigned_to IS NOT NULL AND v_r.assigned_to <> core.ctx_user_id()
       AND NOT (v_r.status = 'open' AND now() - v_r.created_at >
                make_interval(secs => (SELECT call_escalate_seconds FROM core.branches WHERE id = v_r.branch_id))) THEN
        RAISE EXCEPTION 'This table is served by another waiter' USING ERRCODE = 'DC403', HINT = 'not_your_table';
    END IF;
    IF p_status NOT IN ('acknowledged', 'resolved') OR v_r.status = 'resolved' THEN
        RAISE EXCEPTION 'Invalid request status' USING ERRCODE = 'DC422', HINT = 'invalid_transition';
    END IF;
    UPDATE core.service_requests
       SET status = p_status,
           acknowledged_at = coalesce(acknowledged_at, now()), acknowledged_by = coalesce(acknowledged_by, core.ctx_user_id()),
           resolved_at = CASE WHEN p_status = 'resolved' THEN now() END,
           resolved_by = CASE WHEN p_status = 'resolved' THEN core.ctx_user_id() END
     WHERE id = p_id;
    PERFORM core.emit('service.request.updated', v_r.branch_id, v_r.session_id,
                      jsonb_build_object('requestId', p_id, 'kind', v_r.kind, 'status', p_status,
                                         'by', app._first_name((SELECT full_name FROM core.users WHERE id = core.ctx_user_id()))));
END $$;

COMMIT;
