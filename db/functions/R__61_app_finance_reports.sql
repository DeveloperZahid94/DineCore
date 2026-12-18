-- =============================================================================
-- app.* finance reports: plain books for the accountant, tax returns and audits.
--   report_pnl            profit & loss: income (excl. tax), expenses by category, month by month
--   report_sales_book     sales by day and branch, payments received, voided bills
--   report_item_sales     quantity and amount per dish, by category (adds up to the bills' subtotal)
--   report_tax            every tax and charge line, month by month, with the registration number
--   report_bill_register  every bill in the period, paid and voided (paged)
--   report_expense_book   expenses by category / supplier / month and the list (filters, paged)
--   report_payroll_book   per employee over up to 12 months (approved payslips, else worked out live)
--   report_cash_book      money in and out per day, by payment method
--
-- One set of accounting rules, so every report agrees with every other:
--   * a sale counts on the branch-local day its bill was PAID. Reversing a payment re-opens the
--     bill, so paid bills are money actually received.
--   * net sales = total − service charges − taxes: right whether menu prices include tax or not
--     (db/functions/R__51). Taxes collected are owed to the government: shown, never income.
--   * an expense counts on its expense date. Salaries become expenses when a payroll is paid and
--     staff advances when given (later pay is reduced by them), so nothing is counted twice.
--   * "all branches" includes closed (archived) ones: past sales stay in the books.
-- Every total is summed here, exactly, never in the browser.
-- Repeatable. Runs as dinecore_exec.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL ROLE dinecore_exec;

-- Branches a finance report covers. Needs p_permission; a given branch must be the caller's.
CREATE OR REPLACE FUNCTION app._finance_branches(p_branch_id uuid, p_permission text) RETURNS uuid[]
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM core.assert_permission(p_permission);
    IF p_branch_id IS NOT NULL THEN
        PERFORM core.assert_branch(p_branch_id);
        RETURN ARRAY[p_branch_id];
    END IF;
    RETURN coalesce((SELECT array_agg(b.id) FROM core.branches b
                      WHERE core.has_permission('branch.all') OR EXISTS (
                            SELECT 1 FROM core.user_branch_assignments a WHERE a.user_id = core.ctx_user_id() AND a.branch_id = b.id)),
                    '{}');
END $$;
REVOKE EXECUTE ON FUNCTION app._finance_branches(uuid, text) FROM dinecore_app;

-- Who and what a printed report is about.
CREATE OR REPLACE FUNCTION app._report_head(p_branches uuid[], p_from date, p_to date) RETURNS jsonb
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT jsonb_build_object(
        'restaurant', t.name, 'currency', t.currency, 'locale', t.locale,
        'taxLabel', t.tax_registration_label, 'taxNumber', t.tax_registration_number,
        'branches', coalesce((SELECT jsonb_agg(b.name ORDER BY b.name) FROM core.branches b WHERE b.id = ANY (p_branches)), '[]'),
        'allBranches', NOT EXISTS (SELECT 1 FROM core.branches b WHERE b.id <> ALL (p_branches)),
        'from', p_from, 'to', p_to, 'generatedAt', now())
      FROM core.tenants t WHERE t.id = core.ctx_tenant_id()
$$;
REVOKE EXECUTE ON FUNCTION app._report_head(uuid[], date, date) FROM dinecore_app;

-- Bills paid in the period (branch-local days). Uses bills_branch_paid_idx per branch.
CREATE OR REPLACE FUNCTION app._paid_bills(p_branches uuid[], p_from date, p_to date)
RETURNS TABLE (id uuid, branch_id uuid, session_id uuid, day date, net numeric, service numeric, tax numeric, total numeric)
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT b.id, b.branch_id, b.session_id, (b.paid_at AT TIME ZONE br.timezone)::date,
           b.total - b.service_charge - b.tax, b.service_charge, b.tax, b.total
      FROM core.branches br
      JOIN core.bills b ON b.branch_id = br.id AND b.status = 'paid'
       AND b.paid_at >= p_from::timestamp AT TIME ZONE br.timezone
       AND b.paid_at <  (p_to + 1)::timestamp AT TIME ZONE br.timezone
     WHERE br.id = ANY (p_branches)
$$;
REVOKE EXECUTE ON FUNCTION app._paid_bills(uuid[], date, date) FROM dinecore_app;

-- Rows per page: a screen asks for a few; an export for everything (up to 50 000).
CREATE OR REPLACE FUNCTION app._page_size(p_limit int) RETURNS int
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$ SELECT least(greatest(coalesce(p_limit, 15), 1), 50000) $$;
REVOKE EXECUTE ON FUNCTION app._page_size(int) FROM dinecore_app;

-- -----------------------------------------------------------------------------
-- Profit & loss.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.report_pnl(p_branch_id uuid, p_from date, p_to date)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_branches uuid[]; v_exp boolean;
BEGIN
    v_branches := app._finance_branches(p_branch_id, 'report.read');
    PERFORM app._check_range(p_from, p_to);
    -- Without the expenses module (or permission) this is an income statement only.
    v_exp := core.has_permission('expense.read');
    RETURN (
        WITH pb AS MATERIALIZED (SELECT * FROM app._paid_bills(v_branches, p_from, p_to)),
        ex AS MATERIALIZED (
            SELECT e.expense_date AS day, e.amount, c.name AS category
              FROM core.expenses e JOIN core.expense_categories c ON c.id = e.category_id
             WHERE v_exp AND e.branch_id = ANY (v_branches) AND e.voided_at IS NULL
               AND e.expense_date BETWEEN p_from AND p_to
        ), inc AS (
            SELECT count(*) AS bills, coalesce(sum(net), 0) AS net, coalesce(sum(service), 0) AS service,
                   coalesce(sum(tax), 0) AS tax, coalesce(sum(total), 0) AS total FROM pb
        ), spent AS (
            SELECT coalesce(sum(amount), 0) AS total FROM ex
        ), mi AS (
            SELECT date_trunc('month', day)::date AS month, sum(net + service) AS income FROM pb GROUP BY 1
        ), me AS (
            SELECT date_trunc('month', day)::date AS month, sum(amount) AS spent FROM ex GROUP BY 1
        ), mon AS (
            SELECT m::date AS month, coalesce(mi.income, 0) AS income, coalesce(me.spent, 0) AS spent
              FROM generate_series(date_trunc('month', p_from), p_to, interval '1 month') m
              LEFT JOIN mi ON mi.month = m::date LEFT JOIN me ON me.month = m::date
        )
        SELECT jsonb_build_object(
            'head', app._report_head(v_branches, p_from, p_to),
            'expensesIncluded', v_exp,
            'income', (SELECT jsonb_build_object('bills', bills, 'netSales', net::text, 'serviceCharges', service::text,
                                                 'total', (net + service)::text, 'taxCollected', tax::text,
                                                 'grossReceipts', total::text) FROM inc),
            'expenses', CASE WHEN v_exp THEN jsonb_build_object(
                'total', (SELECT total FROM spent)::text,
                'byCategory', coalesce((SELECT jsonb_agg(jsonb_build_object('name', category, 'count', n, 'amount', amount::text)
                                                ORDER BY amount DESC, category)
                                          FROM (SELECT category, count(*) AS n, sum(amount) AS amount FROM ex GROUP BY 1) c), '[]')) END,
            'netProfit', CASE WHEN v_exp THEN ((SELECT net + service FROM inc) - (SELECT total FROM spent))::text END,
            'months', coalesce((SELECT jsonb_agg(jsonb_build_object('month', month, 'income', income::text,
                                         'expenses', CASE WHEN v_exp THEN spent::text END,
                                         'profit', CASE WHEN v_exp THEN (income - spent)::text END) ORDER BY month) FROM mon), '[]'),
            -- Approved but not paid yet: a cost of the period that is not an expense yet.
            'salariesNotPaid', CASE WHEN v_exp THEN
                (SELECT coalesce(sum(s.net), 0) FROM core.pay_runs r JOIN core.pay_slips s ON s.run_id = r.id
                  WHERE r.branch_id = ANY (v_branches) AND r.status = 'approved'
                    AND r.period BETWEEN date_trunc('month', p_from)::date AND p_to)::text END)
    );
END $$;

-- -----------------------------------------------------------------------------
-- Sales book.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.report_sales_book(p_branch_id uuid, p_from date, p_to date)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_branches uuid[];
BEGIN
    v_branches := app._finance_branches(p_branch_id, 'report.read');
    PERFORM app._check_range(p_from, p_to);
    RETURN (
        WITH pb AS MATERIALIZED (SELECT * FROM app._paid_bills(v_branches, p_from, p_to)),
        pay AS (
            SELECT p.method,
                   count(*) FILTER (WHERE p.status = 'completed') AS n,
                   coalesce(sum(p.amount) FILTER (WHERE p.status = 'completed'), 0) AS amount,
                   count(*) FILTER (WHERE p.status = 'reversed') AS rn,
                   coalesce(sum(p.amount) FILTER (WHERE p.status = 'reversed'), 0) AS ramount
              FROM core.branches br JOIN core.payments p ON p.branch_id = br.id
               AND p.recorded_at >= p_from::timestamp AT TIME ZONE br.timezone
               AND p.recorded_at <  (p_to + 1)::timestamp AT TIME ZONE br.timezone
             WHERE br.id = ANY (v_branches)
             GROUP BY p.method
        ), vd AS (
            SELECT count(*) AS n, coalesce(sum(b.total), 0) AS amount
              FROM core.branches br JOIN core.bills b ON b.branch_id = br.id AND b.status = 'void'
               AND b.voided_at >= p_from::timestamp AT TIME ZONE br.timezone
               AND b.voided_at <  (p_to + 1)::timestamp AT TIME ZONE br.timezone
             WHERE br.id = ANY (v_branches)
        )
        SELECT jsonb_build_object(
            'head', app._report_head(v_branches, p_from, p_to),
            'days', coalesce((SELECT jsonb_agg(jsonb_build_object('day', day, 'bills', n, 'netSales', net::text,
                                      'serviceCharges', service::text, 'tax', tax::text, 'total', total::text) ORDER BY day)
                               FROM (SELECT day, count(*) AS n, sum(net) AS net, sum(service) AS service, sum(tax) AS tax,
                                            sum(total) AS total FROM pb GROUP BY day) d), '[]'),
            'totals', (SELECT jsonb_build_object('bills', count(*), 'netSales', coalesce(sum(net), 0)::text,
                                                 'serviceCharges', coalesce(sum(service), 0)::text, 'tax', coalesce(sum(tax), 0)::text,
                                                 'total', coalesce(sum(total), 0)::text,
                                                 'averageBill', CASE WHEN count(*) > 0 THEN round(sum(total) / count(*), 2)::text END,
                                                 'days', count(DISTINCT day)) FROM pb),
            'byBranch', coalesce((SELECT jsonb_agg(jsonb_build_object('branch', br.name, 'bills', x.n, 'netSales', x.net::text,
                                          'serviceCharges', x.service::text, 'tax', x.tax::text, 'total', x.total::text)
                                          ORDER BY x.total DESC, br.name)
                                   FROM (SELECT branch_id, count(*) AS n, sum(net) AS net, sum(service) AS service, sum(tax) AS tax,
                                                sum(total) AS total FROM pb GROUP BY branch_id) x
                                   JOIN core.branches br ON br.id = x.branch_id), '[]'),
            'payments', coalesce((SELECT jsonb_agg(jsonb_build_object('method', method, 'count', n, 'amount', amount::text,
                                          'reversedCount', rn, 'reversedAmount', ramount::text) ORDER BY method) FROM pay), '[]'),
            'voided', (SELECT jsonb_build_object('count', n, 'amount', amount::text) FROM vd))
    );
END $$;

-- -----------------------------------------------------------------------------
-- Item sales: what each paid table ordered (not cancelled), per dish and category.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.report_item_sales(p_branch_id uuid, p_from date, p_to date)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_branches uuid[];
BEGIN
    v_branches := app._finance_branches(p_branch_id, 'report.read');
    PERFORM app._check_range(p_from, p_to);
    RETURN (
        WITH pb AS MATERIALIZED (SELECT session_id FROM app._paid_bills(v_branches, p_from, p_to)),
        it AS MATERIALIZED (
            SELECT oi.menu_item_id, max(oi.name) AS name, sum(oi.quantity) AS qty, sum(oi.line_total) AS amount,
                   count(DISTINCT o.session_id) AS bills
              FROM pb JOIN core.orders o ON o.session_id = pb.session_id AND o.status <> 'cancelled'
              JOIN core.order_items oi ON oi.order_id = o.id AND oi.status <> 'cancelled'
             GROUP BY oi.menu_item_id
        ), rows AS (
            SELECT coalesce(c.name, 'Other') AS category, coalesce(c.sort_order, 2147483647) AS cat_order,
                   it.name, it.qty, it.amount, it.bills
              FROM it LEFT JOIN core.menu_items mi ON mi.id = it.menu_item_id
              LEFT JOIN core.menu_categories c ON c.id = mi.category_id
        ), tot AS (SELECT coalesce(sum(qty), 0) AS all_qty, coalesce(sum(amount), 0) AS all_amount FROM rows)
        SELECT jsonb_build_object(
            'head', app._report_head(v_branches, p_from, p_to),
            'items', coalesce((SELECT jsonb_agg(jsonb_build_object('category', category, 'name', name, 'quantity', qty,
                                       'amount', amount::text, 'bills', bills,
                                       'share', CASE WHEN all_amount > 0 THEN round(amount * 100 / all_amount, 1) END)
                                       ORDER BY cat_order, category, amount DESC, name) FROM rows, tot), '[]'),
            'categories', coalesce((SELECT jsonb_agg(jsonb_build_object('category', category, 'dishes', n, 'quantity', qty,
                                            'amount', amount::text,
                                            'share', CASE WHEN all_amount > 0 THEN round(amount * 100 / all_amount, 1) END)
                                            ORDER BY amount DESC, category)
                                     FROM (SELECT category, count(*) AS n, sum(qty) AS qty, sum(amount) AS amount FROM rows GROUP BY 1) c, tot), '[]'),
            'totals', (SELECT jsonb_build_object('dishes', (SELECT count(*) FROM rows), 'quantity', all_qty, 'amount', all_amount::text) FROM tot))
    );
END $$;

-- -----------------------------------------------------------------------------
-- Tax: what each tax and charge line collected, as printed on the bills.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.report_tax(p_branch_id uuid, p_from date, p_to date)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_branches uuid[];
BEGIN
    v_branches := app._finance_branches(p_branch_id, 'report.read');
    PERFORM app._check_range(p_from, p_to);
    RETURN (
        WITH pb AS MATERIALIZED (SELECT * FROM app._paid_bills(v_branches, p_from, p_to)),
        -- One row per month and line (a bill carries each line once): the rest works on a handful of rows.
        ch AS MATERIALIZED (
            SELECT date_trunc('month', pb.day)::date AS month, c.kind, c.name,
                   c.name || ' ' || rtrim(rtrim(c.rate::text, '0'), '.') || '%' AS label, c.rate,
                   bool_or(c.included) AS included, count(*) AS bills, sum(c.amount) AS amount
              FROM pb JOIN core.bill_charges c ON c.bill_id = pb.id
             GROUP BY 1, 2, 3, 4, 5
        ), mon AS (
            SELECT date_trunc('month', day)::date AS month, count(*) AS n, sum(net) AS net, sum(service) AS service,
                   sum(tax) AS tax, sum(total) AS total FROM pb GROUP BY 1
        )
        SELECT jsonb_build_object(
            'head', app._report_head(v_branches, p_from, p_to),
            'lines', coalesce((SELECT jsonb_agg(jsonb_build_object('kind', kind, 'name', name, 'label', label, 'rate', rate::text,
                                       'included', included, 'bills', n, 'amount', amount::text) ORDER BY kind DESC, name, rate)
                               FROM (SELECT kind, name, label, rate, bool_or(included) AS included, sum(bills) AS n,
                                            sum(amount) AS amount FROM ch GROUP BY kind, name, label, rate) l), '[]'),
            'months', coalesce((SELECT jsonb_agg(jsonb_build_object('month', mon.month, 'bills', mon.n, 'netSales', mon.net::text,
                                        'serviceCharges', mon.service::text, 'tax', mon.tax::text, 'total', mon.total::text,
                                        'byTax', coalesce((SELECT jsonb_object_agg(label, amt::text)
                                                             FROM (SELECT label, sum(amount) AS amt FROM ch
                                                                    WHERE ch.month = mon.month AND kind = 'tax' GROUP BY label) t), '{}'))
                                        ORDER BY mon.month) FROM mon), '[]'),
            'totals', (SELECT jsonb_build_object('bills', count(*), 'netSales', coalesce(sum(net), 0)::text,
                                                 'serviceCharges', coalesce(sum(service), 0)::text, 'tax', coalesce(sum(tax), 0)::text,
                                                 'total', coalesce(sum(total), 0)::text) FROM pb))
    );
END $$;

-- -----------------------------------------------------------------------------
-- Bill register: every bill paid or voided in the period, in order. p_status all | paid | void.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.report_bill_register(p_branch_id uuid, p_from date, p_to date, p_status text,
                                                    p_limit int, p_offset int)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_branches uuid[]; v_status text := coalesce(p_status, 'all');
BEGIN
    v_branches := app._finance_branches(p_branch_id, 'report.read');
    PERFORM app._check_range(p_from, p_to);
    IF v_status NOT IN ('all', 'paid', 'void') THEN
        RAISE EXCEPTION 'Unknown bill status' USING ERRCODE = 'DC400', HINT = 'bad_status';
    END IF;
    RETURN (
        WITH r AS MATERIALIZED (
            SELECT b.id, b.bill_number, b.status, b.paid_at AS at, br.name AS branch, br.timezone, b.session_id,
                   b.total - b.service_charge - b.tax AS net, b.service_charge, b.tax, b.total, NULL::text AS void_reason
              FROM core.branches br JOIN core.bills b ON b.branch_id = br.id AND b.status = 'paid'
               AND b.paid_at >= p_from::timestamp AT TIME ZONE br.timezone AND b.paid_at < (p_to + 1)::timestamp AT TIME ZONE br.timezone
             WHERE br.id = ANY (v_branches) AND v_status IN ('all', 'paid')
            UNION ALL
            SELECT b.id, b.bill_number, b.status, b.voided_at, br.name, br.timezone, b.session_id,
                   b.total - b.service_charge - b.tax, b.service_charge, b.tax, b.total, b.void_reason
              FROM core.branches br JOIN core.bills b ON b.branch_id = br.id AND b.status = 'void'
               AND b.voided_at >= p_from::timestamp AT TIME ZONE br.timezone AND b.voided_at < (p_to + 1)::timestamp AT TIME ZONE br.timezone
             WHERE br.id = ANY (v_branches) AND v_status IN ('all', 'void')
        ), pg AS (
            SELECT * FROM r ORDER BY at, bill_number
             LIMIT app._page_size(p_limit) OFFSET greatest(coalesce(p_offset, 0), 0)
        )
        SELECT jsonb_build_object(
            'head', app._report_head(v_branches, p_from, p_to),
            'total', (SELECT count(*) FROM r),
            'totals', (SELECT jsonb_build_object('paid', count(*) FILTER (WHERE status = 'paid'),
                                                 'voided', count(*) FILTER (WHERE status = 'void'),
                                                 'netSales', coalesce(sum(net) FILTER (WHERE status = 'paid'), 0)::text,
                                                 'serviceCharges', coalesce(sum(service_charge) FILTER (WHERE status = 'paid'), 0)::text,
                                                 'tax', coalesce(sum(tax) FILTER (WHERE status = 'paid'), 0)::text,
                                                 'total', coalesce(sum(total) FILTER (WHERE status = 'paid'), 0)::text,
                                                 'voidedAmount', coalesce(sum(total) FILTER (WHERE status = 'void'), 0)::text) FROM r),
            'items', coalesce((SELECT jsonb_agg(jsonb_build_object(
                                   'number', pg.bill_number, 'status', pg.status, 'at', pg.at,
                                   'day', (pg.at AT TIME ZONE pg.timezone)::date, 'time', to_char(pg.at AT TIME ZONE pg.timezone, 'HH24:MI'),
                                   'branch', pg.branch, 'table', t.label, 'netSales', pg.net::text, 'serviceCharges', pg.service_charge::text,
                                   'tax', pg.tax::text, 'total', pg.total::text, 'voidReason', pg.void_reason) ORDER BY pg.at, pg.bill_number)
                               FROM pg JOIN core.table_sessions s ON s.id = pg.session_id JOIN core.tables t ON t.id = s.table_id), '[]'))
    );
END $$;

-- -----------------------------------------------------------------------------
-- Expense book. p_salaries: all | exclude | only (salaries and staff advances are the
-- "Salaries" category). Amounts by expense date; paid and still due as of now.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.report_expense_book(p_branch_id uuid, p_from date, p_to date, p_category_id uuid,
                                                   p_supplier_id uuid, p_salaries text, p_limit int, p_offset int)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_branches uuid[]; v_sal text := coalesce(p_salaries, 'all');
BEGIN
    v_branches := app._finance_branches(p_branch_id, 'expense.read');
    PERFORM app._check_range(p_from, p_to);
    IF v_sal NOT IN ('all', 'exclude', 'only') THEN
        RAISE EXCEPTION 'Unknown salaries filter' USING ERRCODE = 'DC400', HINT = 'bad_filter';
    END IF;
    RETURN (
        WITH ex AS MATERIALIZED (
            SELECT e.id, e.expense_date, e.created_at, e.branch_id, c.name AS category, s.name AS supplier, e.description,
                   e.reference, e.amount, app._expense_paid(e.id) AS paid
              FROM core.expenses e JOIN core.expense_categories c ON c.id = e.category_id
              LEFT JOIN core.suppliers s ON s.id = e.supplier_id
             WHERE e.branch_id = ANY (v_branches) AND e.voided_at IS NULL AND e.expense_date BETWEEN p_from AND p_to
               AND (p_category_id IS NULL OR e.category_id = p_category_id)
               AND (p_supplier_id IS NULL OR e.supplier_id = p_supplier_id)
               AND (v_sal = 'all' OR (lower(c.name) = 'salaries') = (v_sal = 'only'))
        ), pg AS (
            SELECT * FROM ex ORDER BY expense_date, created_at
             LIMIT app._page_size(p_limit) OFFSET greatest(coalesce(p_offset, 0), 0)
        )
        SELECT jsonb_build_object(
            'head', app._report_head(v_branches, p_from, p_to),
            'total', (SELECT count(*) FROM ex),
            'totals', (SELECT jsonb_build_object('count', count(*), 'amount', coalesce(sum(amount), 0)::text,
                                                 'paid', coalesce(sum(paid), 0)::text, 'due', coalesce(sum(amount - paid), 0)::text) FROM ex),
            'byCategory', coalesce((SELECT jsonb_agg(jsonb_build_object('name', category, 'count', n, 'amount', amount::text,
                                            'paid', paid::text, 'due', (amount - paid)::text) ORDER BY amount DESC, category)
                                     FROM (SELECT category, count(*) AS n, sum(amount) AS amount, sum(paid) AS paid FROM ex GROUP BY 1) c), '[]'),
            'bySupplier', coalesce((SELECT jsonb_agg(jsonb_build_object('name', supplier, 'count', n, 'amount', amount::text,
                                            'paid', paid::text, 'due', (amount - paid)::text) ORDER BY amount DESC, supplier NULLS LAST)
                                     FROM (SELECT supplier, count(*) AS n, sum(amount) AS amount, sum(paid) AS paid FROM ex GROUP BY 1) s), '[]'),
            'byMonth', coalesce((SELECT jsonb_agg(jsonb_build_object('month', month, 'count', n, 'amount', amount::text) ORDER BY month)
                                  FROM (SELECT date_trunc('month', expense_date)::date AS month, count(*) AS n, sum(amount) AS amount
                                          FROM ex GROUP BY 1) m), '[]'),
            'items', coalesce((SELECT jsonb_agg(jsonb_build_object(
                                   'date', pg.expense_date, 'branch', br.name, 'category', pg.category, 'supplier', pg.supplier,
                                   'description', pg.description, 'reference', pg.reference, 'amount', pg.amount::text,
                                   'paid', pg.paid::text, 'due', (pg.amount - pg.paid)::text) ORDER BY pg.expense_date, pg.created_at)
                               FROM pg JOIN core.branches br ON br.id = pg.branch_id), '[]'))
    );
END $$;

-- -----------------------------------------------------------------------------
-- Payroll book: one branch, whole months (the latest 12 at most). Approved months come from the
-- frozen payslips; others are worked out live, as on the pay sheet, and say so.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.report_payroll_book(p_branch_id uuid, p_from date, p_to date)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_first date; v_last date; v_cur date; m date; r core.pay_runs; v_rows jsonb := '[]';
BEGIN
    PERFORM core.assert_permission('payroll.manage');
    IF p_branch_id IS NULL THEN
        RAISE EXCEPTION 'Choose a branch: payroll is per branch' USING ERRCODE = 'DC400', HINT = 'branch_needed';
    END IF;
    PERFORM core.assert_branch(p_branch_id);
    v_cur := date_trunc('month', app._branch_today(p_branch_id))::date;
    IF p_from IS NULL OR p_to IS NULL OR p_to < p_from THEN
        RAISE EXCEPTION 'Choose a start date on or before the end date' USING ERRCODE = 'DC400', HINT = 'range';
    END IF;
    v_last := least(date_trunc('month', p_to)::date, v_cur);
    -- At most 12 months: "last 365 days" touches 13, so the oldest is left out (the header says which).
    v_first := greatest(date_trunc('month', p_from)::date, (v_last - interval '11 months')::date);
    IF v_last < v_first THEN
        RAISE EXCEPTION 'Choose months that have started' USING ERRCODE = 'DC400', HINT = 'range';
    END IF;

    m := v_first;
    WHILE m <= v_last LOOP
        SELECT * INTO r FROM core.pay_runs WHERE branch_id = p_branch_id AND period = m;
        IF r.id IS NOT NULL THEN
            v_rows := v_rows || coalesce((SELECT jsonb_agg(jsonb_build_object(
                'userId', s.user_id, 'month', m, 'status', r.status, 'payType', s.pay_type, 'days', s.days, 'hours', s.hours,
                'overtimeHours', s.overtime_hours, 'basic', s.base_pay, 'overtime', s.overtime_pay, 'commission', s.commission,
                'ratingBonus', s.rating_bonus, 'bonuses', s.bonuses, 'leavePay', s.leave_pay,
                'deductions', s.deductions + s.leave_deduction, 'advances', s.advances, 'gross', s.gross, 'net', s.net,
                'paid', CASE WHEN r.status = 'paid' THEN s.net ELSE 0 END))
                FROM core.pay_slips s WHERE s.run_id = r.id), '[]');
        ELSE
            v_rows := v_rows || coalesce((SELECT jsonb_agg(jsonb_build_object(
                'userId', sp.user_id, 'month', m, 'status', 'estimate', 'payType', c->>'payType', 'days', (c->>'days')::int,
                'hours', (c->>'hours')::numeric, 'overtimeHours', (c->>'overtimeHours')::numeric,
                'basic', (c->>'basePay')::numeric, 'overtime', (c->>'overtimePay')::numeric, 'commission', (c->>'commission')::numeric,
                'ratingBonus', (c->>'ratingBonus')::numeric, 'bonuses', (c->>'bonuses')::numeric, 'leavePay', (c->>'leavePay')::numeric,
                'deductions', (c->>'deductions')::numeric + (c->>'leaveDeduction')::numeric, 'advances', (c->>'advances')::numeric,
                'gross', (c->>'gross')::numeric, 'net', (c->>'net')::numeric, 'paid', 0))
                FROM core.staff_pay sp JOIN core.users u ON u.id = sp.user_id
                CROSS JOIN LATERAL app._pay_calc(sp.user_id, m) c
               WHERE sp.branch_id = p_branch_id AND u.archived_at IS NULL), '[]');
        END IF;
        m := (m + interval '1 month')::date;
    END LOOP;

    RETURN (
        WITH x AS MATERIALIZED (
            SELECT * FROM jsonb_to_recordset(v_rows) AS x(
                "userId" uuid, month date, status text, "payType" text, days int, hours numeric, "overtimeHours" numeric,
                basic numeric, overtime numeric, commission numeric, "ratingBonus" numeric, bonuses numeric, "leavePay" numeric,
                deductions numeric, advances numeric, gross numeric, net numeric, paid numeric)
        ), sums AS (
            SELECT count(*) AS months, sum(days) AS days, sum(hours) AS hours, sum("overtimeHours") AS ot, sum(basic) AS basic,
                   sum(overtime) AS overtime, sum(commission + "ratingBonus" + bonuses + "leavePay") AS extras,
                   sum(commission) AS commission, sum("ratingBonus") AS rating, sum(bonuses) AS bonuses, sum("leavePay") AS leave_pay,
                   sum(deductions) AS deductions, sum(advances) AS advances, sum(gross) AS gross, sum(net) AS net, sum(paid) AS paid
              FROM x
        )
        SELECT jsonb_build_object(
            'head', app._report_head(ARRAY[p_branch_id], v_first, (v_last + interval '1 month - 1 day')::date),
            'months', coalesce((SELECT jsonb_agg(jsonb_build_object('month', month, 'label', app._month_label(month), 'status', status,
                                        'people', n, 'gross', gross::text, 'deductions', deductions::text, 'advances', advances::text,
                                        'net', net::text, 'paid', paid::text) ORDER BY month)
                                 FROM (SELECT month, min(status) AS status, count(*) AS n, sum(gross) AS gross, sum(deductions) AS deductions,
                                              sum(advances) AS advances, sum(net) AS net, sum(paid) AS paid FROM x GROUP BY month) mm), '[]'),
            'people', coalesce((SELECT jsonb_agg(jsonb_build_object(
                                        'userId', p.uid, 'name', u.full_name, 'roleName', ro.name, 'months', p.months, 'days', p.days,
                                        'hours', p.hours, 'overtimeHours', p.ot, 'basic', p.basic::text, 'overtime', p.overtime::text,
                                        'commission', p.commission::text, 'ratingBonus', p.rating::text, 'bonuses', p.bonuses::text,
                                        'leavePay', p.leave_pay::text, 'deductions', p.deductions::text, 'advances', p.advances::text,
                                        'gross', p.gross::text, 'net', p.net::text, 'paid', p.paid::text, 'estimated', p.estimated)
                                        ORDER BY ro.rank, u.full_name)
                                 FROM (SELECT "userId" AS uid, count(*) AS months, sum(days) AS days, sum(hours) AS hours,
                                              sum("overtimeHours") AS ot, sum(basic) AS basic, sum(overtime) AS overtime,
                                              sum(commission) AS commission, sum("ratingBonus") AS rating, sum(bonuses) AS bonuses,
                                              sum("leavePay") AS leave_pay, sum(deductions) AS deductions, sum(advances) AS advances,
                                              sum(gross) AS gross, sum(net) AS net, sum(paid) AS paid, bool_or(status = 'estimate') AS estimated
                                         FROM x GROUP BY "userId") p
                                 JOIN core.users u ON u.id = p.uid JOIN core.roles ro ON ro.code = u.role_code), '[]'),
            'totals', (SELECT jsonb_build_object('people', (SELECT count(DISTINCT "userId") FROM x), 'days', coalesce(days, 0),
                                                 'hours', coalesce(hours, 0), 'overtimeHours', coalesce(ot, 0),
                                                 'basic', coalesce(basic, 0)::text, 'overtime', coalesce(overtime, 0)::text,
                                                 'commission', coalesce(commission, 0)::text, 'ratingBonus', coalesce(rating, 0)::text,
                                                 'bonuses', coalesce(bonuses, 0)::text, 'leavePay', coalesce(leave_pay, 0)::text,
                                                 'deductions', coalesce(deductions, 0)::text, 'advances', coalesce(advances, 0)::text,
                                                 'gross', coalesce(gross, 0)::text, 'net', coalesce(net, 0)::text, 'paid', coalesce(paid, 0)::text)
                         FROM sums))
    );
END $$;

-- -----------------------------------------------------------------------------
-- Cash book: money received from guests and paid out for expenses, per day and method.
-- Paying a bill from a supplier advance moves no money, so it is left out.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.report_cash_book(p_branch_id uuid, p_from date, p_to date)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_branches uuid[]; v_exp boolean;
BEGIN
    v_branches := app._finance_branches(p_branch_id, 'report.read');
    PERFORM app._check_range(p_from, p_to);
    v_exp := core.has_permission('expense.read');
    RETURN (
        -- Money grouped once per day, direction and method; everything below reads these few rows.
        WITH mv AS MATERIALIZED (
            SELECT day, dir, method, sum(amount) AS amount FROM (
                SELECT (p.recorded_at AT TIME ZONE br.timezone)::date AS day, 'in' AS dir, p.method, p.amount
                  FROM core.branches br JOIN core.payments p ON p.branch_id = br.id AND p.status = 'completed'
                   AND p.recorded_at >= p_from::timestamp AT TIME ZONE br.timezone AND p.recorded_at < (p_to + 1)::timestamp AT TIME ZONE br.timezone
                 WHERE br.id = ANY (v_branches)
                UNION ALL
                SELECT p.paid_on, 'out', p.method, p.amount
                  FROM core.expense_payments p
                 WHERE v_exp AND p.branch_id = ANY (v_branches) AND p.voided_at IS NULL AND p.method <> 'advance'
                   AND p.paid_on BETWEEN p_from AND p_to) x
             GROUP BY 1, 2, 3
        ), d AS (
            SELECT day, coalesce(sum(amount) FILTER (WHERE dir = 'in'), 0) AS inflow,
                   coalesce(sum(amount) FILTER (WHERE dir = 'out'), 0) AS outflow,
                   coalesce(sum(amount) FILTER (WHERE dir = 'in' AND method = 'cash'), 0)
                     - coalesce(sum(amount) FILTER (WHERE dir = 'out' AND method = 'cash'), 0) AS cash_net,
                   jsonb_object_agg(method, amount::text) FILTER (WHERE dir = 'in') AS in_by,
                   jsonb_object_agg(method, amount::text) FILTER (WHERE dir = 'out') AS out_by
              FROM mv GROUP BY day
        ), m AS (
            SELECT dir, method, sum(amount) AS amount FROM mv GROUP BY 1, 2
        )
        SELECT jsonb_build_object(
            'head', app._report_head(v_branches, p_from, p_to),
            'expensesIncluded', v_exp,
            'methodsIn', coalesce((SELECT jsonb_agg(method ORDER BY method) FROM m WHERE dir = 'in'), '[]'),
            'methodsOut', coalesce((SELECT jsonb_agg(method ORDER BY method) FROM m WHERE dir = 'out'), '[]'),
            'days', coalesce((SELECT jsonb_agg(jsonb_build_object(
                                  'day', day, 'in', inflow::text, 'out', outflow::text, 'net', (inflow - outflow)::text,
                                  'cashNet', cash_net::text, 'inBy', in_by, 'outBy', out_by) ORDER BY day) FROM d), '[]'),
            'totals', (SELECT jsonb_build_object(
                           'in', coalesce(sum(amount) FILTER (WHERE dir = 'in'), 0)::text,
                           'out', coalesce(sum(amount) FILTER (WHERE dir = 'out'), 0)::text,
                           'net', (coalesce(sum(amount) FILTER (WHERE dir = 'in'), 0) - coalesce(sum(amount) FILTER (WHERE dir = 'out'), 0))::text,
                           'cashNet', (coalesce(sum(amount) FILTER (WHERE dir = 'in' AND method = 'cash'), 0)
                                       - coalesce(sum(amount) FILTER (WHERE dir = 'out' AND method = 'cash'), 0))::text,
                           'inBy', coalesce(jsonb_object_agg(method, amount::text) FILTER (WHERE dir = 'in'), '{}'),
                           'outBy', coalesce(jsonb_object_agg(method, amount::text) FILTER (WHERE dir = 'out'), '{}'))
                         FROM m))
    );
END $$;

COMMIT;
