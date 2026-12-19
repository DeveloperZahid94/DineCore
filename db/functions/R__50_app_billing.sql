-- =============================================================================
-- app.* billing: bill generation (server-calculated), cash payments
-- (idempotent), reversals, voids, session close, cashier queue.
--
--   subtotal  = sum of non-cancelled order lines
--   charges & taxes come from the restaurant's tax rules (app._compute_charges
--   in R__51) and are snapshotted into core.bill_charges on every bill.
-- Repeatable. Runs as dinecore_exec.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL ROLE dinecore_exec;

CREATE OR REPLACE FUNCTION app._session_subtotal(p_session_id uuid) RETURNS numeric
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT coalesce(sum(oi.line_total), 0)::numeric(12,2)
    FROM core.order_items oi JOIN core.orders o ON o.id = oi.order_id
    WHERE o.session_id = p_session_id AND oi.status <> 'cancelled' AND o.status <> 'cancelled'
$$;
REVOKE EXECUTE ON FUNCTION app._session_subtotal(uuid) FROM dinecore_app;

CREATE OR REPLACE FUNCTION app._bill_doc(p_bill_id uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT jsonb_build_object(
        'id', b.id, 'billNumber', b.bill_number, 'status', b.status, 'sessionId', b.session_id,
        'splitAllowed', t.split_bill_allowed, 'splitMode', b.split_mode, 'splitPreference', s.split_preference,
        'parts', coalesce((
            SELECT jsonb_agg(jsonb_build_object(
                       'id', sp.id, 'no', sp.part_no, 'label', sp.label, 'amount', sp.amount::text,
                       'paid', pp.paid::text, 'remaining', greatest(sp.amount - pp.paid, 0)::text,
                       'status', CASE WHEN pp.paid >= sp.amount THEN 'paid' ELSE 'open' END,
                       'mine', sp.guest_id IS NOT NULL AND sp.guest_id = core.ctx_guest_id(), 'items', sp.items)
                   ORDER BY sp.part_no)
              FROM core.bill_split_parts sp
              CROSS JOIN LATERAL (SELECT coalesce(sum(x.amount), 0)::numeric(12,2) AS paid FROM core.payments x
                                   WHERE x.split_part_id = sp.id AND x.status = 'completed') pp
             WHERE sp.bill_id = b.id), '[]'),
        'subtotal', b.subtotal::text, 'serviceCharge', b.service_charge::text, 'tax', b.tax::text, 'total', b.total::text,
        'taxRate', b.tax_rate::text, 'serviceChargeRate', b.service_charge_rate::text, 'taxInclusive', b.tax_inclusive,
        'paid', p.paid::text, 'remaining', greatest(b.total - p.paid, 0)::text,
        'createdAt', b.created_at, 'paidAt', b.paid_at, 'voidReason', b.void_reason, 'version', b.version,
        'tableLabel', t.label, 'branchName', br.name, 'branchAddress', concat_ws(', ', br.address_line, br.city),
        'branchPhone', br.phone, 'receiptFooter', br.receipt_footer,
        'restaurantName', tn.name, 'currency', tn.currency, 'locale', tn.locale, 'timezone', br.timezone,
        'taxRegistration', CASE WHEN tn.tax_registration_number IS NULL THEN NULL
                                ELSE concat_ws(' ', coalesce(tn.tax_registration_label, 'Tax No.'), tn.tax_registration_number) END,
        -- Itemised charges & taxes. Bills from before V008 have no rows: rebuild them from the totals.
        'charges', coalesce(
            (SELECT jsonb_agg(jsonb_build_object('name', c.name, 'kind', c.kind, 'rate', c.rate::text,
                                                 'amount', c.amount::text, 'included', c.included) ORDER BY c.sort_order)
               FROM core.bill_charges c WHERE c.bill_id = b.id),
            (SELECT coalesce(jsonb_agg(x ORDER BY x->>'kind'), '[]') FROM (
                SELECT jsonb_build_object('name', 'Service charge', 'kind', 'charge', 'rate', b.service_charge_rate::text,
                                          'amount', b.service_charge::text, 'included', false) AS x WHERE b.service_charge > 0
                UNION ALL
                SELECT jsonb_build_object('name', 'Tax', 'kind', 'tax', 'rate', b.tax_rate::text,
                                          'amount', b.tax::text, 'included', b.tax_inclusive) WHERE b.tax > 0) y)),
        'createdBy', (SELECT full_name FROM core.users WHERE id = b.created_by),
        'items', coalesce((SELECT jsonb_agg(jsonb_build_object('description', bi.description, 'quantity', bi.quantity,
                                                               'unitPrice', bi.unit_price::text, 'lineTotal', bi.line_total::text)
                                            ORDER BY bi.description)
                           FROM core.bill_items bi WHERE bi.bill_id = b.id), '[]'),
        'payments', coalesce((SELECT jsonb_agg(jsonb_build_object(
                                  'id', py.id, 'method', py.method, 'account', (SELECT name FROM core.money_accounts WHERE id = py.account_id),
                                  'amount', py.amount::text, 'tendered', py.tendered::text,
                                  'changeDue', py.change_due::text, 'status', py.status, 'recordedAt', py.recorded_at,
                                  'partNo', (SELECT sp.part_no FROM core.bill_split_parts sp WHERE sp.id = py.split_part_id),
                                  'recordedBy', u.full_name,
                                  'reversalReason', (SELECT reason FROM core.payment_reversals r WHERE r.payment_id = py.id))
                                  ORDER BY py.recorded_at)
                              FROM core.payments py JOIN core.users u ON u.id = py.recorded_by
                              WHERE py.bill_id = b.id), '[]'))
    FROM core.bills b
    JOIN core.table_sessions s ON s.id = b.session_id
    JOIN core.tables t ON t.id = s.table_id
    JOIN core.branches br ON br.id = b.branch_id
    JOIN core.tenants tn ON tn.id = b.tenant_id
    CROSS JOIN LATERAL (SELECT coalesce(sum(amount), 0)::numeric(12,2) AS paid
                        FROM core.payments WHERE bill_id = b.id AND status = 'completed') p
    WHERE b.id = p_bill_id
$$;
REVOKE EXECUTE ON FUNCTION app._bill_doc(uuid) FROM dinecore_app;

-- -----------------------------------------------------------------------------
-- Generate (or return the current) bill for a session.
-- -----------------------------------------------------------------------------
-- The bill itself (no permission check): used by the cashier and, when a guest
-- asks for the bill, by the guest's request.
CREATE OR REPLACE FUNCTION app._bill_generate(p_session_id uuid)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    v_s        core.table_sessions%ROWTYPE;
    v_b        core.branches%ROWTYPE;
    v_live     core.bills%ROWTYPE;
    v_subtotal numeric(12,2);
    v_service  numeric(12,2);
    v_calc     jsonb;
    v_tax      numeric(12,2);
    v_total    numeric(12,2);
    v_year     int;
    v_n        int;
    v_bill     uuid;
BEGIN
    SELECT * INTO v_s FROM core.table_sessions WHERE id = p_session_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Session not found' USING ERRCODE = 'DC404'; END IF;
    IF v_s.status = 'closed' THEN
        RAISE EXCEPTION 'This session is already closed' USING ERRCODE = 'DC422', HINT = 'session_closed';
    END IF;
    IF EXISTS (SELECT 1 FROM core.orders WHERE session_id = p_session_id AND status = 'awaiting_confirmation') THEN
        RAISE EXCEPTION 'Confirm or cancel unconfirmed orders first' USING ERRCODE = 'DC422', HINT = 'unconfirmed_orders';
    END IF;

    v_subtotal := app._session_subtotal(p_session_id);
    IF v_subtotal = 0 THEN
        RAISE EXCEPTION 'There is nothing to bill' USING ERRCODE = 'DC422', HINT = 'nothing_to_bill';
    END IF;

    SELECT * INTO v_live FROM core.bills WHERE session_id = p_session_id AND status <> 'void' FOR UPDATE;
    IF FOUND THEN
        IF v_live.subtotal = v_subtotal THEN
            RETURN app._bill_doc(v_live.id);                     -- unchanged: same bill
        END IF;
        PERFORM app._invalidate_bill(p_session_id, 'Regenerated after order changes');
    END IF;

    SELECT * INTO v_b FROM core.branches WHERE id = v_s.branch_id;
    v_calc    := app._compute_charges(v_s.tenant_id, v_subtotal);
    v_service := (v_calc->>'serviceCharge')::numeric;
    v_tax     := (v_calc->>'tax')::numeric;
    v_total   := (v_calc->>'total')::numeric;

    v_year := extract(year FROM now() AT TIME ZONE v_b.timezone)::int;
    INSERT INTO core.bill_counters (branch_id, year, last_number) VALUES (v_b.id, v_year, 1)
    ON CONFLICT (branch_id, year) DO UPDATE SET last_number = core.bill_counters.last_number + 1
    RETURNING last_number INTO v_n;

    INSERT INTO core.bills (tenant_id, branch_id, session_id, bill_number, subtotal, service_charge, tax, total,
                            tax_rate, service_charge_rate, tax_inclusive, created_by)
    VALUES (v_s.tenant_id, v_s.branch_id, v_s.id, format('B%s-%s', v_year, lpad(v_n::text, 5, '0')),
            v_subtotal, v_service, v_tax, v_total,
            least((v_calc->>'taxRate')::numeric, 999.99), least((v_calc->>'chargeRate')::numeric, 999.99),
            (v_calc->>'pricesIncludeTax')::boolean, core.ctx_user_id())
    RETURNING id INTO v_bill;

    INSERT INTO core.bill_charges (tenant_id, bill_id, name, kind, rate, amount, included, sort_order)
    SELECT v_s.tenant_id, v_bill, c->>'name', c->>'kind', (c->>'rate')::numeric, (c->>'amount')::numeric,
           (c->>'included')::boolean, (c->>'sortOrder')::int
      FROM jsonb_array_elements(v_calc->'charges') c;

    -- Consolidated lines: same dish + options + price collapse into one line.
    INSERT INTO core.bill_items (tenant_id, bill_id, description, quantity, unit_price, line_total)
    SELECT v_s.tenant_id, v_bill, d.description, sum(d.quantity), d.unit_price, sum(d.line_total)
      FROM (SELECT concat_ws(' · ', oi.name, oi.variant_name,
                             (SELECT string_agg(x.option_name, ', ' ORDER BY x.option_name)
                                FROM core.order_item_options x WHERE x.order_item_id = oi.id)) AS description,
                   oi.quantity, oi.unit_price, oi.line_total
              FROM core.order_items oi JOIN core.orders o ON o.id = oi.order_id
             WHERE o.session_id = p_session_id AND oi.status <> 'cancelled' AND o.status <> 'cancelled') d
     GROUP BY d.description, d.unit_price;

    -- Guests asked for a split (only possible on tables that allow it).
    IF v_s.split_preference IS NOT NULL
       AND (SELECT split_bill_allowed FROM core.tables WHERE id = v_s.table_id) THEN
        BEGIN
            PERFORM app._bill_split_apply(v_bill, v_s.split_preference->>'mode', (v_s.split_preference->>'parts')::int, NULL);
        EXCEPTION WHEN SQLSTATE 'DC422' OR SQLSTATE 'DC400' THEN NULL;   -- the cashier can still split by hand
        END;
    END IF;

    PERFORM core.emit('bill.generated', v_s.branch_id, v_s.id, jsonb_build_object('billId', v_bill, 'total', v_total::text));
    IF core.ctx_user_id() IS NOT NULL THEN
        PERFORM core.audit('bill.generated', 'bill', v_bill, jsonb_build_object('total', v_total::text), v_s.branch_id);
    ELSE
        INSERT INTO core.audit_logs (tenant_id, branch_id, actor_type, actor_id, action, entity_type, entity_id, data)
        VALUES (v_s.tenant_id, v_s.branch_id, 'customer', core.ctx_guest_id(), 'bill.generated', 'bill', v_bill,
                jsonb_build_object('total', v_total::text, 'by', 'guest request'));
    END IF;
    RETURN app._bill_doc(v_bill);
END $$;
REVOKE EXECUTE ON FUNCTION app._bill_generate(uuid) FROM dinecore_app;

CREATE OR REPLACE FUNCTION app.bill_generate(p_session_id uuid)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_branch uuid;
BEGIN
    PERFORM core.assert_permission('bill.manage');
    SELECT branch_id INTO v_branch FROM core.table_sessions WHERE id = p_session_id;
    IF v_branch IS NULL THEN RAISE EXCEPTION 'Session not found' USING ERRCODE = 'DC404'; END IF;
    PERFORM core.assert_branch(v_branch);
    RETURN app._bill_generate(p_session_id);
END $$;

CREATE OR REPLACE FUNCTION app.bill_get(p_bill_id uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_branch uuid;
BEGIN
    IF NOT (core.has_permission('payment.record') OR core.has_permission('report.read')) THEN PERFORM core.assert_permission('bill.manage'); END IF;
    SELECT branch_id INTO v_branch FROM core.bills WHERE id = p_bill_id;
    PERFORM core.assert_branch(v_branch);
    RETURN app._bill_doc(p_bill_id);
END $$;

CREATE OR REPLACE FUNCTION app.bill_void(p_bill_id uuid, p_reason text)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_bill core.bills%ROWTYPE;
BEGIN
    PERFORM core.assert_permission('bill.manage');
    IF p_reason IS NULL OR length(trim(p_reason)) < 3 THEN
        RAISE EXCEPTION 'A reason is required' USING ERRCODE = 'DC400', HINT = 'reason';
    END IF;
    SELECT * INTO v_bill FROM core.bills WHERE id = p_bill_id AND status = 'open' FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Open bill not found' USING ERRCODE = 'DC404'; END IF;
    PERFORM core.assert_branch(v_bill.branch_id);
    IF EXISTS (SELECT 1 FROM core.payments WHERE bill_id = p_bill_id AND status = 'completed') THEN
        RAISE EXCEPTION 'Reverse the payments before voiding this bill' USING ERRCODE = 'DC422', HINT = 'has_payments';
    END IF;
    UPDATE core.bills SET status = 'void', voided_at = now(), void_reason = trim(p_reason) WHERE id = p_bill_id;
    PERFORM core.audit('bill.voided', 'bill', p_bill_id, jsonb_build_object('reason', trim(p_reason)), v_bill.branch_id);
END $$;

-- -----------------------------------------------------------------------------
-- Cash payment. Same idempotency key => same payment (no double charge).
-- -----------------------------------------------------------------------------
-- p_account_id: the account the money went into (NULL: the branch's cash drawer). Only cash has change.
DROP FUNCTION IF EXISTS app._payment_record(uuid, text, text, uuid, uuid);
CREATE OR REPLACE FUNCTION app._payment_record(p_bill_id uuid, p_amount text, p_tendered text, p_idem uuid, p_part_id uuid,
                                               p_account_id uuid)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    v_bill     core.bills%ROWTYPE;
    v_existing core.payments%ROWTYPE;
    v_amount   numeric(12,2);
    v_tendered numeric(12,2);
    v_paid     numeric(12,2);
    v_id       uuid;
    v_part     core.bill_split_parts%ROWTYPE;
    v_part_paid numeric(12,2);
    v_acc      core.money_accounts;
BEGIN
    PERFORM core.assert_permission('payment.record');

    SELECT * INTO v_existing FROM core.payments WHERE idempotency_key = p_idem;
    IF FOUND THEN
        IF v_existing.bill_id <> p_bill_id THEN
            RAISE EXCEPTION 'Duplicate request key' USING ERRCODE = 'DC409', HINT = 'idempotency_conflict';
        END IF;
        RETURN jsonb_build_object('paymentId', v_existing.id, 'changeDue', v_existing.change_due::text,
                                  'duplicate', true, 'bill', app._bill_doc(p_bill_id));
    END IF;

    SELECT * INTO v_bill FROM core.bills WHERE id = p_bill_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Bill not found' USING ERRCODE = 'DC404'; END IF;
    PERFORM core.assert_branch(v_bill.branch_id);
    -- Again under the lock: a retry that waited for the first attempt returns its payment
    -- (instead of failing on the unique key, or on 'bill_not_open' once it is paid).
    SELECT * INTO v_existing FROM core.payments WHERE idempotency_key = p_idem;
    IF FOUND THEN
        IF v_existing.bill_id <> p_bill_id THEN
            RAISE EXCEPTION 'Duplicate request key' USING ERRCODE = 'DC409', HINT = 'idempotency_conflict';
        END IF;
        RETURN jsonb_build_object('paymentId', v_existing.id, 'changeDue', v_existing.change_due::text,
                                  'duplicate', true, 'bill', app._bill_doc(p_bill_id));
    END IF;
    IF v_bill.status <> 'open' THEN
        RAISE EXCEPTION 'This bill is %', v_bill.status USING ERRCODE = 'DC422', HINT = 'bill_not_open';
    END IF;

    v_acc      := app._account_for(p_account_id, v_bill.branch_id, 'cash');
    v_amount   := app._money(p_amount, 'amount');
    -- Change is only given in cash; a bank, card or wallet payment is exactly the amount.
    v_tendered := CASE WHEN v_acc.kind = 'cash' THEN app._money(coalesce(nullif(btrim(p_tendered), ''), p_amount), 'tendered') ELSE v_amount END;
    SELECT coalesce(sum(amount), 0) INTO v_paid FROM core.payments WHERE bill_id = p_bill_id AND status = 'completed';
    IF v_amount <= 0 OR v_amount > v_bill.total - v_paid THEN
        RAISE EXCEPTION 'Amount must be between 0.01 and the remaining %', (v_bill.total - v_paid)::text
              USING ERRCODE = 'DC400', HINT = 'amount';
    END IF;
    IF v_tendered < v_amount THEN
        RAISE EXCEPTION 'Cash received is less than the amount' USING ERRCODE = 'DC400', HINT = 'tendered';
    END IF;
    -- Paying one part of a split bill: never more than that part still owes.
    IF p_part_id IS NOT NULL THEN
        SELECT * INTO v_part FROM core.bill_split_parts WHERE id = p_part_id AND bill_id = p_bill_id;
        IF NOT FOUND THEN RAISE EXCEPTION 'This part is not on the bill' USING ERRCODE = 'DC404'; END IF;
        SELECT coalesce(sum(amount), 0) INTO v_part_paid FROM core.payments WHERE split_part_id = p_part_id AND status = 'completed';
        IF v_amount > v_part.amount - v_part_paid THEN
            RAISE EXCEPTION '% still owes %', v_part.label, (v_part.amount - v_part_paid)::text USING ERRCODE = 'DC400', HINT = 'amount';
        END IF;
    END IF;

    INSERT INTO core.payments (tenant_id, branch_id, bill_id, method, account_id, amount, tendered, change_due, idempotency_key, recorded_by, split_part_id)
    VALUES (v_bill.tenant_id, v_bill.branch_id, p_bill_id, v_acc.kind, v_acc.id, v_amount, v_tendered, v_tendered - v_amount,
            p_idem, core.ctx_user_id(), p_part_id)
    RETURNING id INTO v_id;

    IF v_paid + v_amount >= v_bill.total THEN
        UPDATE core.bills SET status = 'paid', paid_at = now() WHERE id = p_bill_id;
        -- The guest's "bring the bill" request is fulfilled once the bill is settled.
        UPDATE core.service_requests
           SET status = 'resolved', resolved_at = now(), resolved_by = core.ctx_user_id(),
               acknowledged_at = coalesce(acknowledged_at, now()), acknowledged_by = coalesce(acknowledged_by, core.ctx_user_id())
         WHERE session_id = v_bill.session_id AND kind = 'bill' AND status <> 'resolved';
    END IF;

    PERFORM core.emit('payment.recorded', v_bill.branch_id, v_bill.session_id,
                      jsonb_build_object('billId', p_bill_id, 'paymentId', v_id, 'amount', v_amount::text,
                                         'paid', (v_paid + v_amount >= v_bill.total)));
    PERFORM core.audit('payment.recorded', 'payment', v_id,
                       jsonb_build_object('billId', p_bill_id, 'amount', v_amount::text, 'tendered', v_tendered::text,
                                          'part', v_part.part_no, 'account', v_acc.name),
                       v_bill.branch_id);
    RETURN jsonb_build_object('paymentId', v_id, 'changeDue', (v_tendered - v_amount)::text, 'account', v_acc.name,
                              'duplicate', false, 'bill', app._bill_doc(p_bill_id));
END $$;
REVOKE EXECUTE ON FUNCTION app._payment_record(uuid, text, text, uuid, uuid, uuid) FROM dinecore_app;

DROP FUNCTION IF EXISTS app.payment_record(uuid, text, text, uuid);
CREATE OR REPLACE FUNCTION app.payment_record(p_bill_id uuid, p_amount text, p_tendered text, p_idem uuid, p_account_id uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$ SELECT app._payment_record(p_bill_id, p_amount, p_tendered, p_idem, NULL, p_account_id) $$;

-- One person's share of a split bill. p_amount NULL = everything that part still owes.
DROP FUNCTION IF EXISTS app.payment_record_part(uuid, text, text, uuid);
CREATE OR REPLACE FUNCTION app.payment_record_part(p_part_id uuid, p_amount text, p_tendered text, p_idem uuid,
                                                   p_account_id uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_part core.bill_split_parts%ROWTYPE; v_due numeric(12,2);
BEGIN
    PERFORM core.assert_permission('payment.record');
    SELECT * INTO v_part FROM core.bill_split_parts WHERE id = p_part_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Part not found' USING ERRCODE = 'DC404'; END IF;
    v_due := v_part.amount - (SELECT coalesce(sum(amount), 0) FROM core.payments WHERE split_part_id = p_part_id AND status = 'completed');
    IF v_due <= 0 AND NOT EXISTS (SELECT 1 FROM core.payments WHERE idempotency_key = p_idem) THEN
        RAISE EXCEPTION '% has already paid', v_part.label USING ERRCODE = 'DC422', HINT = 'part_paid';
    END IF;
    RETURN app._payment_record(v_part.bill_id, coalesce(nullif(trim(p_amount), ''), v_due::text), p_tendered, p_idem, p_part_id, p_account_id);
END $$;

CREATE OR REPLACE FUNCTION app.payment_reverse(p_payment_id uuid, p_reason text)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_p core.payments%ROWTYPE; v_bill core.bills%ROWTYPE;
BEGIN
    PERFORM core.assert_permission('payment.reverse');
    IF p_reason IS NULL OR length(trim(p_reason)) < 3 THEN
        RAISE EXCEPTION 'A reason is required' USING ERRCODE = 'DC400', HINT = 'reason';
    END IF;
    SELECT * INTO v_p FROM core.payments WHERE id = p_payment_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Payment not found' USING ERRCODE = 'DC404'; END IF;
    PERFORM core.assert_branch(v_p.branch_id);
    IF v_p.status <> 'completed' THEN
        RAISE EXCEPTION 'This payment is already reversed' USING ERRCODE = 'DC422', HINT = 'already_reversed';
    END IF;
    SELECT * INTO v_bill FROM core.bills WHERE id = v_p.bill_id FOR UPDATE;
    IF EXISTS (SELECT 1 FROM core.table_sessions WHERE id = v_bill.session_id AND status = 'closed') THEN
        RAISE EXCEPTION 'The table session is closed; record a refund outside DineCore' USING ERRCODE = 'DC422', HINT = 'session_closed';
    END IF;

    UPDATE core.payments SET status = 'reversed' WHERE id = p_payment_id;
    INSERT INTO core.payment_reversals (tenant_id, payment_id, reason, reversed_by)
    VALUES (v_p.tenant_id, p_payment_id, trim(p_reason), core.ctx_user_id());
    UPDATE core.bills SET status = 'open', paid_at = NULL WHERE id = v_bill.id AND status = 'paid';

    PERFORM core.emit('payment.reversed', v_p.branch_id, v_bill.session_id,
                      jsonb_build_object('billId', v_bill.id, 'paymentId', p_payment_id));
    PERFORM core.audit('payment.reversed', 'payment', p_payment_id,
                       jsonb_build_object('reason', trim(p_reason), 'amount', v_p.amount::text), v_p.branch_id);
    RETURN app._bill_doc(v_bill.id);
END $$;

-- -----------------------------------------------------------------------------
-- Close a table session. Never with an outstanding balance.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.session_close(p_session_id uuid)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    v_s        core.table_sessions%ROWTYPE;
    v_subtotal numeric(12,2);
    v_bill     core.bills%ROWTYPE;
BEGIN
    IF NOT core.has_permission('bill.manage') THEN PERFORM core.assert_permission('service.operate'); END IF;
    SELECT * INTO v_s FROM core.table_sessions WHERE id = p_session_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Session not found' USING ERRCODE = 'DC404'; END IF;
    PERFORM core.assert_branch(v_s.branch_id);
    IF v_s.status = 'closed' THEN RETURN; END IF;

    IF EXISTS (SELECT 1 FROM core.orders WHERE session_id = p_session_id
               AND status IN ('awaiting_confirmation', 'pending', 'accepted', 'preparing', 'ready')) THEN
        RAISE EXCEPTION 'Some orders are still in progress' USING ERRCODE = 'DC422', HINT = 'orders_in_progress';
    END IF;

    v_subtotal := app._session_subtotal(p_session_id);
    IF v_subtotal > 0 THEN
        SELECT * INTO v_bill FROM core.bills WHERE session_id = p_session_id AND status <> 'void';
        IF NOT FOUND OR v_bill.status <> 'paid' OR v_bill.subtotal <> v_subtotal THEN
            RAISE EXCEPTION 'This table still has an outstanding balance' USING ERRCODE = 'DC422', HINT = 'outstanding_balance';
        END IF;
    END IF;

    UPDATE core.table_sessions SET status = 'closed', closed_at = now(), closed_by = core.ctx_user_id() WHERE id = p_session_id;
    UPDATE core.session_tables SET released_at = now() WHERE session_id = p_session_id AND released_at IS NULL;   -- merged tables are free again
    UPDATE core.orders SET status = 'completed' WHERE session_id = p_session_id AND status = 'served';
    UPDATE core.service_requests SET status = 'resolved', resolved_at = now(), resolved_by = core.ctx_user_id()
     WHERE session_id = p_session_id AND status <> 'resolved';

    PERFORM core.emit('table.session.closed', v_s.branch_id, v_s.id,
                      jsonb_build_object('sessionId', v_s.id, 'tableId', v_s.table_id));
    PERFORM core.audit('session.closed', 'table_session', p_session_id,
                       jsonb_build_object('subtotal', v_subtotal::text), v_s.branch_id);
END $$;

-- Sessions needing the cashier: bill requested, bill open, or paid but not closed.
CREATE OR REPLACE FUNCTION app.cashier_queue(p_branch_id uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF NOT core.has_permission('payment.record') THEN PERFORM core.assert_permission('bill.manage'); END IF;
    PERFORM core.assert_branch(p_branch_id);
    RETURN coalesce((
        SELECT jsonb_agg(jsonb_build_object(
            'sessionId', s.id, 'tableLabel', t.label, 'status', s.status, 'openedAt', s.opened_at,
            'subtotal', app._session_subtotal(s.id)::text,
            'inProgress', (SELECT count(*) FROM core.orders o WHERE o.session_id = s.id
                            AND o.status IN ('awaiting_confirmation','pending','accepted','preparing','ready')),
            'billRequestedAt', (SELECT min(r.created_at) FROM core.service_requests r
                                WHERE r.session_id = s.id AND r.kind = 'bill' AND r.status <> 'resolved'),
            'bill', (SELECT app._bill_doc(b.id) FROM core.bills b WHERE b.session_id = s.id AND b.status <> 'void'))
            ORDER BY s.status DESC, s.opened_at)
        FROM core.table_sessions s JOIN core.tables t ON t.id = s.table_id
        WHERE s.branch_id = p_branch_id AND s.status <> 'closed'
          -- Only tables with something to settle (a freshly seated, empty table is not cashier business).
          AND (app._session_subtotal(s.id) > 0
               OR EXISTS (SELECT 1 FROM core.service_requests r WHERE r.session_id = s.id AND r.kind = 'bill' AND r.status <> 'resolved'))), '[]');
END $$;

COMMIT;
