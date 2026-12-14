-- =============================================================================
-- app.* split bills. Only on tables with split_bill_allowed.
--   equal    : the total in N parts; leftover paisa go to the first parts
--   by_guest : each phone pays for what it ordered; waiter-placed (shared)
--              dishes are shared equally; taxes & charges follow the share
--   custom   : the cashier types the amounts (must add up to the total)
-- Parts always add up to the bill total exactly. A split can be changed only
-- until the first payment is taken.
-- Repeatable. Runs as dinecore_exec.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL ROLE dinecore_exec;

CREATE OR REPLACE FUNCTION app._bill_split_apply(p_bill_id uuid, p_mode text, p_parts int, p_amounts numeric[])
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_b core.bills%ROWTYPE; v_cents bigint; v_base bigint; v_rem bigint; v_i int; v_n int; v_sum bigint := 0; v_amt bigint;
    v_shared numeric; g record;
BEGIN
    SELECT * INTO v_b FROM core.bills WHERE id = p_bill_id FOR UPDATE;
    DELETE FROM core.bill_split_parts WHERE bill_id = p_bill_id;
    UPDATE core.bills SET split_mode = NULL WHERE id = p_bill_id;
    IF p_mode IS NULL OR p_mode = 'none' THEN RETURN; END IF;
    v_cents := round(v_b.total * 100);

    IF p_mode = 'equal' THEN
        IF p_parts IS NULL OR p_parts NOT BETWEEN 2 AND 20 THEN
            RAISE EXCEPTION 'Split between 2 and 20 people' USING ERRCODE = 'DC400', HINT = 'split_parts';
        END IF;
        v_base := v_cents / p_parts;
        v_rem  := v_cents - v_base * p_parts;
        FOR v_i IN 1..p_parts LOOP
            INSERT INTO core.bill_split_parts (tenant_id, bill_id, part_no, label, amount)
            VALUES (v_b.tenant_id, p_bill_id, v_i, 'Person ' || v_i, (v_base + CASE WHEN v_i <= v_rem THEN 1 ELSE 0 END) / 100.0);
        END LOOP;

    ELSIF p_mode = 'by_guest' THEN
        SELECT count(DISTINCT o.guest_id) INTO v_n FROM core.orders o
         WHERE o.session_id = v_b.session_id AND o.status <> 'cancelled' AND o.guest_id IS NOT NULL;
        IF v_n < 2 THEN
            RAISE EXCEPTION 'Only one phone ordered at this table: split equally instead' USING ERRCODE = 'DC422', HINT = 'split_one_guest';
        END IF;
        -- Dishes the waiter entered belong to everyone: share them equally.
        SELECT v_b.subtotal - coalesce(sum(oi.line_total), 0) INTO v_shared
          FROM core.orders o JOIN core.order_items oi ON oi.order_id = o.id
         WHERE o.session_id = v_b.session_id AND o.status <> 'cancelled' AND oi.status <> 'cancelled' AND o.guest_id IS NOT NULL;
        v_i := 0;
        FOR g IN
            SELECT o.guest_id, sum(oi.line_total) AS sub, min(o.placed_at) AS first_at,
                   jsonb_agg(jsonb_build_object('name', oi.name, 'quantity', oi.quantity, 'total', oi.line_total::text) ORDER BY o.placed_at, oi.name) AS items
              FROM core.orders o JOIN core.order_items oi ON oi.order_id = o.id
             WHERE o.session_id = v_b.session_id AND o.status <> 'cancelled' AND oi.status <> 'cancelled' AND o.guest_id IS NOT NULL
             GROUP BY o.guest_id ORDER BY first_at
        LOOP
            v_i := v_i + 1;
            v_amt := CASE WHEN v_i = v_n THEN v_cents - v_sum
                          ELSE round(v_cents * (g.sub + v_shared / v_n) / v_b.subtotal) END;
            v_sum := v_sum + v_amt;
            INSERT INTO core.bill_split_parts (tenant_id, bill_id, part_no, label, amount, guest_id, items)
            VALUES (v_b.tenant_id, p_bill_id, v_i, 'Phone ' || v_i, v_amt / 100.0, g.guest_id,
                    g.items || CASE WHEN v_shared > 0 THEN jsonb_build_array(jsonb_build_object('name', 'Share of dishes for the table', 'quantity', 1,
                                                                                               'total', round(v_shared / v_n, 2)::text))
                                    ELSE '[]'::jsonb END);
        END LOOP;

    ELSIF p_mode = 'custom' THEN
        v_n := coalesce(cardinality(p_amounts), 0);
        IF v_n NOT BETWEEN 2 AND 20 THEN
            RAISE EXCEPTION 'Enter between 2 and 20 amounts' USING ERRCODE = 'DC400', HINT = 'split_parts';
        END IF;
        IF EXISTS (SELECT 1 FROM unnest(p_amounts) a WHERE a IS NULL OR a <= 0 OR a <> round(a, 2))
           OR (SELECT sum(a) FROM unnest(p_amounts) a) <> v_b.total THEN
            RAISE EXCEPTION 'The parts must add up to the bill total (%)', v_b.total::text USING ERRCODE = 'DC400', HINT = 'split_sum';
        END IF;
        FOR v_i IN 1..v_n LOOP
            INSERT INTO core.bill_split_parts (tenant_id, bill_id, part_no, label, amount)
            VALUES (v_b.tenant_id, p_bill_id, v_i, 'Part ' || v_i, p_amounts[v_i]);
        END LOOP;
    ELSE
        RAISE EXCEPTION 'Unknown split' USING ERRCODE = 'DC400';
    END IF;
    UPDATE core.bills SET split_mode = p_mode WHERE id = p_bill_id;
END $$;
REVOKE EXECUTE ON FUNCTION app._bill_split_apply(uuid, text, int, numeric[]) FROM dinecore_app;

-- Cashier: split (or un-split) an open bill before any money is taken.
-- p_mode: none | equal | by_guest | custom
CREATE OR REPLACE FUNCTION app.bill_split_set(p_bill_id uuid, p_mode text, p_parts int, p_amounts text[])
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_b core.bills%ROWTYPE; v_amounts numeric[];
BEGIN
    IF NOT core.has_permission('bill.manage') THEN PERFORM core.assert_permission('payment.record'); END IF;
    SELECT * INTO v_b FROM core.bills WHERE id = p_bill_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Bill not found' USING ERRCODE = 'DC404'; END IF;
    PERFORM core.assert_branch(v_b.branch_id);
    IF v_b.status <> 'open' THEN
        RAISE EXCEPTION 'Only an open bill can be split' USING ERRCODE = 'DC422', HINT = 'bill_not_open';
    END IF;
    IF p_mode <> 'none' AND NOT (SELECT t.split_bill_allowed FROM core.table_sessions s JOIN core.tables t ON t.id = s.table_id
                                  WHERE s.id = v_b.session_id) THEN
        RAISE EXCEPTION 'Split bills are not switched on for this table' USING ERRCODE = 'DC422', HINT = 'split_not_allowed';
    END IF;
    IF EXISTS (SELECT 1 FROM core.payments WHERE bill_id = p_bill_id AND status = 'completed') THEN
        RAISE EXCEPTION 'Payment has started: reverse it before changing the split' USING ERRCODE = 'DC422', HINT = 'split_locked';
    END IF;
    BEGIN
        v_amounts := p_amounts::numeric[];
    EXCEPTION WHEN invalid_text_representation THEN
        RAISE EXCEPTION 'Amounts must be numbers like 1250 or 1250.50' USING ERRCODE = 'DC400', HINT = 'amount';
    END;
    PERFORM app._bill_split_apply(p_bill_id, p_mode, p_parts, v_amounts);
    PERFORM core.emit('bill.generated', v_b.branch_id, v_b.session_id, jsonb_build_object('billId', p_bill_id, 'split', p_mode));
    PERFORM core.audit('bill.split', 'bill', p_bill_id, jsonb_build_object('mode', p_mode, 'parts', p_parts), v_b.branch_id);
    RETURN app._bill_doc(p_bill_id);
END $$;

-- Guest: ask for the bill, optionally split. p_split: null | {"mode":"equal","parts":n} | {"mode":"by_guest"}
CREATE OR REPLACE FUNCTION app.guest_bill_request(p_split jsonb)
RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_s core.table_sessions; v_allowed boolean; v_pref jsonb; v_id uuid; v_bill core.bills%ROWTYPE;
BEGIN
    v_s := app._require_guest(true);
    SELECT split_bill_allowed INTO v_allowed FROM core.tables WHERE id = v_s.table_id;
    IF p_split IS NOT NULL AND p_split->>'mode' IS NOT NULL THEN
        IF NOT v_allowed THEN
            RAISE EXCEPTION 'This table does not split bills' USING ERRCODE = 'DC422', HINT = 'split_not_allowed';
        END IF;
        IF p_split->>'mode' = 'equal' AND coalesce((p_split->>'parts')::int, 0) NOT BETWEEN 2 AND 20 THEN
            RAISE EXCEPTION 'Split between 2 and 20 people' USING ERRCODE = 'DC400', HINT = 'split_parts';
        END IF;
        IF p_split->>'mode' NOT IN ('equal', 'by_guest') THEN RAISE EXCEPTION 'Unknown split' USING ERRCODE = 'DC400'; END IF;
        v_pref := jsonb_build_object('mode', p_split->>'mode') ||
                  CASE WHEN p_split->>'mode' = 'equal' THEN jsonb_build_object('parts', (p_split->>'parts')::int) ELSE '{}'::jsonb END;
    END IF;
    UPDATE core.table_sessions SET split_preference = v_pref WHERE id = v_s.id;
    v_id := app.guest_request('bill', CASE v_pref->>'mode' WHEN 'equal' THEN 'Split equally between ' || (v_pref->>'parts')
                                                          WHEN 'by_guest' THEN 'Each pays for their own' END);
    -- Asking for the bill produces the final bill straight away (split as asked).
    -- Not possible yet while an order waits for a waiter's confirmation: the
    -- guest sees "preparing your bill" and the cashier can issue it.
    BEGIN
        PERFORM app._bill_generate(v_s.id);
    EXCEPTION WHEN SQLSTATE 'DC422' THEN NULL;
    END;
    -- A bill that already existed (unchanged) follows the guests' wish too.
    SELECT * INTO v_bill FROM core.bills WHERE session_id = v_s.id AND status = 'open';
    IF FOUND AND v_allowed AND NOT EXISTS (SELECT 1 FROM core.payments WHERE bill_id = v_bill.id AND status = 'completed') THEN
        BEGIN
            PERFORM app._bill_split_apply(v_bill.id, coalesce(v_pref->>'mode', 'none'), (v_pref->>'parts')::int, NULL);
        EXCEPTION WHEN SQLSTATE 'DC422' OR SQLSTATE 'DC400' THEN NULL;   -- e.g. only one phone ordered: the cashier decides
        END;
        PERFORM core.emit('bill.generated', v_s.branch_id, v_s.id, jsonb_build_object('billId', v_bill.id));
    END IF;
    RETURN v_id;
END $$;

COMMIT;
