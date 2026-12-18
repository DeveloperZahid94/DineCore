-- =============================================================================
-- app.* expense tracker: suppliers, expenses (cash / partly paid / on credit),
-- payments, supplier advances, and the expense report.
--   expense.read    see expenses, suppliers and the report
--   expense.manage  add, edit, pay and void expenses; manage suppliers
-- Repeatable. Runs as dinecore_exec.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL ROLE dinecore_exec;

-- ---------------------------------------------------------------- helpers

-- Branches the caller may see expenses for (one branch, or all of theirs).
CREATE OR REPLACE FUNCTION app._expense_branches(p_branch_id uuid) RETURNS uuid[]
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM core.assert_permission('expense.read');
    IF p_branch_id IS NOT NULL THEN
        PERFORM core.assert_branch(p_branch_id);
        RETURN ARRAY[p_branch_id];
    END IF;
    RETURN coalesce((SELECT array_agg(b.id) FROM core.branches b WHERE b.archived_at IS NULL
                     AND (core.has_permission('branch.all') OR EXISTS (
                          SELECT 1 FROM core.user_branch_assignments a WHERE a.user_id = core.ctx_user_id() AND a.branch_id = b.id))),
                    '{}');
END $$;
REVOKE EXECUTE ON FUNCTION app._expense_branches(uuid) FROM dinecore_app;

-- Live (not voided) money paid against one expense.
CREATE OR REPLACE FUNCTION app._expense_paid(p_expense_id uuid) RETURNS numeric
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT coalesce(sum(amount), 0) FROM core.expense_payments
     WHERE expense_id = p_expense_id AND kind = 'payment' AND voided_at IS NULL
$$;
REVOKE EXECUTE ON FUNCTION app._expense_paid(uuid) FROM dinecore_app;

-- Unused advance a branch holds with a supplier: advances given − advance used.
CREATE OR REPLACE FUNCTION app._supplier_advance(p_supplier_id uuid, p_branch_id uuid) RETURNS numeric
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT coalesce(sum(CASE WHEN kind = 'advance' THEN amount ELSE -amount END), 0)
      FROM core.expense_payments
     WHERE supplier_id = p_supplier_id AND branch_id = p_branch_id AND voided_at IS NULL
       AND (kind = 'advance' OR method = 'advance')
$$;
REVOKE EXECUTE ON FUNCTION app._supplier_advance(uuid, uuid) FROM dinecore_app;

-- What a branch still owes a supplier (all live expenses, any date).
CREATE OR REPLACE FUNCTION app._supplier_owed(p_supplier_id uuid, p_branch_id uuid) RETURNS numeric
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT coalesce(sum(e.amount - app._expense_paid(e.id)), 0)
      FROM core.expenses e
     WHERE e.supplier_id = p_supplier_id AND e.voided_at IS NULL
       AND (p_branch_id IS NULL OR e.branch_id = p_branch_id)
$$;
REVOKE EXECUTE ON FUNCTION app._supplier_owed(uuid, uuid) FROM dinecore_app;

CREATE OR REPLACE FUNCTION app._expense_status(p_amount numeric, p_paid numeric, p_voided timestamptz) RETURNS text
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT CASE WHEN p_voided IS NOT NULL THEN 'void' WHEN p_paid >= p_amount THEN 'paid'
                WHEN p_paid > 0 THEN 'partial' ELSE 'unpaid' END
$$;
REVOKE EXECUTE ON FUNCTION app._expense_status(numeric, numeric, timestamptz) FROM dinecore_app;

CREATE OR REPLACE FUNCTION app._branch_today(p_branch_id uuid) RETURNS date
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT (now() AT TIME ZONE coalesce((SELECT timezone FROM core.branches WHERE id = p_branch_id), 'UTC'))::date
$$;
REVOKE EXECUTE ON FUNCTION app._branch_today(uuid) FROM dinecore_app;

-- Find a category by name (case-insensitive), creating it on first use.
CREATE OR REPLACE FUNCTION app._expense_category(p_name text) RETURNS uuid
LANGUAGE plpgsql VOLATILE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_name text := nullif(btrim(regexp_replace(coalesce(p_name, ''), '\s+', ' ', 'g')), ''); v_id uuid;
BEGIN
    IF v_name IS NULL OR length(v_name) > 60 THEN
        RAISE EXCEPTION 'Choose a category (up to 60 characters)' USING ERRCODE = 'DC400', HINT = 'category_required';
    END IF;
    SELECT id INTO v_id FROM core.expense_categories WHERE lower(name) = lower(v_name);
    IF v_id IS NULL THEN
        INSERT INTO core.expense_categories (tenant_id, name) VALUES (core.ctx_tenant_id(), v_name)
        ON CONFLICT (tenant_id, lower(name)) DO NOTHING RETURNING id INTO v_id;
        IF v_id IS NULL THEN SELECT id INTO v_id FROM core.expense_categories WHERE lower(name) = lower(v_name); END IF;
    END IF;
    RETURN v_id;
END $$;
REVOKE EXECUTE ON FUNCTION app._expense_category(text) FROM dinecore_app;

-- A supplier that exists and is not archived (locked when p_lock, so advance
-- balances cannot be spent twice at the same moment).
CREATE OR REPLACE FUNCTION app._supplier_live(p_id uuid, p_lock boolean DEFAULT false) RETURNS core.suppliers
LANGUAGE plpgsql VOLATILE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v core.suppliers;
BEGIN
    IF p_lock THEN SELECT * INTO v FROM core.suppliers WHERE id = p_id FOR UPDATE;
    ELSE SELECT * INTO v FROM core.suppliers WHERE id = p_id; END IF;
    IF v.id IS NULL OR v.archived_at IS NOT NULL THEN
        RAISE EXCEPTION 'Supplier not found' USING ERRCODE = 'DC404', HINT = 'supplier_not_found';
    END IF;
    RETURN v;
END $$;
REVOKE EXECUTE ON FUNCTION app._supplier_live(uuid, boolean) FROM dinecore_app;

CREATE OR REPLACE FUNCTION app._check_expense_day(p_day date, p_branch_id uuid) RETURNS void
LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF p_day IS NULL OR p_day > app._branch_today(p_branch_id) + 1 OR p_day < app._branch_today(p_branch_id) - 3660 THEN
        RAISE EXCEPTION 'Choose a date that is not in the future' USING ERRCODE = 'DC400', HINT = 'bad_date';
    END IF;
END $$;
REVOKE EXECUTE ON FUNCTION app._check_expense_day(date, uuid) FROM dinecore_app;

CREATE OR REPLACE FUNCTION app._expense_money(p_text text, p_field text) RETURNS numeric
LANGUAGE plpgsql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF p_text IS NULL OR btrim(p_text) = '' THEN RETURN 0; END IF;
    IF btrim(p_text) !~ '^\d{1,10}(\.\d{1,2})?$' THEN
        RAISE EXCEPTION 'Enter % like 1250 or 1250.50', p_field USING ERRCODE = 'DC400', HINT = 'bad_amount';
    END IF;
    RETURN btrim(p_text)::numeric(12,2);
END $$;
REVOKE EXECUTE ON FUNCTION app._expense_money(text, text) FROM dinecore_app;

-- Record one payment against an expense (row already locked by the caller).
-- p_method 'advance' = paid from the supplier's advance (no account: no money moves). Otherwise the
-- money leaves p_account_id (NULL: the branch's account of kind p_method, as older apps send).
DROP FUNCTION IF EXISTS app._expense_add_payment(core.expenses, numeric, text, date, text, uuid);
CREATE OR REPLACE FUNCTION app._expense_add_payment(p_e core.expenses, p_amount numeric, p_method text, p_paid_on date,
                                                    p_note text, p_key uuid, p_account_id uuid) RETURNS uuid
LANGUAGE plpgsql VOLATILE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_due numeric; v_id uuid; v_acc core.money_accounts; v_method text := p_method;
BEGIN
    IF p_amount <= 0 THEN
        RAISE EXCEPTION 'Enter an amount above zero' USING ERRCODE = 'DC400', HINT = 'bad_amount';
    END IF;
    IF coalesce(p_method, '') <> 'advance' THEN
        IF p_account_id IS NULL AND (p_method IS NULL OR p_method NOT IN ('cash', 'bank', 'card', 'wallet')) THEN
            RAISE EXCEPTION 'Choose the account it was paid from' USING ERRCODE = 'DC400', HINT = 'bad_method';
        END IF;
        v_acc := app._account_for(p_account_id, p_e.branch_id, p_method);
        v_method := v_acc.kind;
    END IF;
    v_due := p_e.amount - app._expense_paid(p_e.id);
    IF p_amount > v_due THEN
        RAISE EXCEPTION 'That is more than the % still owed', v_due USING ERRCODE = 'DC422', HINT = 'overpaid';
    END IF;
    IF v_method = 'advance' THEN
        IF p_e.supplier_id IS NULL THEN
            RAISE EXCEPTION 'Only expenses from a supplier can be paid from an advance' USING ERRCODE = 'DC422', HINT = 'no_supplier';
        END IF;
        PERFORM app._supplier_live(p_e.supplier_id, true);
        IF app._supplier_advance(p_e.supplier_id, p_e.branch_id) < p_amount THEN
            RAISE EXCEPTION 'The supplier''s advance is only %', app._supplier_advance(p_e.supplier_id, p_e.branch_id)
                USING ERRCODE = 'DC422', HINT = 'advance_short';
        END IF;
    END IF;
    PERFORM app._check_expense_day(p_paid_on, p_e.branch_id);
    INSERT INTO core.expense_payments (tenant_id, branch_id, kind, expense_id, supplier_id, method, account_id, amount, paid_on, note,
                                       idempotency_key, created_by)
    VALUES (p_e.tenant_id, p_e.branch_id, 'payment', p_e.id, p_e.supplier_id, v_method, v_acc.id, p_amount, p_paid_on,
            nullif(btrim(p_note), ''), p_key, core.ctx_user_id())
    RETURNING id INTO v_id;
    RETURN v_id;
END $$;
REVOKE EXECUTE ON FUNCTION app._expense_add_payment(core.expenses, numeric, text, date, text, uuid, uuid) FROM dinecore_app;

-- ---------------------------------------------------------------- read

-- One expense with its payments.
CREATE OR REPLACE FUNCTION app.expense_get(p_id uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE e core.expenses; v_paid numeric;
BEGIN
    PERFORM core.assert_permission('expense.read');
    SELECT * INTO e FROM core.expenses WHERE id = p_id;
    IF e.id IS NULL OR NOT core.can_access_branch(e.branch_id) THEN
        RAISE EXCEPTION 'Expense not found' USING ERRCODE = 'DC404';
    END IF;
    v_paid := app._expense_paid(e.id);
    RETURN jsonb_build_object(
        'id', e.id, 'version', e.version, 'branchId', e.branch_id,
        'branch', (SELECT name FROM core.branches WHERE id = e.branch_id),
        'date', e.expense_date, 'category', (SELECT name FROM core.expense_categories WHERE id = e.category_id),
        'supplierId', e.supplier_id, 'supplier', (SELECT name FROM core.suppliers WHERE id = e.supplier_id),
        'description', e.description, 'reference', e.reference, 'dueDate', e.due_date,
        'amount', e.amount::text, 'paid', v_paid::text, 'due', (e.amount - v_paid)::text,
        'status', app._expense_status(e.amount, v_paid, e.voided_at),
        'overdue', e.voided_at IS NULL AND v_paid < e.amount AND e.due_date < app._branch_today(e.branch_id),
        'advanceAvailable', CASE WHEN e.supplier_id IS NULL THEN '0' ELSE app._supplier_advance(e.supplier_id, e.branch_id)::text END,
        'createdBy', (SELECT full_name FROM core.users WHERE id = e.created_by), 'createdAt', e.created_at,
        'voidedAt', e.voided_at, 'voidReason', e.void_reason,
        'voidedBy', (SELECT full_name FROM core.users WHERE id = e.voided_by),
        'payments', coalesce((SELECT jsonb_agg(jsonb_build_object(
                        'id', p.id, 'amount', p.amount::text, 'method', p.method, 'paidOn', p.paid_on, 'note', p.note,
                        'account', (SELECT name FROM core.money_accounts WHERE id = p.account_id),
                        'by', (SELECT full_name FROM core.users WHERE id = p.created_by), 'at', p.created_at,
                        'voidedAt', p.voided_at, 'voidReason', p.void_reason) ORDER BY p.created_at)
                    FROM core.expense_payments p WHERE p.expense_id = e.id), '[]'));
END $$;

-- Categories in use (with how often), for the picker.
CREATE OR REPLACE FUNCTION app.expense_categories()
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM core.assert_permission('expense.read');
    RETURN coalesce((SELECT jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name, 'uses', n) ORDER BY n DESC, c.name)
                       FROM (SELECT c.id, c.name, (SELECT count(*) FROM core.expenses e WHERE e.category_id = c.id AND e.voided_at IS NULL) AS n
                               FROM core.expense_categories c) c), '[]');
END $$;

-- Expenses for a date range (by expense date), with a summary, filters and paging.
--   p_status  unpaid | partial | paid | void | owed (unpaid + partial) | null = all
CREATE OR REPLACE FUNCTION app.expenses_list(p_branch_id uuid, p_from date, p_to date, p_status text, p_q text,
                                             p_category_id uuid, p_supplier_id uuid, p_limit int, p_offset int)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_branches uuid[]; v_q text := nullif(btrim(p_q), '');
BEGIN
    v_branches := app._expense_branches(p_branch_id);
    PERFORM app._check_range(p_from, p_to);
    p_limit := least(greatest(coalesce(p_limit, 50), 1), 200);
    p_offset := least(greatest(coalesce(p_offset, 0), 0), 100000);
    RETURN (
        WITH f AS (
            SELECT e.*, app._expense_paid(e.id) AS paid, c.name AS category_name, s.name AS supplier_name,
                   br.name AS branch_name, br.timezone
              FROM core.expenses e
              JOIN core.expense_categories c ON c.id = e.category_id
              JOIN core.branches br ON br.id = e.branch_id
              LEFT JOIN core.suppliers s ON s.id = e.supplier_id
             WHERE e.branch_id = ANY (v_branches)
               AND e.expense_date BETWEEN p_from AND p_to
               AND (p_category_id IS NULL OR e.category_id = p_category_id)
               AND (p_supplier_id IS NULL OR e.supplier_id = p_supplier_id)
               AND (v_q IS NULL OR e.description ILIKE '%' || v_q || '%' OR e.reference ILIKE '%' || v_q || '%'
                    OR s.name ILIKE '%' || v_q || '%' OR c.name ILIKE '%' || v_q || '%')
        ), x AS (
            SELECT f.*, app._expense_status(f.amount, f.paid, f.voided_at) AS status FROM f
        ), m AS (
            SELECT * FROM x WHERE p_status IS NULL OR x.status = p_status
                                OR (p_status = 'owed' AND x.status IN ('unpaid', 'partial'))
        )
        SELECT jsonb_build_object(
            'summary', (SELECT jsonb_build_object(
                'count', count(*) FILTER (WHERE status <> 'void'),
                'spent', coalesce(sum(amount) FILTER (WHERE status <> 'void'), 0)::text,
                'paid', coalesce(sum(paid) FILTER (WHERE status <> 'void'), 0)::text,
                'owed', coalesce(sum(amount - paid) FILTER (WHERE status <> 'void'), 0)::text,
                'unpaid', count(*) FILTER (WHERE status = 'unpaid'),
                'partial', count(*) FILTER (WHERE status = 'partial'),
                'paidCount', count(*) FILTER (WHERE status = 'paid'),
                'void', count(*) FILTER (WHERE status = 'void'),
                'overdue', count(*) FILTER (WHERE status IN ('unpaid', 'partial') AND due_date < (now() AT TIME ZONE timezone)::date))
                FROM x),
            'total', (SELECT count(*) FROM m),
            'hasMore', (SELECT count(*) FROM m) > p_offset + p_limit,
            'items', coalesce((SELECT jsonb_agg(jsonb_build_object(
                    'id', id, 'date', expense_date, 'category', category_name, 'supplierId', supplier_id, 'supplier', supplier_name,
                    'description', description, 'reference', reference, 'branch', branch_name,
                    'amount', amount::text, 'paid', paid::text, 'due', (amount - paid)::text, 'status', status,
                    'dueDate', due_date,
                    'overdue', status IN ('unpaid', 'partial') AND due_date < (now() AT TIME ZONE timezone)::date,
                    'createdAt', created_at) ORDER BY expense_date DESC, created_at DESC)
                FROM (SELECT * FROM m ORDER BY expense_date DESC, created_at DESC LIMIT p_limit OFFSET p_offset) pg), '[]'))
    );
END $$;

-- Suppliers with what this branch owes them and the advance it holds.
CREATE OR REPLACE FUNCTION app.suppliers_list(p_branch_id uuid, p_include_archived boolean DEFAULT false)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM core.assert_permission('expense.read');
    PERFORM core.assert_branch(p_branch_id);
    RETURN coalesce((SELECT jsonb_agg(jsonb_build_object(
                'id', s.id, 'name', s.name, 'phone', s.phone, 'note', s.note, 'version', s.version,
                'archived', s.archived_at IS NOT NULL,
                'owed', app._supplier_owed(s.id, p_branch_id)::text,
                'advance', app._supplier_advance(s.id, p_branch_id)::text,
                'openBills', (SELECT count(*) FROM core.expenses e WHERE e.supplier_id = s.id AND e.branch_id = p_branch_id
                               AND e.voided_at IS NULL AND app._expense_paid(e.id) < e.amount),
                'lastActivity', greatest(
                    (SELECT max(e.created_at) FROM core.expenses e WHERE e.supplier_id = s.id AND e.branch_id = p_branch_id),
                    (SELECT max(p.created_at) FROM core.expense_payments p WHERE p.supplier_id = s.id AND p.branch_id = p_branch_id)))
                ORDER BY s.archived_at IS NOT NULL, lower(s.name))
              FROM core.suppliers s WHERE p_include_archived OR s.archived_at IS NULL), '[]');
END $$;

-- A supplier's statement for one branch: bills, payments and advances, newest
-- first, plus the bills still open.
CREATE OR REPLACE FUNCTION app.supplier_ledger(p_supplier_id uuid, p_branch_id uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE s core.suppliers;
BEGIN
    PERFORM core.assert_permission('expense.read');
    PERFORM core.assert_branch(p_branch_id);
    SELECT * INTO s FROM core.suppliers WHERE id = p_supplier_id;
    IF s.id IS NULL THEN RAISE EXCEPTION 'Supplier not found' USING ERRCODE = 'DC404'; END IF;
    RETURN jsonb_build_object(
        'id', s.id, 'name', s.name, 'phone', s.phone, 'note', s.note, 'version', s.version, 'archived', s.archived_at IS NOT NULL,
        'owed', app._supplier_owed(s.id, p_branch_id)::text,
        'advance', app._supplier_advance(s.id, p_branch_id)::text,
        'open', coalesce((SELECT jsonb_agg(jsonb_build_object(
                    'id', e.id, 'date', e.expense_date, 'description', e.description, 'reference', e.reference,
                    'amount', e.amount::text, 'due', (e.amount - app._expense_paid(e.id))::text, 'dueDate', e.due_date)
                    ORDER BY e.expense_date, e.created_at)
                  FROM core.expenses e WHERE e.supplier_id = s.id AND e.branch_id = p_branch_id AND e.voided_at IS NULL
                   AND app._expense_paid(e.id) < e.amount), '[]'),
        'entries', coalesce((SELECT jsonb_agg(x.j ORDER BY x.day DESC, x.at DESC) FROM (
                SELECT * FROM (
                    SELECT e.expense_date AS day, e.created_at AS at, jsonb_build_object(
                        'type', 'bill', 'id', e.id, 'date', e.expense_date, 'amount', e.amount::text,
                        'text', coalesce(e.description, (SELECT name FROM core.expense_categories WHERE id = e.category_id)),
                        'reference', e.reference, 'voided', e.voided_at IS NOT NULL) AS j
                      FROM core.expenses e WHERE e.supplier_id = s.id AND e.branch_id = p_branch_id
                    UNION ALL
                    SELECT p.paid_on, p.created_at, jsonb_build_object(
                        'type', CASE WHEN p.kind = 'advance' THEN 'advance' WHEN p.method = 'advance' THEN 'from_advance' ELSE 'payment' END,
                        'id', p.id, 'expenseId', p.expense_id, 'date', p.paid_on, 'amount', p.amount::text, 'method', p.method,
                        'account', (SELECT name FROM core.money_accounts WHERE id = p.account_id),
                        'text', p.note, 'voided', p.voided_at IS NOT NULL, 'voidReason', p.void_reason)
                      FROM core.expense_payments p WHERE p.supplier_id = s.id AND p.branch_id = p_branch_id
                ) u ORDER BY day DESC, at DESC LIMIT 300) x), '[]'));
END $$;

-- ---------------------------------------------------------------- write

-- Add an expense, paying all, part or none of it now.
--   doc: date, category (name), supplierId, description, reference, amount,
--        dueDate, paidNow (cash/bank/card/wallet amount), method, fromAdvance
-- Unpaid money must be owed to someone, so anything not paid in full needs a supplier.
CREATE OR REPLACE FUNCTION app.expense_create(p_branch_id uuid, p_doc jsonb, p_key uuid)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    v_existing uuid; e core.expenses; v_amount numeric; v_paid numeric; v_adv numeric; v_supplier uuid;
    v_date date; v_method text := coalesce(p_doc->>'method', 'cash');
BEGIN
    PERFORM core.assert_permission('expense.manage');
    PERFORM core.assert_branch(p_branch_id);
    SELECT id INTO v_existing FROM core.expenses WHERE idempotency_key = p_key;
    IF v_existing IS NOT NULL THEN
        RETURN app.expense_get(v_existing) || jsonb_build_object('duplicate', true);
    END IF;

    v_amount := app._expense_money(p_doc->>'amount', 'the amount');
    v_paid := app._expense_money(p_doc->>'paidNow', 'the amount paid');
    v_adv := app._expense_money(p_doc->>'fromAdvance', 'the advance used');
    v_supplier := nullif(p_doc->>'supplierId', '')::uuid;
    v_date := coalesce(nullif(p_doc->>'date', '')::date, app._branch_today(p_branch_id));
    IF v_amount <= 0 THEN RAISE EXCEPTION 'Enter the amount spent' USING ERRCODE = 'DC400', HINT = 'bad_amount'; END IF;
    IF v_paid + v_adv > v_amount THEN
        RAISE EXCEPTION 'Paid now is more than the expense' USING ERRCODE = 'DC422', HINT = 'overpaid';
    END IF;
    IF v_supplier IS NOT NULL THEN PERFORM app._supplier_live(v_supplier); END IF;
    IF v_paid + v_adv < v_amount AND v_supplier IS NULL THEN
        RAISE EXCEPTION 'Choose the supplier you owe the rest to' USING ERRCODE = 'DC422', HINT = 'supplier_required';
    END IF;
    IF v_paid > 0 AND nullif(p_doc->>'accountId', '') IS NULL AND v_method NOT IN ('cash', 'bank', 'card', 'wallet') THEN
        RAISE EXCEPTION 'Choose how it was paid' USING ERRCODE = 'DC400', HINT = 'bad_method';
    END IF;
    PERFORM app._check_expense_day(v_date, p_branch_id);

    BEGIN
        INSERT INTO core.expenses (tenant_id, branch_id, category_id, supplier_id, expense_date, description, reference, amount,
                                   due_date, idempotency_key, created_by)
        VALUES (core.ctx_tenant_id(), p_branch_id, app._expense_category(p_doc->>'category'), v_supplier, v_date,
                nullif(btrim(p_doc->>'description'), ''), nullif(btrim(p_doc->>'reference'), ''), v_amount,
                CASE WHEN v_paid + v_adv < v_amount THEN nullif(p_doc->>'dueDate', '')::date END, p_key, core.ctx_user_id())
        RETURNING * INTO e;
    EXCEPTION WHEN check_violation THEN
        RAISE EXCEPTION 'Description up to 300 characters, reference up to 60' USING ERRCODE = 'DC400', HINT = 'too_long';
    END;
    IF v_adv > 0 THEN PERFORM app._expense_add_payment(e, v_adv, 'advance', v_date, 'Adjusted from advance', uuidv7(), NULL); END IF;
    IF v_paid > 0 THEN
        PERFORM app._expense_add_payment(e, v_paid, v_method, v_date, NULL, uuidv7(), nullif(p_doc->>'accountId', '')::uuid);
    END IF;

    PERFORM core.audit('expense.created', 'expense', e.id, jsonb_build_object(
        'amount', v_amount::text, 'paidNow', v_paid::text, 'fromAdvance', v_adv::text, 'method', v_method, 'accountId', p_doc->>'accountId',
        'category', p_doc->>'category', 'supplierId', v_supplier), p_branch_id);
    RETURN app.expense_get(e.id) || jsonb_build_object('duplicate', false);
END $$;

-- Change an expense's details. The amount cannot drop below what is already
-- paid, and the supplier cannot change once their advance was used on it.
CREATE OR REPLACE FUNCTION app.expense_update(p_id uuid, p_version int, p_doc jsonb)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE e core.expenses; v_amount numeric; v_paid numeric; v_supplier uuid; v_date date; v_version int;
BEGIN
    PERFORM core.assert_permission('expense.manage');
    SELECT * INTO e FROM core.expenses WHERE id = p_id FOR UPDATE;
    IF e.id IS NULL THEN RAISE EXCEPTION 'Expense not found' USING ERRCODE = 'DC404'; END IF;
    PERFORM core.assert_branch(e.branch_id);
    IF e.voided_at IS NOT NULL THEN
        RAISE EXCEPTION 'This expense was voided' USING ERRCODE = 'DC422', HINT = 'expense_void';
    END IF;
    v_amount := app._expense_money(p_doc->>'amount', 'the amount');
    v_paid := app._expense_paid(e.id);
    v_supplier := nullif(p_doc->>'supplierId', '')::uuid;
    v_date := coalesce(nullif(p_doc->>'date', '')::date, e.expense_date);
    IF v_amount <= 0 THEN RAISE EXCEPTION 'Enter the amount spent' USING ERRCODE = 'DC400', HINT = 'bad_amount'; END IF;
    IF v_amount < v_paid THEN
        RAISE EXCEPTION 'The amount cannot be less than the % already paid', v_paid USING ERRCODE = 'DC422', HINT = 'below_paid';
    END IF;
    IF v_supplier IS DISTINCT FROM e.supplier_id THEN
        IF v_supplier IS NOT NULL THEN PERFORM app._supplier_live(v_supplier); END IF;
        IF EXISTS (SELECT 1 FROM core.expense_payments WHERE expense_id = e.id AND voided_at IS NULL) THEN
            RAISE EXCEPTION 'Void its payments before changing the supplier' USING ERRCODE = 'DC422', HINT = 'supplier_locked';
        END IF;
    END IF;
    IF v_paid < v_amount AND v_supplier IS NULL THEN
        RAISE EXCEPTION 'Choose the supplier you owe the rest to' USING ERRCODE = 'DC422', HINT = 'supplier_required';
    END IF;
    PERFORM app._check_expense_day(v_date, e.branch_id);
    BEGIN
        UPDATE core.expenses SET expense_date = v_date, category_id = app._expense_category(p_doc->>'category'),
               supplier_id = v_supplier, description = nullif(btrim(p_doc->>'description'), ''),
               reference = nullif(btrim(p_doc->>'reference'), ''), amount = v_amount,
               due_date = nullif(p_doc->>'dueDate', '')::date
         WHERE id = p_id AND version = p_version RETURNING version INTO v_version;
    EXCEPTION WHEN check_violation THEN
        RAISE EXCEPTION 'Description up to 300 characters, reference up to 60' USING ERRCODE = 'DC400', HINT = 'too_long';
    END;
    IF v_version IS NULL THEN
        RAISE EXCEPTION 'This expense was changed by someone else. Reload and try again.' USING ERRCODE = 'DC409', HINT = 'version_conflict';
    END IF;
    PERFORM core.audit('expense.updated', 'expense', e.id, jsonb_build_object(
        'amount', jsonb_build_object('from', e.amount::text, 'to', v_amount::text),
        'supplierId', v_supplier, 'category', p_doc->>'category'), e.branch_id);
    RETURN app.expense_get(e.id);
END $$;

-- Pay (part of) what is owed on one expense. Method 'advance' takes it from
-- the supplier's advance. Repeating the same key does nothing.
DROP FUNCTION IF EXISTS app.expense_pay(uuid, text, text, date, text, uuid);
CREATE OR REPLACE FUNCTION app.expense_pay(p_id uuid, p_amount text, p_method text, p_paid_on date, p_note text, p_key uuid,
                                           p_account_id uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE e core.expenses; v_amount numeric; v_pid uuid;
BEGIN
    PERFORM core.assert_permission('expense.manage');
    SELECT * INTO e FROM core.expenses WHERE id = p_id FOR UPDATE;
    IF e.id IS NULL THEN RAISE EXCEPTION 'Expense not found' USING ERRCODE = 'DC404'; END IF;
    PERFORM core.assert_branch(e.branch_id);
    IF EXISTS (SELECT 1 FROM core.expense_payments WHERE idempotency_key = p_key) THEN
        RETURN app.expense_get(e.id) || jsonb_build_object('duplicate', true);
    END IF;
    IF e.voided_at IS NOT NULL THEN
        RAISE EXCEPTION 'This expense was voided' USING ERRCODE = 'DC422', HINT = 'expense_void';
    END IF;
    v_amount := app._expense_money(p_amount, 'the amount');
    v_pid := app._expense_add_payment(e, v_amount, p_method, coalesce(p_paid_on, app._branch_today(e.branch_id)), p_note, p_key, p_account_id);
    PERFORM core.audit('expense.paid', 'expense', e.id,
        jsonb_build_object('paymentId', v_pid, 'amount', v_amount::text, 'method', p_method,
                           'account', (SELECT a.name FROM core.expense_payments x JOIN core.money_accounts a ON a.id = x.account_id WHERE x.id = v_pid)), e.branch_id);
    RETURN app.expense_get(e.id) || jsonb_build_object('duplicate', false);
END $$;

-- Give a supplier money ahead of their bills.
DROP FUNCTION IF EXISTS app.supplier_advance(uuid, uuid, text, text, date, text, uuid);
CREATE OR REPLACE FUNCTION app.supplier_advance(p_branch_id uuid, p_supplier_id uuid, p_amount text, p_method text,
                                                p_paid_on date, p_note text, p_key uuid, p_account_id uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_amount numeric; v_id uuid; v_day date; v_acc core.money_accounts;
BEGIN
    PERFORM core.assert_permission('expense.manage');
    PERFORM core.assert_branch(p_branch_id);
    PERFORM app._supplier_live(p_supplier_id, true);
    IF NOT EXISTS (SELECT 1 FROM core.expense_payments WHERE idempotency_key = p_key) THEN
        v_amount := app._expense_money(p_amount, 'the advance');
        IF v_amount <= 0 THEN RAISE EXCEPTION 'Enter an amount above zero' USING ERRCODE = 'DC400', HINT = 'bad_amount'; END IF;
        IF p_account_id IS NULL AND (p_method IS NULL OR p_method NOT IN ('cash', 'bank', 'card', 'wallet')) THEN
            RAISE EXCEPTION 'Choose the account it was paid from' USING ERRCODE = 'DC400', HINT = 'bad_method';
        END IF;
        v_acc := app._account_for(p_account_id, p_branch_id, p_method);
        v_day := coalesce(p_paid_on, app._branch_today(p_branch_id));
        PERFORM app._check_expense_day(v_day, p_branch_id);
        INSERT INTO core.expense_payments (tenant_id, branch_id, kind, supplier_id, method, account_id, amount, paid_on, note, idempotency_key, created_by)
        VALUES (core.ctx_tenant_id(), p_branch_id, 'advance', p_supplier_id, v_acc.kind, v_acc.id, v_amount, v_day,
                nullif(btrim(p_note), ''), p_key, core.ctx_user_id())
        RETURNING id INTO v_id;
        PERFORM core.audit('supplier.advance', 'supplier', p_supplier_id,
            jsonb_build_object('paymentId', v_id, 'amount', v_amount::text, 'method', v_acc.kind, 'account', v_acc.name), p_branch_id);
    END IF;
    RETURN app.supplier_ledger(p_supplier_id, p_branch_id);
END $$;

-- Void a payment or an advance (a mistake). An advance can only be voided
-- while that much of it is still unused.
CREATE OR REPLACE FUNCTION app.expense_payment_void(p_payment_id uuid, p_reason text)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE p core.expense_payments;
BEGIN
    PERFORM core.assert_permission('expense.manage');
    SELECT * INTO p FROM core.expense_payments WHERE id = p_payment_id;
    IF p.id IS NULL THEN RAISE EXCEPTION 'Payment not found' USING ERRCODE = 'DC404'; END IF;
    PERFORM core.assert_branch(p.branch_id);
    IF length(btrim(coalesce(p_reason, ''))) < 3 THEN
        RAISE EXCEPTION 'Give a short reason' USING ERRCODE = 'DC400', HINT = 'reason_required';
    END IF;
    IF p.voided_at IS NOT NULL THEN RETURN; END IF;
    IF p.kind = 'advance' THEN
        PERFORM 1 FROM core.suppliers WHERE id = p.supplier_id FOR UPDATE;
        IF app._supplier_advance(p.supplier_id, p.branch_id) < p.amount THEN
            RAISE EXCEPTION 'Part of this advance is already used. Void those payments first.'
                USING ERRCODE = 'DC422', HINT = 'advance_in_use';
        END IF;
    END IF;
    UPDATE core.expense_payments SET voided_at = now(), voided_by = core.ctx_user_id(), void_reason = btrim(p_reason)
     WHERE id = p.id;
    PERFORM core.audit(CASE WHEN p.kind = 'advance' THEN 'supplier.advance_voided' ELSE 'expense.payment_voided' END,
        CASE WHEN p.kind = 'advance' THEN 'supplier' ELSE 'expense' END, coalesce(p.expense_id, p.supplier_id),
        jsonb_build_object('paymentId', p.id, 'amount', p.amount::text, 'method', p.method, 'reason', btrim(p_reason)), p.branch_id);
END $$;

-- Void an expense entered by mistake. Its payments are voided with it (money
-- taken from an advance goes back to the advance).
CREATE OR REPLACE FUNCTION app.expense_void(p_id uuid, p_reason text)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE e core.expenses;
BEGIN
    PERFORM core.assert_permission('expense.manage');
    SELECT * INTO e FROM core.expenses WHERE id = p_id FOR UPDATE;
    IF e.id IS NULL THEN RAISE EXCEPTION 'Expense not found' USING ERRCODE = 'DC404'; END IF;
    PERFORM core.assert_branch(e.branch_id);
    IF length(btrim(coalesce(p_reason, ''))) < 3 THEN
        RAISE EXCEPTION 'Give a short reason' USING ERRCODE = 'DC400', HINT = 'reason_required';
    END IF;
    IF e.voided_at IS NOT NULL THEN RETURN; END IF;
    UPDATE core.expense_payments SET voided_at = now(), voided_by = core.ctx_user_id(), void_reason = 'Expense voided: ' || btrim(p_reason)
     WHERE expense_id = e.id AND voided_at IS NULL;
    UPDATE core.expenses SET voided_at = now(), voided_by = core.ctx_user_id(), void_reason = btrim(p_reason)
     WHERE id = e.id;
    PERFORM core.audit('expense.voided', 'expense', e.id,
        jsonb_build_object('amount', e.amount::text, 'reason', btrim(p_reason)), e.branch_id);
END $$;

-- Add or edit a supplier (p_id null = new).
CREATE OR REPLACE FUNCTION app.supplier_save(p_id uuid, p_version int, p_name text, p_phone text, p_note text)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_id uuid; v_version int; v_name text := btrim(regexp_replace(coalesce(p_name, ''), '\s+', ' ', 'g'));
BEGIN
    PERFORM core.assert_permission('expense.manage');
    IF v_name = '' THEN RAISE EXCEPTION 'Enter the supplier''s name' USING ERRCODE = 'DC400', HINT = 'name_required'; END IF;
    BEGIN
        IF p_id IS NULL THEN
            INSERT INTO core.suppliers (tenant_id, name, phone, note)
            VALUES (core.ctx_tenant_id(), v_name, nullif(btrim(p_phone), ''), nullif(btrim(p_note), ''))
            RETURNING id, version INTO v_id, v_version;
            PERFORM core.audit('supplier.created', 'supplier', v_id, jsonb_build_object('name', v_name));
        ELSE
            UPDATE core.suppliers SET name = v_name, phone = nullif(btrim(p_phone), ''), note = nullif(btrim(p_note), '')
             WHERE id = p_id AND version = p_version AND archived_at IS NULL
            RETURNING id, version INTO v_id, v_version;
            IF v_id IS NULL THEN
                IF NOT EXISTS (SELECT 1 FROM core.suppliers WHERE id = p_id AND archived_at IS NULL) THEN
                    RAISE EXCEPTION 'Supplier not found' USING ERRCODE = 'DC404';
                END IF;
                RAISE EXCEPTION 'This supplier was changed by someone else. Reload and try again.'
                    USING ERRCODE = 'DC409', HINT = 'version_conflict';
            END IF;
            PERFORM core.audit('supplier.updated', 'supplier', v_id, jsonb_build_object('name', v_name));
        END IF;
    EXCEPTION
        WHEN unique_violation THEN
            RAISE EXCEPTION 'A supplier named "%" already exists', v_name USING ERRCODE = 'DC409', HINT = 'name_taken';
        WHEN check_violation THEN
            RAISE EXCEPTION 'Name up to 120 characters, phone up to 30, note up to 300' USING ERRCODE = 'DC400', HINT = 'too_long';
    END;
    RETURN jsonb_build_object('id', v_id, 'version', v_version, 'name', v_name);
END $$;

-- Archive a supplier nobody owes and who holds no advance (in any branch).
CREATE OR REPLACE FUNCTION app.supplier_archive(p_id uuid)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM core.assert_permission('expense.manage');
    PERFORM app._supplier_live(p_id, true);
    IF app._supplier_owed(p_id, NULL) > 0 OR EXISTS (
        SELECT 1 FROM core.branches b WHERE app._supplier_advance(p_id, b.id) <> 0) THEN
        RAISE EXCEPTION 'Settle what is owed and the advance before archiving' USING ERRCODE = 'DC422', HINT = 'supplier_has_balance';
    END IF;
    UPDATE core.suppliers SET archived_at = now() WHERE id = p_id;
    PERFORM core.audit('supplier.archived', 'supplier', p_id, '{}'::jsonb);
END $$;

-- ---------------------------------------------------------------- report

-- Expense report for a date range:
--   spent      expenses booked in the range (by expense date)
--   paidOut    money that actually left the till in the range (payments by
--              cash / bank / card / wallet, plus advances given)
--   owedNow / advanceNow / overdue   balances today, whatever the range
--   sales      paid bills in the range (only for people who can see reports)
CREATE OR REPLACE FUNCTION app.report_expenses(p_branch_id uuid, p_from date, p_to date)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_branches uuid[]; v_days int;
BEGIN
    v_branches := app._expense_branches(p_branch_id);
    PERFORM app._check_range(p_from, p_to);
    v_days := p_to - p_from + 1;
    RETURN (
        WITH e AS (
            SELECT e.*, app._expense_paid(e.id) AS paid FROM core.expenses e
             WHERE e.branch_id = ANY (v_branches) AND e.voided_at IS NULL
        ), r AS (
            SELECT * FROM e WHERE expense_date BETWEEN p_from AND p_to
        ), out AS (
            SELECT p.* FROM core.expense_payments p
             WHERE p.branch_id = ANY (v_branches) AND p.voided_at IS NULL AND p.method <> 'advance'
               AND p.paid_on BETWEEN p_from AND p_to
        ), sup AS (
            SELECT s.id, s.name,
                   coalesce((SELECT sum(amount) FROM r WHERE r.supplier_id = s.id), 0) AS spent,
                   coalesce((SELECT sum(amount) FROM out WHERE out.supplier_id = s.id), 0) AS paid,
                   coalesce((SELECT sum(amount - paid) FROM e WHERE e.supplier_id = s.id), 0) AS owed,
                   coalesce((SELECT sum(app._supplier_advance(s.id, b)) FROM unnest(v_branches) b), 0) AS advance
              FROM core.suppliers s
        )
        SELECT jsonb_build_object(
            'from', p_from, 'to', p_to,
            'spent', (SELECT coalesce(sum(amount), 0) FROM r)::text,
            'count', (SELECT count(*) FROM r),
            'paidOnSpot', (SELECT coalesce(sum(p.amount), 0) FROM out p JOIN r ON r.id = p.expense_id WHERE p.paid_on = r.expense_date)::text,
            'onCredit', (SELECT coalesce(sum(amount - paid), 0) FROM r)::text,
            'previousSpent', (SELECT coalesce(sum(amount), 0) FROM e
                               WHERE expense_date BETWEEN p_from - v_days AND p_from - 1)::text,
            'paidOut', (SELECT coalesce(sum(amount), 0) FROM out)::text,
            'advancesGiven', (SELECT coalesce(sum(amount), 0) FROM out WHERE kind = 'advance')::text,
            'byMethod', (SELECT jsonb_object_agg(m, (SELECT coalesce(sum(amount), 0) FROM out WHERE method = m)::text)
                           FROM unnest(ARRAY['cash', 'bank', 'card', 'wallet']) m),
            'owedNow', (SELECT coalesce(sum(amount - paid), 0) FROM e)::text,
            'advanceNow', (SELECT coalesce(sum(advance), 0) FROM sup)::text,
            'overdue', (SELECT jsonb_build_object('count', count(*), 'amount', coalesce(sum(e.amount - e.paid), 0)::text)
                          FROM e JOIN core.branches br ON br.id = e.branch_id
                         WHERE e.paid < e.amount AND e.due_date < (now() AT TIME ZONE br.timezone)::date),
            'sales', CASE WHEN core.has_permission('report.read') THEN
                        (SELECT coalesce(sum(b.total), 0) FROM core.bills b JOIN core.branches br ON br.id = b.branch_id
                          WHERE b.branch_id = ANY (v_branches) AND b.status = 'paid'
                            AND b.paid_at >= p_from::timestamp AT TIME ZONE br.timezone AND b.paid_at < (p_to + 1)::timestamp AT TIME ZONE br.timezone)::text END,
            'byCategory', coalesce((SELECT jsonb_agg(jsonb_build_object('name', c.name, 'amount', x.amt::text, 'count', x.n)
                                    ORDER BY x.amt DESC)
                                FROM (SELECT category_id, sum(amount) AS amt, count(*) AS n FROM r GROUP BY 1) x
                                JOIN core.expense_categories c ON c.id = x.category_id), '[]'),
            'bySupplier', coalesce((SELECT jsonb_agg(jsonb_build_object('id', id, 'name', name, 'spent', spent::text,
                                        'paid', paid::text, 'owed', owed::text, 'advance', advance::text)
                                    ORDER BY owed DESC, spent DESC, name)
                                FROM sup WHERE spent <> 0 OR paid <> 0 OR owed <> 0 OR advance <> 0), '[]'),
            'daily', coalesce((SELECT jsonb_agg(jsonb_build_object('day', d::date,
                                    'spent', (SELECT coalesce(sum(amount), 0) FROM r WHERE expense_date = d::date)::text,
                                    'paid', (SELECT coalesce(sum(amount), 0) FROM out WHERE paid_on = d::date)::text) ORDER BY d)
                                FROM generate_series(p_from, p_to, interval '1 day') d), '[]'))
    );
END $$;

COMMIT;
