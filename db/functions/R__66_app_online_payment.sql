-- =============================================================================
-- app.* online payment from the table (V037). Repeatable. Run as dinecore_exec.
--
-- Settings (tenant.manage)
--   pay_option_list / pay_option_save / pay_option_archive
--       what guests may pay with: the name they see, account title and number, the
--       QR picture to scan (an image uploaded to this restaurant's media), short
--       instructions, and the bank or wallet account the money lands in
-- Guests (a table with online payment on, once the bill is issued)
--   guest_pay_claim          "I've paid": the amount is what is due (the bill, or the
--                            guest's share of a split bill), never typed by the guest
--   guest_pay_claim_withdraw changed their mind (wrong app chosen)
--   guest_session            shows the options and this table's claims (R__41 calls
--                            app._guest_online_pay)
-- Staff (payment.record)
--   payment_claims_list      what guests say they paid, per branch
--   payment_claim_confirm    the money arrived: an ordinary payment into that account
--   payment_claim_reject     it did not: the guest sees the reason and can try again
-- Nothing is marked paid on the guest's word alone.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL ROLE dinecore_exec;

-- -----------------------------------------------------------------------------
-- Settings
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app._pay_option_doc(o core.pay_options) RETURNS jsonb
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT jsonb_build_object(
        'id', o.id, 'branchId', o.branch_id, 'branchName', (SELECT b.name FROM core.branches b WHERE b.id = o.branch_id),
        'accountId', o.account_id, 'accountName', a.name, 'accountKind', a.kind, 'accountClosed', a.archived_at IS NOT NULL,
        'label', o.label, 'accountTitle', o.account_title, 'accountNumber', o.account_number, 'qrUrl', o.qr_url,
        'instructions', o.instructions, 'sortOrder', o.sort_order, 'isActive', o.is_active,
        'archived', o.archived_at IS NOT NULL, 'version', o.version)
    FROM core.money_accounts a WHERE a.id = o.account_id
$$;
REVOKE EXECUTE ON FUNCTION app._pay_option_doc(core.pay_options) FROM dinecore_app;

CREATE OR REPLACE FUNCTION app.pay_option_list(p_include_archived boolean DEFAULT false)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM core.assert_permission('tenant.manage');
    RETURN coalesce((SELECT jsonb_agg(app._pay_option_doc(o) ORDER BY o.archived_at NULLS FIRST, o.sort_order, o.label)
                       FROM core.pay_options o WHERE p_include_archived OR o.archived_at IS NULL), '[]');
END $$;

-- p_id NULL = a new option. p_doc: label, accountId, branchId?, accountTitle?, accountNumber?, qrUrl?,
-- instructions?, sortOrder?, isActive?
CREATE OR REPLACE FUNCTION app.pay_option_save(p_id uuid, p_version int, p_doc jsonb)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    o core.pay_options; a core.money_accounts;
    v_label   text := btrim(coalesce(p_doc->>'label', ''));
    v_branch  uuid := nullif(p_doc->>'branchId', '')::uuid;
    v_title   text := nullif(btrim(coalesce(p_doc->>'accountTitle', '')), '');
    v_number  text := nullif(btrim(coalesce(p_doc->>'accountNumber', '')), '');
    v_qr      text := nullif(btrim(coalesce(p_doc->>'qrUrl', '')), '');
    v_note    text := nullif(btrim(coalesce(p_doc->>'instructions', '')), '');
BEGIN
    PERFORM core.assert_permission('tenant.manage');
    IF length(v_label) NOT BETWEEN 1 AND 40 THEN
        RAISE EXCEPTION 'Give it the name guests know, such as Google Pay or JazzCash (up to 40 characters)' USING ERRCODE = 'DC400', HINT = 'label';
    END IF;
    IF v_branch IS NOT NULL THEN PERFORM core.assert_branch(v_branch); END IF;
    SELECT * INTO a FROM core.money_accounts WHERE id = nullif(p_doc->>'accountId', '')::uuid;
    IF a.id IS NULL THEN RAISE EXCEPTION 'Choose the account the money goes into' USING ERRCODE = 'DC400', HINT = 'account'; END IF;
    IF a.archived_at IS NOT NULL THEN RAISE EXCEPTION 'The account "%" is closed', a.name USING ERRCODE = 'DC422', HINT = 'account_closed'; END IF;
    IF a.kind NOT IN ('bank', 'wallet') THEN
        RAISE EXCEPTION 'Online payments go into a bank or mobile-wallet account, not "%"', a.name USING ERRCODE = 'DC422', HINT = 'account_kind';
    END IF;
    -- An option for every branch needs an account every branch uses.
    IF a.branch_id IS NOT NULL AND a.branch_id IS DISTINCT FROM v_branch THEN
        RAISE EXCEPTION 'The account "%" belongs to one branch: offer this option at that branch only', a.name USING ERRCODE = 'DC422', HINT = 'account_branch';
    END IF;
    -- The picture must be one of this restaurant's uploads (never a link to somewhere else).
    IF v_qr IS NOT NULL AND v_qr !~ ('^/media/' || core.ctx_tenant_id()::text || '/[0-9a-f-]{36}\.webp$') THEN
        RAISE EXCEPTION 'Upload the QR picture again' USING ERRCODE = 'DC400', HINT = 'qr';
    END IF;
    IF v_number IS NULL AND v_qr IS NULL THEN
        RAISE EXCEPTION 'Add the QR picture or the account number, so guests know where to pay' USING ERRCODE = 'DC400', HINT = 'nothing_to_pay';
    END IF;
    IF length(v_title) > 80 OR length(v_number) > 60 OR length(v_note) > 300 THEN
        RAISE EXCEPTION 'Some details are too long' USING ERRCODE = 'DC400', HINT = 'too_long';
    END IF;

    IF p_id IS NULL THEN
        INSERT INTO core.pay_options (tenant_id, branch_id, account_id, label, account_title, account_number, qr_url, instructions,
                                      sort_order, is_active, created_by)
        VALUES (core.ctx_tenant_id(), v_branch, a.id, v_label, v_title, v_number, v_qr, v_note,
                coalesce((p_doc->>'sortOrder')::int, 0), coalesce((p_doc->>'isActive')::boolean, true), core.ctx_user_id())
        RETURNING * INTO o;
        PERFORM core.audit('pay_option.created', 'pay_option', o.id, jsonb_build_object('label', v_label, 'account', a.name));
    ELSE
        UPDATE core.pay_options
           SET branch_id = v_branch, account_id = a.id, label = v_label, account_title = v_title, account_number = v_number,
               qr_url = v_qr, instructions = v_note, sort_order = coalesce((p_doc->>'sortOrder')::int, sort_order),
               is_active = coalesce((p_doc->>'isActive')::boolean, is_active)
         WHERE id = p_id AND archived_at IS NULL AND version = p_version
        RETURNING * INTO o;
        IF o.id IS NULL THEN
            IF NOT EXISTS (SELECT 1 FROM core.pay_options WHERE id = p_id AND archived_at IS NULL) THEN
                RAISE EXCEPTION 'Payment option not found' USING ERRCODE = 'DC404';
            END IF;
            RAISE EXCEPTION 'This option was changed by someone else. Reload and try again.' USING ERRCODE = 'DC409', HINT = 'version_conflict';
        END IF;
        PERFORM core.audit('pay_option.updated', 'pay_option', o.id, jsonb_build_object('label', v_label, 'account', a.name, 'active', o.is_active));
    END IF;
    RETURN app._pay_option_doc(o);
END $$;

CREATE OR REPLACE FUNCTION app.pay_option_archive(p_id uuid, p_version int)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_label text;
BEGIN
    PERFORM core.assert_permission('tenant.manage');
    UPDATE core.pay_options SET archived_at = now(), is_active = false
     WHERE id = p_id AND archived_at IS NULL AND version = p_version RETURNING label INTO v_label;
    IF v_label IS NULL THEN
        IF NOT EXISTS (SELECT 1 FROM core.pay_options WHERE id = p_id AND archived_at IS NULL) THEN
            RAISE EXCEPTION 'Payment option not found' USING ERRCODE = 'DC404';
        END IF;
        RAISE EXCEPTION 'This option was changed by someone else. Reload and try again.' USING ERRCODE = 'DC409', HINT = 'version_conflict';
    END IF;
    PERFORM core.audit('pay_option.archived', 'pay_option', p_id, jsonb_build_object('label', v_label));
END $$;

-- -----------------------------------------------------------------------------
-- Guests
-- -----------------------------------------------------------------------------
-- Options this table's guests may use right now (active, this branch or all, open account).
CREATE OR REPLACE FUNCTION app._pay_options_for(p_branch_id uuid) RETURNS SETOF core.pay_options
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT o.* FROM core.pay_options o JOIN core.money_accounts a ON a.id = o.account_id
     WHERE o.archived_at IS NULL AND o.is_active AND a.archived_at IS NULL
       AND (o.branch_id IS NULL OR o.branch_id = p_branch_id)
     ORDER BY o.sort_order, o.label
$$;
REVOKE EXECUTE ON FUNCTION app._pay_options_for(uuid) FROM dinecore_app;

CREATE OR REPLACE FUNCTION app._claim_doc(c core.payment_claims) RETURNS jsonb
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT jsonb_build_object(
        'id', c.id, 'status', c.status, 'amount', c.amount::text, 'reference', c.reference,
        'optionId', c.option_id, 'optionLabel', (SELECT o.label FROM core.pay_options o WHERE o.id = c.option_id),
        'partId', c.split_part_id, 'partLabel', (SELECT p.label FROM core.bill_split_parts p WHERE p.id = c.split_part_id),
        'rejectReason', c.reject_reason, 'createdAt', c.created_at, 'decidedAt', c.decided_at)
$$;
REVOKE EXECUTE ON FUNCTION app._claim_doc(core.payment_claims) FROM dinecore_app;

-- The guest app's "online payment" block (in guest_session): off unless the table allows it.
CREATE OR REPLACE FUNCTION app._guest_online_pay(p_session core.table_sessions) RETURNS jsonb
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT jsonb_build_object(
        'allowed', t.online_pay_allowed AND EXISTS (SELECT 1 FROM app._pay_options_for(p_session.branch_id)),
        'options', CASE WHEN t.online_pay_allowed THEN coalesce((
                       SELECT jsonb_agg(jsonb_build_object('id', o.id, 'label', o.label, 'accountTitle', o.account_title,
                                                           'accountNumber', o.account_number, 'qrUrl', o.qr_url,
                                                           'instructions', o.instructions))
                         FROM app._pay_options_for(p_session.branch_id) o), '[]') ELSE '[]' END,
        'claims', coalesce((SELECT jsonb_agg(app._claim_doc(c) ORDER BY c.created_at DESC, c.id DESC)
                              FROM core.payment_claims c WHERE c.session_id = p_session.id), '[]'))
    FROM core.tables t WHERE t.id = p_session.table_id
$$;
REVOKE EXECUTE ON FUNCTION app._guest_online_pay(core.table_sessions) FROM dinecore_app;

-- "I've paid". p_part_id: the share of a split bill being paid (NULL = everything still due).
CREATE OR REPLACE FUNCTION app.guest_pay_claim(p_option_id uuid, p_part_id uuid, p_reference text)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_s core.table_sessions; v_bill core.bills%ROWTYPE; v_opt core.pay_options; v_due numeric(12,2); c core.payment_claims;
    v_ref text := nullif(btrim(coalesce(p_reference, '')), '');
BEGIN
    v_s := app._require_guest(true);
    IF NOT (SELECT online_pay_allowed FROM core.tables WHERE id = v_s.table_id) THEN
        RAISE EXCEPTION 'Online payment is not available at this table. Please pay a member of staff.' USING ERRCODE = 'DC422', HINT = 'online_pay_off';
    END IF;
    SELECT * INTO v_bill FROM core.bills WHERE session_id = v_s.id AND status <> 'void' FOR UPDATE;
    IF v_bill.id IS NULL THEN
        RAISE EXCEPTION 'Ask for the bill first: you can pay once it is ready.' USING ERRCODE = 'DC422', HINT = 'no_bill';
    END IF;
    IF v_bill.status <> 'open' THEN
        RAISE EXCEPTION 'This bill is already paid.' USING ERRCODE = 'DC422', HINT = 'bill_not_open';
    END IF;
    SELECT * INTO v_opt FROM app._pay_options_for(v_s.branch_id) o WHERE o.id = p_option_id;
    IF v_opt.id IS NULL THEN RAISE EXCEPTION 'This way of paying is not available any more.' USING ERRCODE = 'DC404', HINT = 'option'; END IF;
    IF length(v_ref) > 60 THEN RAISE EXCEPTION 'The transaction ID is too long' USING ERRCODE = 'DC400', HINT = 'reference'; END IF;

    -- What is due: never typed by the guest.
    IF p_part_id IS NOT NULL THEN
        SELECT p.amount - coalesce((SELECT sum(x.amount) FROM core.payments x WHERE x.split_part_id = p.id AND x.status = 'completed'), 0)
          INTO v_due FROM core.bill_split_parts p WHERE p.id = p_part_id AND p.bill_id = v_bill.id;
        IF v_due IS NULL THEN RAISE EXCEPTION 'That share is not on this bill' USING ERRCODE = 'DC404', HINT = 'part'; END IF;
    ELSE
        v_due := v_bill.total - (SELECT coalesce(sum(x.amount), 0) FROM core.payments x WHERE x.bill_id = v_bill.id AND x.status = 'completed');
    END IF;
    IF v_due <= 0 THEN RAISE EXCEPTION 'Nothing is left to pay.' USING ERRCODE = 'DC422', HINT = 'nothing_due'; END IF;

    BEGIN
        INSERT INTO core.payment_claims (tenant_id, branch_id, session_id, bill_id, split_part_id, guest_id, option_id, amount, reference)
        VALUES (v_s.tenant_id, v_s.branch_id, v_s.id, v_bill.id, p_part_id, core.ctx_guest_id(), v_opt.id, v_due, v_ref)
        RETURNING * INTO c;
    EXCEPTION WHEN unique_violation THEN
        RAISE EXCEPTION 'A payment for this bill is already being checked. The restaurant will confirm it shortly.' USING ERRCODE = 'DC409', HINT = 'claim_pending';
    END;
    PERFORM core.emit('payment.claimed', v_s.branch_id, v_s.id,
        jsonb_build_object('claimId', c.id, 'tableLabel', (SELECT label FROM core.tables WHERE id = v_s.table_id),
                           'amount', c.amount::text, 'option', v_opt.label));
    PERFORM core.audit('payment.claimed', 'payment_claim', c.id,
        jsonb_build_object('amount', c.amount::text, 'option', v_opt.label, 'reference', v_ref), v_s.branch_id);
    RETURN app._claim_doc(c);
END $$;

CREATE OR REPLACE FUNCTION app.guest_pay_claim_withdraw(p_claim_id uuid)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_s core.table_sessions; c core.payment_claims;
BEGIN
    v_s := app._require_guest(false);
    UPDATE core.payment_claims SET status = 'withdrawn', decided_at = now()
     WHERE id = p_claim_id AND session_id = v_s.id AND status = 'pending' RETURNING * INTO c;
    IF c.id IS NULL THEN RAISE EXCEPTION 'This payment is not waiting any more' USING ERRCODE = 'DC409', HINT = 'claim_decided'; END IF;
    PERFORM core.emit('payment.claim.decided', v_s.branch_id, v_s.id, jsonb_build_object('claimId', c.id, 'status', 'withdrawn'));
END $$;

-- -----------------------------------------------------------------------------
-- Staff
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.payment_claims_list(p_branch_id uuid, p_status text DEFAULT 'pending')
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM core.assert_permission('payment.record');
    PERFORM core.assert_branch(p_branch_id);
    RETURN coalesce((
        SELECT jsonb_agg(app._claim_doc(c) || jsonb_build_object(
                   'billId', c.bill_id, 'billNumber', b.bill_number, 'sessionId', c.session_id, 'tableLabel', t.label,
                   'accountName', a.name, 'decidedBy', (SELECT u.full_name FROM core.users u WHERE u.id = c.decided_by))
                 ORDER BY c.created_at DESC, c.id DESC)
          FROM core.payment_claims c
          JOIN core.bills b ON b.id = c.bill_id
          JOIN core.table_sessions s ON s.id = c.session_id JOIN core.tables t ON t.id = s.table_id
          JOIN core.pay_options o ON o.id = c.option_id JOIN core.money_accounts a ON a.id = o.account_id
         WHERE c.branch_id = p_branch_id
           AND (p_status IS NULL OR c.status = p_status)
           AND (c.status = 'pending' OR c.created_at > now() - interval '2 days')), '[]');
END $$;

CREATE OR REPLACE FUNCTION app.payment_claim_confirm(p_claim_id uuid)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE c core.payment_claims; v_opt core.pay_options; r jsonb;
BEGIN
    PERFORM core.assert_permission('payment.record');
    SELECT * INTO c FROM core.payment_claims WHERE id = p_claim_id FOR UPDATE;
    IF c.id IS NULL THEN RAISE EXCEPTION 'Payment not found' USING ERRCODE = 'DC404'; END IF;
    PERFORM core.assert_branch(c.branch_id);
    IF c.status <> 'pending' THEN
        RAISE EXCEPTION 'This payment was already %', c.status USING ERRCODE = 'DC409', HINT = 'claim_decided';
    END IF;
    SELECT * INTO v_opt FROM core.pay_options WHERE id = c.option_id;
    -- An ordinary payment into the option's account (method = bank or wallet); the claim id is its request key.
    r := app._payment_record(c.bill_id, c.amount::text, c.amount::text, c.id, c.split_part_id, v_opt.account_id);
    UPDATE core.payment_claims SET status = 'confirmed', payment_id = (r->>'paymentId')::uuid,
                                   decided_by = core.ctx_user_id(), decided_at = now()
     WHERE id = c.id;
    PERFORM core.emit('payment.claim.decided', c.branch_id, c.session_id, jsonb_build_object('claimId', c.id, 'status', 'confirmed'));
    PERFORM core.audit('payment.claim_confirmed', 'payment_claim', c.id,
        jsonb_build_object('amount', c.amount::text, 'option', v_opt.label, 'reference', c.reference), c.branch_id);
    RETURN r;
END $$;

CREATE OR REPLACE FUNCTION app.payment_claim_reject(p_claim_id uuid, p_reason text)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE c core.payment_claims; v_reason text := btrim(coalesce(p_reason, ''));
BEGIN
    PERFORM core.assert_permission('payment.record');
    IF length(v_reason) NOT BETWEEN 3 AND 200 THEN
        RAISE EXCEPTION 'Tell the guest why (3 to 200 characters)' USING ERRCODE = 'DC400', HINT = 'reason';
    END IF;
    SELECT * INTO c FROM core.payment_claims WHERE id = p_claim_id FOR UPDATE;
    IF c.id IS NULL THEN RAISE EXCEPTION 'Payment not found' USING ERRCODE = 'DC404'; END IF;
    PERFORM core.assert_branch(c.branch_id);
    IF c.status <> 'pending' THEN
        RAISE EXCEPTION 'This payment was already %', c.status USING ERRCODE = 'DC409', HINT = 'claim_decided';
    END IF;
    UPDATE core.payment_claims SET status = 'rejected', reject_reason = v_reason, decided_by = core.ctx_user_id(), decided_at = now()
     WHERE id = c.id;
    PERFORM core.emit('payment.claim.decided', c.branch_id, c.session_id, jsonb_build_object('claimId', c.id, 'status', 'rejected'));
    PERFORM core.audit('payment.claim_rejected', 'payment_claim', c.id,
        jsonb_build_object('amount', c.amount::text, 'reason', v_reason, 'reference', c.reference), c.branch_id);
END $$;

COMMIT;
