-- =============================================================================
-- app.* money accounts (V032): where money is, and every movement in or out of it.
--   money_accounts        the accounts usable at a branch (balances for owners / report readers)
--   money_account_save    add or edit (tenant.manage); the kind is fixed once money has moved
--   money_account_archive close an account (its balance must be zero)
--   account_transfer      move money between accounts (cash banked, float topped up)
--   account_transfer_void undo a transfer recorded by mistake
--   account_transfers     recent transfers
--   report_accounts       opening, in, out and closing per account; day by day; every entry
--                         with a running balance
-- Movements: guest payments (in), expense / supplier / salary payments (out; paying from a
-- supplier advance moves no money), transfers (out of one, into another). They count from the
-- account's opening date, on the branch-local day.
-- Repeatable. Runs as dinecore_exec.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL ROLE dinecore_exec;

DROP FUNCTION IF EXISTS app.report_cash_book(uuid, date, date);   -- replaced by report_accounts

-- The account a movement uses. Given: it must be open and usable at the branch. Not given
-- (older apps send only a method): that branch's account of that kind, made if there is none.
CREATE OR REPLACE FUNCTION app._account_for(p_account_id uuid, p_branch_id uuid, p_method text) RETURNS core.money_accounts
LANGUAGE plpgsql VOLATILE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE a core.money_accounts; v_kind text := coalesce(nullif(p_method, ''), 'cash'); v_branch text; v_many boolean;
BEGIN
    IF p_account_id IS NOT NULL THEN
        SELECT * INTO a FROM core.money_accounts WHERE id = p_account_id;
        IF a.id IS NULL THEN RAISE EXCEPTION 'Account not found' USING ERRCODE = 'DC404', HINT = 'account_not_found'; END IF;
        IF a.archived_at IS NOT NULL THEN
            RAISE EXCEPTION 'The account "%" is closed', a.name USING ERRCODE = 'DC422', HINT = 'account_closed';
        END IF;
        IF a.branch_id IS NOT NULL AND a.branch_id <> p_branch_id THEN
            RAISE EXCEPTION 'The account "%" belongs to another branch', a.name USING ERRCODE = 'DC422', HINT = 'account_branch';
        END IF;
        RETURN a;
    END IF;
    IF v_kind NOT IN ('cash', 'bank', 'card', 'wallet') THEN
        RAISE EXCEPTION 'Choose an account' USING ERRCODE = 'DC400', HINT = 'bad_account';
    END IF;
    SELECT * INTO a FROM core.money_accounts
     WHERE archived_at IS NULL AND kind = v_kind AND (branch_id = p_branch_id OR branch_id IS NULL)
     ORDER BY branch_id NULLS LAST, created_at LIMIT 1;
    IF a.id IS NOT NULL THEN RETURN a; END IF;
    SELECT name INTO v_branch FROM core.branches WHERE id = p_branch_id;
    v_many := (SELECT count(*) FROM core.branches) > 1;
    INSERT INTO core.money_accounts (tenant_id, branch_id, name, kind, opening_date, created_by)
    VALUES (core.ctx_tenant_id(), p_branch_id, initcap(v_kind) || CASE WHEN v_many THEN ' · ' || left(v_branch, 50) ELSE '' END,
            v_kind, app._branch_today(p_branch_id), core.ctx_user_id())
    ON CONFLICT DO NOTHING
    RETURNING * INTO a;
    IF a.id IS NULL THEN   -- a same-named account exists (e.g. closed and reopened): use the open one with that name
        SELECT * INTO a FROM core.money_accounts
         WHERE archived_at IS NULL AND lower(btrim(name)) = lower(initcap(v_kind) || CASE WHEN v_many THEN ' · ' || left(v_branch, 50) ELSE '' END);
    END IF;
    RETURN a;
END $$;
REVOKE EXECUTE ON FUNCTION app._account_for(uuid, uuid, text) FROM dinecore_app;

-- Every movement of the given accounts between two days (inclusive), from each account's opening date.
CREATE OR REPLACE FUNCTION app._account_moves(p_accounts uuid[], p_from date, p_to date)
RETURNS TABLE (account_id uuid, day date, at timestamptz, kind text, ref text, description text, amount_in numeric, amount_out numeric)
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
    WITH acc AS (SELECT id, opening_date FROM core.money_accounts WHERE id = ANY (p_accounts))
    SELECT p.account_id, (p.recorded_at AT TIME ZONE br.timezone)::date, p.recorded_at, 'guest_payment', b.bill_number,
           'Bill ' || b.bill_number || ' · table ' || t.label, p.amount, 0::numeric
      FROM acc JOIN core.payments p ON p.account_id = acc.id AND p.status = 'completed'
      JOIN core.branches br ON br.id = p.branch_id
      JOIN core.bills b ON b.id = p.bill_id
      JOIN core.table_sessions s ON s.id = b.session_id JOIN core.tables t ON t.id = s.table_id
     WHERE p.recorded_at >= greatest(p_from, acc.opening_date)::timestamp AT TIME ZONE br.timezone
       AND p.recorded_at < (p_to + 1)::timestamp AT TIME ZONE br.timezone
    UNION ALL
    SELECT ep.account_id, ep.paid_on, ep.created_at,
           CASE WHEN ep.kind = 'advance' THEN 'supplier_advance' WHEN lower(c.name) = 'salaries' THEN 'salary' ELSE 'expense' END,
           coalesce(e.reference, ''),
           concat_ws(' · ', CASE WHEN ep.kind = 'advance' THEN 'Advance' ELSE c.name END, s.name, coalesce(e.description, ep.note)),
           0::numeric, ep.amount
      FROM acc JOIN core.expense_payments ep ON ep.account_id = acc.id AND ep.voided_at IS NULL
      LEFT JOIN core.expenses e ON e.id = ep.expense_id
      LEFT JOIN core.expense_categories c ON c.id = e.category_id
      LEFT JOIN core.suppliers s ON s.id = ep.supplier_id
     WHERE ep.paid_on BETWEEN greatest(p_from, acc.opening_date) AND p_to
    UNION ALL
    SELECT x.from_account_id, x.transfer_date, x.created_at, 'transfer_out', '', 'To ' || t.name || coalesce(' · ' || x.note, ''),
           0::numeric, x.amount
      FROM acc JOIN core.account_transfers x ON x.from_account_id = acc.id AND x.voided_at IS NULL
      JOIN core.money_accounts t ON t.id = x.to_account_id
     WHERE x.transfer_date BETWEEN greatest(p_from, acc.opening_date) AND p_to
    UNION ALL
    SELECT x.to_account_id, x.transfer_date, x.created_at, 'transfer_in', '', 'From ' || f.name || coalesce(' · ' || x.note, ''),
           x.amount, 0::numeric
      FROM acc JOIN core.account_transfers x ON x.to_account_id = acc.id AND x.voided_at IS NULL
      JOIN core.money_accounts f ON f.id = x.from_account_id
     WHERE x.transfer_date BETWEEN greatest(p_from, acc.opening_date) AND p_to
$$;
REVOKE EXECUTE ON FUNCTION app._account_moves(uuid[], date, date) FROM dinecore_app;

-- Balance at the START of a day (NULL day = now).
CREATE OR REPLACE FUNCTION app._account_balance(p_account_id uuid, p_before date) RETURNS numeric
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT a.opening_balance + coalesce((SELECT sum(m.amount_in - m.amount_out)
                                           FROM app._account_moves(ARRAY[a.id], a.opening_date, coalesce(p_before - 1, 'infinity'::date)) m), 0)
      FROM core.money_accounts a WHERE a.id = p_account_id
$$;
REVOKE EXECUTE ON FUNCTION app._account_balance(uuid, date) FROM dinecore_app;

CREATE OR REPLACE FUNCTION app._account_doc(a core.money_accounts, p_balance boolean) RETURNS jsonb
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT jsonb_build_object(
        'id', a.id, 'name', a.name, 'kind', a.kind, 'branchId', a.branch_id,
        'branchName', (SELECT name FROM core.branches WHERE id = a.branch_id), 'number', a.number,
        'openingBalance', a.opening_balance::text, 'openingDate', a.opening_date, 'archived', a.archived_at IS NOT NULL,
        'version', a.version,
        'balance', CASE WHEN p_balance THEN app._account_balance(a.id, NULL)::text END)
$$;
REVOKE EXECUTE ON FUNCTION app._account_doc(core.money_accounts, boolean) FROM dinecore_app;

-- The accounts usable at a branch (NULL: every account; needs settings or reports).
CREATE OR REPLACE FUNCTION app.money_accounts(p_branch_id uuid, p_include_archived boolean DEFAULT false)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_balance boolean := core.has_permission('tenant.manage') OR core.has_permission('report.read');
BEGIN
    IF NOT (core.has_permission('payment.record') OR core.has_permission('expense.manage') OR core.has_permission('expense.read')
            OR core.has_permission('payroll.manage') OR v_balance) THEN
        PERFORM core.assert_permission('payment.record');
    END IF;
    IF p_branch_id IS NOT NULL THEN
        PERFORM core.assert_branch(p_branch_id);
    ELSIF NOT v_balance THEN
        RAISE EXCEPTION 'Choose a branch' USING ERRCODE = 'DC400', HINT = 'branch_needed';
    END IF;
    RETURN coalesce((SELECT jsonb_agg(app._account_doc(a, v_balance) ORDER BY a.archived_at NULLS FIRST, a.branch_id NULLS LAST,
                                      array_position(ARRAY['cash', 'bank', 'card', 'wallet'], a.kind), lower(a.name))
                       FROM core.money_accounts a
                      WHERE (p_include_archived OR a.archived_at IS NULL)
                        AND (p_branch_id IS NULL OR a.branch_id IS NULL OR a.branch_id = p_branch_id)), '[]');
END $$;

-- Add (p_id NULL) or edit an account. p_doc: name, kind, branchId, number, openingBalance, openingDate.
CREATE OR REPLACE FUNCTION app.money_account_save(p_id uuid, p_version int, p_doc jsonb)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    a core.money_accounts; v_name text := btrim(coalesce(p_doc->>'name', '')); v_kind text := p_doc->>'kind';
    v_branch uuid := nullif(p_doc->>'branchId', '')::uuid; v_open numeric; v_date date;
BEGIN
    PERFORM core.assert_permission('tenant.manage');
    IF length(v_name) NOT BETWEEN 1 AND 60 THEN
        RAISE EXCEPTION 'Give the account a name (up to 60 characters)' USING ERRCODE = 'DC400', HINT = 'bad_name';
    END IF;
    IF v_kind IS NULL OR v_kind NOT IN ('cash', 'bank', 'card', 'wallet') THEN
        RAISE EXCEPTION 'Choose the kind of account' USING ERRCODE = 'DC400', HINT = 'bad_kind';
    END IF;
    IF v_branch IS NOT NULL THEN PERFORM core.assert_branch(v_branch); END IF;
    BEGIN
        v_open := coalesce(nullif(btrim(p_doc->>'openingBalance'), '')::numeric(12,2), 0);
    EXCEPTION WHEN others THEN
        RAISE EXCEPTION 'Enter the opening balance as a number' USING ERRCODE = 'DC400', HINT = 'bad_amount';
    END;
    v_date := coalesce(nullif(p_doc->>'openingDate', '')::date, (now() AT TIME ZONE 'UTC')::date);
    IF v_date > (now() AT TIME ZONE 'UTC')::date + 1 THEN
        RAISE EXCEPTION 'The opening date cannot be in the future' USING ERRCODE = 'DC400', HINT = 'bad_date';
    END IF;

    IF p_id IS NULL THEN
        BEGIN
            INSERT INTO core.money_accounts (tenant_id, branch_id, name, kind, number, opening_balance, opening_date, created_by)
            VALUES (core.ctx_tenant_id(), v_branch, v_name, v_kind, nullif(btrim(p_doc->>'number'), ''), v_open, v_date, core.ctx_user_id())
            RETURNING * INTO a;
        EXCEPTION WHEN unique_violation THEN
            RAISE EXCEPTION 'There is already an account called "%"', v_name USING ERRCODE = 'DC409', HINT = 'duplicate_name';
        END;
        PERFORM core.audit('account.created', 'money_account', a.id, jsonb_build_object('name', a.name, 'kind', a.kind,
            'openingBalance', a.opening_balance::text, 'openingDate', a.opening_date), a.branch_id);
    ELSE
        SELECT * INTO a FROM core.money_accounts WHERE id = p_id FOR UPDATE;
        IF a.id IS NULL THEN RAISE EXCEPTION 'Account not found' USING ERRCODE = 'DC404'; END IF;
        IF a.branch_id IS NOT NULL THEN PERFORM core.assert_branch(a.branch_id); END IF;
        IF a.version <> p_version THEN
            RAISE EXCEPTION 'This account was changed by someone else. Reload and try again.' USING ERRCODE = 'DC409', HINT = 'version_conflict';
        END IF;
        -- Once money has moved, the kind and branch are part of the history.
        IF (v_kind <> a.kind OR v_branch IS DISTINCT FROM a.branch_id)
           AND EXISTS (SELECT 1 FROM app._account_moves(ARRAY[a.id], '-infinity'::date, 'infinity'::date)) THEN
            RAISE EXCEPTION 'Money has moved through this account, so its kind and branch stay as they are' USING ERRCODE = 'DC422', HINT = 'account_in_use';
        END IF;
        BEGIN
            UPDATE core.money_accounts SET name = v_name, kind = v_kind, branch_id = v_branch, number = nullif(btrim(p_doc->>'number'), ''),
                   opening_balance = v_open, opening_date = v_date, version = version + 1
             WHERE id = a.id RETURNING * INTO a;
        EXCEPTION WHEN unique_violation THEN
            RAISE EXCEPTION 'There is already an account called "%"', v_name USING ERRCODE = 'DC409', HINT = 'duplicate_name';
        END;
        PERFORM core.audit('account.updated', 'money_account', a.id, jsonb_build_object('name', a.name, 'kind', a.kind,
            'openingBalance', a.opening_balance::text, 'openingDate', a.opening_date), a.branch_id);
    END IF;
    RETURN app._account_doc(a, true);
END $$;

-- Close an account. Its money must be moved out first.
CREATE OR REPLACE FUNCTION app.money_account_archive(p_id uuid)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE a core.money_accounts; v_bal numeric;
BEGIN
    PERFORM core.assert_permission('tenant.manage');
    SELECT * INTO a FROM core.money_accounts WHERE id = p_id FOR UPDATE;
    IF a.id IS NULL THEN RAISE EXCEPTION 'Account not found' USING ERRCODE = 'DC404'; END IF;
    IF a.branch_id IS NOT NULL THEN PERFORM core.assert_branch(a.branch_id); END IF;
    IF a.archived_at IS NOT NULL THEN RETURN app._account_doc(a, true); END IF;
    v_bal := app._account_balance(a.id, NULL);
    IF v_bal <> 0 THEN
        RAISE EXCEPTION 'This account still holds %. Move the money to another account first.', v_bal::text
            USING ERRCODE = 'DC422', HINT = 'balance_not_zero';
    END IF;
    UPDATE core.money_accounts SET archived_at = now(), version = version + 1 WHERE id = a.id RETURNING * INTO a;
    PERFORM core.audit('account.archived', 'money_account', a.id, jsonb_build_object('name', a.name), a.branch_id);
    RETURN app._account_doc(a, true);
END $$;

-- Move money between two accounts (e.g. the day's cash into the bank).
CREATE OR REPLACE FUNCTION app.account_transfer(p_from uuid, p_to uuid, p_amount text, p_date date, p_note text, p_key uuid)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE f core.money_accounts; t core.money_accounts; v_amount numeric; v_id uuid; v_day date;
BEGIN
    IF NOT core.has_permission('expense.manage') THEN PERFORM core.assert_permission('tenant.manage'); END IF;
    SELECT id INTO v_id FROM core.account_transfers WHERE idempotency_key = p_key;
    IF v_id IS NOT NULL THEN RETURN jsonb_build_object('id', v_id, 'duplicate', true); END IF;
    SELECT * INTO f FROM core.money_accounts WHERE id = p_from;
    SELECT * INTO t FROM core.money_accounts WHERE id = p_to;
    IF f.id IS NULL OR t.id IS NULL THEN RAISE EXCEPTION 'Account not found' USING ERRCODE = 'DC404'; END IF;
    IF f.branch_id IS NOT NULL THEN PERFORM core.assert_branch(f.branch_id); END IF;
    IF t.branch_id IS NOT NULL THEN PERFORM core.assert_branch(t.branch_id); END IF;
    IF f.id = t.id THEN RAISE EXCEPTION 'Choose two different accounts' USING ERRCODE = 'DC400', HINT = 'same_account'; END IF;
    IF f.archived_at IS NOT NULL OR t.archived_at IS NOT NULL THEN
        RAISE EXCEPTION 'One of these accounts is closed' USING ERRCODE = 'DC422', HINT = 'account_closed';
    END IF;
    v_amount := app._expense_money(p_amount, 'the amount');
    IF v_amount <= 0 THEN RAISE EXCEPTION 'Enter an amount above zero' USING ERRCODE = 'DC400', HINT = 'bad_amount'; END IF;
    v_day := coalesce(p_date, (now() AT TIME ZONE 'UTC')::date);
    IF v_day > (now() AT TIME ZONE 'UTC')::date + 1 THEN
        RAISE EXCEPTION 'The date cannot be in the future' USING ERRCODE = 'DC400', HINT = 'bad_date';
    END IF;
    IF v_day < greatest(f.opening_date, t.opening_date) THEN
        RAISE EXCEPTION 'The date is before one of the accounts was opened' USING ERRCODE = 'DC400', HINT = 'bad_date';
    END IF;
    INSERT INTO core.account_transfers (tenant_id, from_account_id, to_account_id, amount, transfer_date, note, idempotency_key, created_by)
    VALUES (core.ctx_tenant_id(), f.id, t.id, v_amount, v_day, nullif(btrim(p_note), ''), p_key, core.ctx_user_id())
    RETURNING id INTO v_id;
    PERFORM core.audit('account.transfer', 'money_account', f.id,
        jsonb_build_object('transferId', v_id, 'to', t.id, 'amount', v_amount::text, 'date', v_day), coalesce(f.branch_id, t.branch_id));
    RETURN jsonb_build_object('id', v_id, 'duplicate', false);
END $$;

CREATE OR REPLACE FUNCTION app.account_transfer_void(p_id uuid, p_reason text)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE x core.account_transfers; f core.money_accounts; t core.money_accounts;
BEGIN
    IF NOT core.has_permission('expense.manage') THEN PERFORM core.assert_permission('tenant.manage'); END IF;
    IF length(btrim(coalesce(p_reason, ''))) < 3 THEN
        RAISE EXCEPTION 'Say why (at least 3 characters)' USING ERRCODE = 'DC400', HINT = 'reason';
    END IF;
    SELECT * INTO x FROM core.account_transfers WHERE id = p_id FOR UPDATE;
    IF x.id IS NULL THEN RAISE EXCEPTION 'Transfer not found' USING ERRCODE = 'DC404'; END IF;
    SELECT * INTO f FROM core.money_accounts WHERE id = x.from_account_id;
    SELECT * INTO t FROM core.money_accounts WHERE id = x.to_account_id;
    IF f.branch_id IS NOT NULL THEN PERFORM core.assert_branch(f.branch_id); END IF;
    IF t.branch_id IS NOT NULL THEN PERFORM core.assert_branch(t.branch_id); END IF;
    IF x.voided_at IS NOT NULL THEN RETURN; END IF;
    UPDATE core.account_transfers SET voided_at = now(), voided_by = core.ctx_user_id(), void_reason = btrim(p_reason) WHERE id = x.id;
    PERFORM core.audit('account.transfer_voided', 'money_account', x.from_account_id,
        jsonb_build_object('transferId', x.id, 'reason', btrim(p_reason)), coalesce(f.branch_id, t.branch_id));
END $$;

-- Recent transfers (newest first), paged.
CREATE OR REPLACE FUNCTION app.account_transfers(p_limit int, p_offset int)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF NOT (core.has_permission('expense.manage') OR core.has_permission('tenant.manage') OR core.has_permission('report.read')) THEN
        PERFORM core.assert_permission('tenant.manage');
    END IF;
    RETURN jsonb_build_object(
        'total', (SELECT count(*) FROM core.account_transfers),
        'items', coalesce((SELECT jsonb_agg(jsonb_build_object(
                     'id', x.id, 'from', f.name, 'to', t.name, 'amount', x.amount::text, 'date', x.transfer_date, 'note', x.note,
                     'by', u.full_name, 'at', x.created_at, 'voided', x.voided_at IS NOT NULL, 'voidReason', x.void_reason)
                     ORDER BY x.transfer_date DESC, x.created_at DESC)
                   FROM (SELECT * FROM core.account_transfers ORDER BY transfer_date DESC, created_at DESC
                          LIMIT least(greatest(coalesce(p_limit, 15), 1), 200) OFFSET greatest(coalesce(p_offset, 0), 0)) x
                   JOIN core.money_accounts f ON f.id = x.from_account_id JOIN core.money_accounts t ON t.id = x.to_account_id
                   LEFT JOIN core.users u ON u.id = x.created_by), '[]'));
END $$;

-- -----------------------------------------------------------------------------
-- Accounts report. Accounts in scope: a branch's own and the shared ones (all, for every
-- branch). p_account_id narrows to one; entries (paged) carry a running balance then.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.report_accounts(p_branch_id uuid, p_from date, p_to date, p_account_id uuid, p_limit int, p_offset int)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_branches uuid[]; v_accounts uuid[];
BEGIN
    v_branches := app._finance_branches(p_branch_id, 'report.read');
    PERFORM app._check_range(p_from, p_to);
    SELECT coalesce(array_agg(a.id), '{}') INTO v_accounts FROM core.money_accounts a
     WHERE (a.branch_id IS NULL OR a.branch_id = ANY (v_branches))
       AND (p_account_id IS NULL OR a.id = p_account_id)
       AND (a.archived_at IS NULL OR a.archived_at >= p_from::timestamp);
    IF p_account_id IS NOT NULL AND cardinality(v_accounts) = 0 THEN
        RAISE EXCEPTION 'Account not found' USING ERRCODE = 'DC404';
    END IF;
    RETURN (
        WITH mv AS MATERIALIZED (SELECT * FROM app._account_moves(v_accounts, p_from, p_to)),
        acc AS (
            SELECT a.*, CASE WHEN a.opening_date >= p_from THEN a.opening_balance ELSE app._account_balance(a.id, p_from) END AS opening
              FROM core.money_accounts a WHERE a.id = ANY (v_accounts)
        ), sums AS (
            SELECT acc.id, acc.name, acc.kind, acc.opening, acc.branch_id, acc.archived_at,
                   coalesce(sum(mv.amount_in), 0) AS inflow, coalesce(sum(mv.amount_out), 0) AS outflow
              FROM acc LEFT JOIN mv ON mv.account_id = acc.id
             GROUP BY acc.id, acc.name, acc.kind, acc.opening, acc.branch_id, acc.archived_at
        ), entries AS (
            SELECT mv.*, a.name AS account,
                   (SELECT opening FROM acc WHERE acc.id = mv.account_id)
                     + sum(mv.amount_in - mv.amount_out) OVER (PARTITION BY mv.account_id ORDER BY mv.day, mv.at, mv.kind
                                                               ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS balance
              FROM mv JOIN core.money_accounts a ON a.id = mv.account_id
        ), pg AS (
            SELECT * FROM entries ORDER BY day, at, kind
             LIMIT app._page_size(p_limit) OFFSET greatest(coalesce(p_offset, 0), 0)
        )
        SELECT jsonb_build_object(
            'head', app._report_head(v_branches, p_from, p_to),
            'accounts', coalesce((SELECT jsonb_agg(jsonb_build_object(
                             'id', id, 'name', name, 'kind', kind, 'branch', (SELECT b.name FROM core.branches b WHERE b.id = sums.branch_id),
                             'closed', archived_at IS NOT NULL, 'opening', opening::text, 'in', inflow::text, 'out', outflow::text,
                             'closing', (opening + inflow - outflow)::text)
                             ORDER BY array_position(ARRAY['cash', 'bank', 'card', 'wallet'], kind), lower(name)) FROM sums), '[]'),
            'totals', (SELECT jsonb_build_object('opening', coalesce(sum(opening), 0)::text, 'in', coalesce(sum(inflow), 0)::text,
                                                 'out', coalesce(sum(outflow), 0)::text,
                                                 'closing', coalesce(sum(opening + inflow - outflow), 0)::text) FROM sums),
            'days', coalesce((SELECT jsonb_agg(jsonb_build_object('day', day, 'in', i::text, 'out', o::text, 'net', (i - o)::text) ORDER BY day)
                               FROM (SELECT day, sum(amount_in) AS i, sum(amount_out) AS o FROM mv GROUP BY day) d), '[]'),
            'total', (SELECT count(*) FROM mv),
            'entries', coalesce((SELECT jsonb_agg(jsonb_build_object(
                             'day', day, 'time', to_char(at, 'HH24:MI'), 'account', account, 'kind', kind, 'ref', ref,
                             'description', description, 'in', amount_in::text, 'out', amount_out::text, 'balance', balance::text)
                             ORDER BY day, at, kind) FROM pg), '[]'))
    );
END $$;

COMMIT;
