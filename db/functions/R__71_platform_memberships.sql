-- =============================================================================
-- Platform realm, part 2: memberships, platform billing, onboarding,
-- temporary passwords and per-tenant email providers.
--
-- Same rules as R__70: owned by dinecore_owner, every plat.* function starts
-- with plat._require_admin() and writes an audit row for every change.
-- Passwords arrive as Argon2id hashes and email secrets arrive encrypted
-- (AES-256-GCM, by the API): the database never sees either in clear text.
-- Repeatable. Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

-- Replaced by plat.tenant_subscription_update.
DROP FUNCTION IF EXISTS plat.tenant_set_plan(uuid, text, timestamptz);

-- =============================================================================
-- Membership plans
-- =============================================================================
CREATE OR REPLACE FUNCTION plat._plan_doc(p core.subscription_plans)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT jsonb_build_object(
        'id', p.id, 'code', p.code, 'name', p.name, 'description', p.description,
        'priceMonthly', p.price_monthly::text, 'priceYearly', p.price_yearly::text, 'currency', p.currency,
        'trialDays', p.trial_days, 'maxBranches', p.max_branches, 'maxTables', p.max_tables, 'maxStaff', p.max_staff,
        'maxMediaMb', p.max_media_mb,
        'features', p.features, 'sortOrder', p.sort_order, 'isActive', p.is_active, 'modules', to_jsonb(p.modules),
        'tenants', (SELECT count(*) FROM core.tenants t WHERE t.plan_id = p.id AND t.status <> 'closed'))
$$;
REVOKE EXECUTE ON FUNCTION plat._plan_doc(core.subscription_plans) FROM dinecore_app;

CREATE OR REPLACE FUNCTION plat.plans_list()
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM plat._require_admin();
    RETURN coalesce((SELECT jsonb_agg(plat._plan_doc(p) ORDER BY p.is_active DESC, p.sort_order, p.price_monthly)
                     FROM core.subscription_plans p), '[]');
END $$;

-- Update one of the four plans (by code). Changing limits affects new resources
-- only; existing branches / tables / staff / files are never removed.
-- p_max_media_mb (V040): NULL keeps the plan's current storage limit.
DROP FUNCTION IF EXISTS plat.plan_save(text, text, text, numeric, numeric, text, int, int, int, int, jsonb, int, boolean);
CREATE OR REPLACE FUNCTION plat.plan_save(
    p_code text, p_name text, p_description text,
    p_price_monthly numeric, p_price_yearly numeric, p_currency text, p_trial_days int,
    p_max_branches int, p_max_tables int, p_max_staff int,
    p_features jsonb, p_sort_order int, p_is_active boolean,
    p_max_media_mb int DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v core.subscription_plans%ROWTYPE;
BEGIN
    PERFORM plat._require_admin();
    IF p_code = 'trial' AND NOT coalesce(p_is_active, true) THEN
        RAISE EXCEPTION 'New restaurants start on the free trial, so it stays available' USING ERRCODE = 'DC422', HINT = 'trial_needed';
    END IF;
    IF p_features IS NULL OR jsonb_typeof(p_features) <> 'array' THEN
        RAISE EXCEPTION 'Features must be a list' USING ERRCODE = 'DC400', HINT = 'features';
    END IF;
    UPDATE core.subscription_plans SET
        name = trim(p_name), description = coalesce(trim(p_description), ''),
        price_monthly = p_price_monthly, price_yearly = p_price_yearly, currency = upper(p_currency),
        trial_days = coalesce(p_trial_days, 0), max_branches = p_max_branches, max_tables = p_max_tables, max_staff = p_max_staff,
        max_media_mb = coalesce(p_max_media_mb, max_media_mb),
        features = p_features, sort_order = coalesce(p_sort_order, 0), is_active = coalesce(p_is_active, true), updated_at = now()
     WHERE code = p_code
    RETURNING * INTO v;
    IF NOT FOUND THEN RAISE EXCEPTION 'Plan not found' USING ERRCODE = 'DC404'; END IF;

    PERFORM plat._audit_entity('platform.plan_updated',
                               NULL, 'plan', v.id,
                               jsonb_build_object('code', v.code, 'priceMonthly', v.price_monthly::text,
                                                  'priceYearly', v.price_yearly::text, 'isActive', v.is_active));
    RETURN plat._plan_doc(v);
END $$;

-- =============================================================================
-- Onboarding: the platform admin creates a restaurant with a temporary owner
-- password. The owner must change it at first sign-in; it expires unused.
-- =============================================================================
CREATE OR REPLACE FUNCTION plat.tenant_create(
    p_name text, p_slug text, p_currency text, p_timezone text, p_branch_name text,
    p_owner_name text, p_owner_email text, p_password_hash text, p_temp_expires_at timestamptz,
    p_plan_code text, p_billing_cycle text, p_billing_email text
)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    v_plan core.subscription_plans%ROWTYPE;
    v_tenant uuid; v_user uuid; v_branch uuid;
BEGIN
    PERFORM plat._require_admin();
    IF p_password_hash IS NULL OR p_password_hash NOT LIKE '$argon2id$%' THEN
        RAISE EXCEPTION 'Password must be an Argon2id hash' USING ERRCODE = 'DC400';
    END IF;
    IF p_temp_expires_at IS NULL OR p_temp_expires_at <= now() THEN
        RAISE EXCEPTION 'Temporary password needs a future expiry' USING ERRCODE = 'DC400';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = p_timezone) THEN
        RAISE EXCEPTION 'Unknown timezone %', p_timezone USING ERRCODE = 'DC400', HINT = 'timezone';
    END IF;
    IF p_billing_cycle NOT IN ('monthly', 'yearly') THEN
        RAISE EXCEPTION 'Invalid billing cycle' USING ERRCODE = 'DC400', HINT = 'billingCycle';
    END IF;
    SELECT * INTO v_plan FROM core.subscription_plans WHERE code = p_plan_code AND is_active;
    IF NOT FOUND THEN RAISE EXCEPTION 'Unknown or inactive plan' USING ERRCODE = 'DC400', HINT = 'planCode'; END IF;

    BEGIN
        INSERT INTO core.tenants (name, slug, plan_id, plan_expires_at, currency, billing_cycle, billing_email, subscription_status)
        VALUES (trim(p_name), lower(p_slug), v_plan.id,
                -- Paid plan without a trial: paid until today, so the first invoice starts now.
                CASE WHEN v_plan.trial_days > 0 OR v_plan.price_monthly > 0 OR v_plan.price_yearly > 0
                     THEN now() + make_interval(days => v_plan.trial_days) END,
                upper(p_currency), p_billing_cycle, nullif(lower(trim(p_billing_email)), ''),
                CASE WHEN v_plan.trial_days > 0 THEN 'trialing' ELSE 'active' END)
        RETURNING id INTO v_tenant;
    EXCEPTION WHEN unique_violation THEN
        RAISE EXCEPTION 'This restaurant URL is already taken' USING ERRCODE = 'DC409', HINT = 'slug_taken';
    END;

    BEGIN
        INSERT INTO core.users (tenant_id, email, password_hash, full_name, role_code, status,
                                password_changed_at, must_change_password, password_expires_at)
        VALUES (v_tenant, lower(trim(p_owner_email)), p_password_hash, trim(p_owner_name), 'owner', 'active',
                now(), true, p_temp_expires_at)
        RETURNING id INTO v_user;
    EXCEPTION WHEN unique_violation THEN
        RAISE EXCEPTION 'An account with this email already exists' USING ERRCODE = 'DC409', HINT = 'email_taken';
    END;

    INSERT INTO core.branches (tenant_id, name, timezone) VALUES (v_tenant, trim(p_branch_name), p_timezone)
    RETURNING id INTO v_branch;
    INSERT INTO core.user_branch_assignments (tenant_id, user_id, branch_id) VALUES (v_tenant, v_user, v_branch);

    PERFORM plat._audit('platform.tenant_created', v_tenant,
                        jsonb_build_object('slug', lower(p_slug), 'plan', v_plan.code, 'ownerEmail', lower(trim(p_owner_email))));
    RETURN jsonb_build_object('tenantId', v_tenant, 'userId', v_user, 'branchId', v_branch);
END $$;

-- Issue a temporary password for any user of any restaurant (support request).
-- Signs the user out everywhere; they must choose a new password at sign-in.
CREATE OR REPLACE FUNCTION plat.user_reset_password(p_user_id uuid, p_password_hash text, p_expires_at timestamptz)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_u core.users%ROWTYPE; v_tenant_name text;
BEGIN
    PERFORM plat._require_admin();
    IF p_password_hash IS NULL OR p_password_hash NOT LIKE '$argon2id$%' THEN
        RAISE EXCEPTION 'Password must be an Argon2id hash' USING ERRCODE = 'DC400';
    END IF;
    IF p_expires_at IS NULL OR p_expires_at <= now() THEN
        RAISE EXCEPTION 'Temporary password needs a future expiry' USING ERRCODE = 'DC400';
    END IF;
    SELECT * INTO v_u FROM core.users WHERE id = p_user_id AND archived_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'User not found' USING ERRCODE = 'DC404'; END IF;
    IF v_u.status = 'disabled' THEN
        RAISE EXCEPTION 'This user is disabled. Re-enable them first.' USING ERRCODE = 'DC422', HINT = 'user_disabled';
    END IF;
    SELECT name INTO v_tenant_name FROM core.tenants WHERE id = v_u.tenant_id;

    UPDATE core.users
       SET password_hash = p_password_hash, password_changed_at = now(), status = 'active',
           must_change_password = true, password_expires_at = p_expires_at,
           failed_login_count = 0, locked_until = NULL
     WHERE id = p_user_id;
    -- Signed out everywhere, and open screens are told at once (V033).
    PERFORM core.end_sessions(p_user_id, 'password_reset');

    PERFORM plat._audit_entity('platform.user_password_reset', v_u.tenant_id, 'user', v_u.id,
                               jsonb_build_object('email', v_u.email));
    RETURN jsonb_build_object('userId', v_u.id, 'email', v_u.email, 'fullName', v_u.full_name,
                              'tenantId', v_u.tenant_id, 'tenantName', v_tenant_name);
END $$;

-- =============================================================================
-- Subscription
-- =============================================================================
CREATE OR REPLACE FUNCTION plat.tenant_subscription_update(
    p_id uuid, p_plan_code text, p_billing_cycle text, p_billing_email text, p_paid_through timestamptz
)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_t core.tenants%ROWTYPE; v_plan core.subscription_plans%ROWTYPE; v_old text;
BEGIN
    PERFORM plat._require_admin();
    SELECT * INTO v_t FROM core.tenants WHERE id = p_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Tenant not found' USING ERRCODE = 'DC404'; END IF;
    IF v_t.subscription_status = 'cancelled' THEN
        RAISE EXCEPTION 'This membership is cancelled. Resume it first.' USING ERRCODE = 'DC422', HINT = 'membership_ended';
    END IF;
    IF p_billing_cycle NOT IN ('monthly', 'yearly') THEN
        RAISE EXCEPTION 'Invalid billing cycle' USING ERRCODE = 'DC400', HINT = 'billingCycle';
    END IF;
    -- Inactive plans can be kept by existing members but not newly assigned.
    SELECT * INTO v_plan FROM core.subscription_plans WHERE code = p_plan_code AND (is_active OR id = v_t.plan_id);
    IF NOT FOUND THEN RAISE EXCEPTION 'Unknown or inactive plan' USING ERRCODE = 'DC400', HINT = 'planCode'; END IF;
    SELECT code INTO v_old FROM core.subscription_plans WHERE id = v_t.plan_id;

    UPDATE core.tenants
       SET plan_id = v_plan.id, billing_cycle = p_billing_cycle,
           billing_email = nullif(lower(trim(p_billing_email)), ''),
           plan_expires_at = coalesce(p_paid_through, plan_expires_at,
                                      CASE WHEN v_plan.id <> v_t.plan_id AND (v_plan.price_monthly > 0 OR v_plan.price_yearly > 0) THEN now() END),
           subscription_status = CASE
               WHEN v_plan.price_monthly = 0 AND v_plan.price_yearly = 0 THEN 'trialing'
               WHEN subscription_status = 'trialing' THEN 'active'
               ELSE subscription_status END
     WHERE id = p_id;

    PERFORM plat._audit('platform.tenant_plan', p_id,
                        jsonb_build_object('from', v_old, 'plan', v_plan.code, 'billingCycle', p_billing_cycle,
                                           'paidThrough', p_paid_through));
END $$;

-- End every staff session and void unpaid invoices of a tenant whose membership ended.
CREATE OR REPLACE FUNCTION plat._end_membership(p_id uuid, p_reason text)
RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    UPDATE core.tenants
       SET subscription_status = 'cancelled', status = 'closed', cancel_at_period_end = false,
           cancelled_at = coalesce(cancelled_at, now()), cancel_reason = coalesce(cancel_reason, p_reason)
     WHERE id = p_id;
    UPDATE core.platform_invoices SET status = 'void', void_reason = 'Membership cancelled', updated_at = now()
     WHERE tenant_id = p_id AND status = 'open';
    UPDATE core.refresh_tokens SET revoked_at = now(), revoked_reason = 'membership_ended'
     WHERE tenant_id = p_id AND revoked_at IS NULL;
$$;
REVOKE EXECUTE ON FUNCTION plat._end_membership(uuid, text) FROM dinecore_app;

-- p_mode: 'period_end' keeps access until the paid-through date, 'immediate'
-- closes the restaurant now (staff are signed out, guests cannot order).
CREATE OR REPLACE FUNCTION plat.tenant_cancel(p_id uuid, p_mode text, p_reason text)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_t core.tenants%ROWTYPE; v_mode text := p_mode;
BEGIN
    PERFORM plat._require_admin();
    IF p_mode NOT IN ('period_end', 'immediate') THEN
        RAISE EXCEPTION 'Invalid cancellation mode' USING ERRCODE = 'DC400', HINT = 'mode';
    END IF;
    IF p_reason IS NULL OR length(trim(p_reason)) < 3 THEN
        RAISE EXCEPTION 'A reason is required' USING ERRCODE = 'DC400', HINT = 'reason';
    END IF;
    SELECT * INTO v_t FROM core.tenants WHERE id = p_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Tenant not found' USING ERRCODE = 'DC404'; END IF;
    IF v_t.subscription_status = 'cancelled' THEN
        RAISE EXCEPTION 'This membership is already cancelled' USING ERRCODE = 'DC409', HINT = 'already_cancelled';
    END IF;
    -- Nothing paid ahead: "at period end" means now.
    IF v_mode = 'period_end' AND (v_t.plan_expires_at IS NULL OR v_t.plan_expires_at <= now()) THEN
        v_mode := 'immediate';
    END IF;

    IF v_mode = 'period_end' THEN
        UPDATE core.tenants SET cancel_at_period_end = true, cancelled_at = now(), cancel_reason = trim(p_reason)
         WHERE id = p_id;
        UPDATE core.platform_invoices SET status = 'void', void_reason = 'Membership cancelled', updated_at = now()
         WHERE tenant_id = p_id AND status = 'open' AND period_start >= v_t.plan_expires_at::date;
    ELSE
        UPDATE core.tenants SET cancelled_at = now(), cancel_reason = trim(p_reason) WHERE id = p_id;
        PERFORM plat._end_membership(p_id, trim(p_reason));
    END IF;

    PERFORM plat._audit('platform.membership_cancelled', p_id,
                        jsonb_build_object('mode', v_mode, 'reason', trim(p_reason)));
    RETURN jsonb_build_object('mode', v_mode,
                              'effectiveAt', CASE WHEN v_mode = 'immediate' THEN now() ELSE v_t.plan_expires_at END);
END $$;

CREATE OR REPLACE FUNCTION plat.tenant_resume(p_id uuid, p_reason text)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_t core.tenants%ROWTYPE; v_free boolean;
BEGIN
    PERFORM plat._require_admin();
    IF p_reason IS NULL OR length(trim(p_reason)) < 3 THEN
        RAISE EXCEPTION 'A reason is required' USING ERRCODE = 'DC400', HINT = 'reason';
    END IF;
    SELECT * INTO v_t FROM core.tenants WHERE id = p_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Tenant not found' USING ERRCODE = 'DC404'; END IF;
    IF NOT v_t.cancel_at_period_end AND v_t.subscription_status <> 'cancelled' THEN
        RAISE EXCEPTION 'This membership is not cancelled' USING ERRCODE = 'DC409', HINT = 'not_cancelled';
    END IF;
    SELECT price_monthly = 0 AND price_yearly = 0 INTO v_free FROM core.subscription_plans WHERE id = v_t.plan_id;

    UPDATE core.tenants
       SET cancel_at_period_end = false, cancelled_at = NULL, cancel_reason = NULL,
           status = CASE WHEN subscription_status = 'cancelled' THEN 'active' ELSE status END,
           subscription_status = CASE WHEN subscription_status <> 'cancelled' THEN subscription_status
                                      WHEN v_free THEN 'trialing' ELSE 'active' END
     WHERE id = p_id;
    PERFORM plat._audit('platform.membership_resumed', p_id, jsonb_build_object('reason', trim(p_reason)));
END $$;

-- Housekeeping, run by the API every few minutes (no admin context needed):
--   * memberships cancelled "at period end" whose period has ended are closed
--   * members with an overdue invoice, or whose paid period is over, become past_due, and recover once paid
CREATE OR REPLACE FUNCTION sys.platform_subscriptions_refresh()
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_id uuid; v_closed int := 0; v_past int; v_recovered int;
BEGIN
    FOR v_id IN SELECT id FROM core.tenants
                 WHERE cancel_at_period_end AND plan_expires_at <= now() AND subscription_status <> 'cancelled'
                 FOR UPDATE SKIP LOCKED LOOP
        PERFORM plat._end_membership(v_id, 'Cancelled at period end');
        INSERT INTO core.audit_logs (tenant_id, actor_type, action, entity_type, entity_id, data)
        VALUES (v_id, 'system', 'platform.membership_ended', 'tenant', v_id, '{"mode":"period_end"}');
        v_closed := v_closed + 1;
    END LOOP;

    UPDATE core.tenants t SET subscription_status = 'past_due'
     WHERE t.subscription_status IN ('active', 'trialing') AND t.status <> 'closed'
       AND (core.plan_state(t) IN ('grace', 'ended') AND core.plan_is_paid(t.plan_id)
            OR EXISTS (SELECT 1 FROM core.platform_invoices i
                        WHERE i.tenant_id = t.id AND i.status = 'open' AND i.due_date < current_date));
    GET DIAGNOSTICS v_past = ROW_COUNT;

    UPDATE core.tenants t SET subscription_status = 'active'
     WHERE t.subscription_status = 'past_due'
       AND NOT (core.plan_state(t) IN ('grace', 'ended') AND core.plan_is_paid(t.plan_id))
       AND NOT EXISTS (SELECT 1 FROM core.platform_invoices i
                       WHERE i.tenant_id = t.id AND i.status = 'open' AND i.due_date < current_date);
    GET DIAGNOSTICS v_recovered = ROW_COUNT;

    RETURN jsonb_build_object('closed', v_closed, 'pastDue', v_past, 'recovered', v_recovered);
END $$;

-- =============================================================================
-- Platform invoices
-- =============================================================================
CREATE OR REPLACE FUNCTION plat._invoice_doc(i core.platform_invoices)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT jsonb_build_object(
        'id', i.id, 'number', i.number, 'tenantId', i.tenant_id,
        'tenantName', (SELECT name FROM core.tenants WHERE id = i.tenant_id),
        'planCode', i.plan_code, 'billingCycle', i.billing_cycle, 'description', i.description,
        'periodStart', i.period_start, 'periodEnd', i.period_end,
        'amount', i.amount::text, 'currency', i.currency,
        'issuedAt', i.issued_at, 'dueDate', i.due_date, 'status', i.status,
        'overdue', i.status = 'open' AND i.due_date < current_date,
        'daysOverdue', CASE WHEN i.status = 'open' AND i.due_date < current_date THEN current_date - i.due_date ELSE 0 END,
        'paidAt', i.paid_at, 'paymentMethod', i.payment_method, 'paymentReference', i.payment_reference,
        'voidReason', i.void_reason, 'notes', i.notes,
        'reminderCount', i.reminder_count, 'lastReminderAt', i.last_reminder_at)
$$;
REVOKE EXECUTE ON FUNCTION plat._invoice_doc(core.platform_invoices) FROM dinecore_app;

-- Next period's invoice for one tenant. Internal (callers check the admin).
CREATE OR REPLACE FUNCTION plat._invoice_create(p_tenant uuid, p_due_days int, p_notes text)
RETURNS core.platform_invoices
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_t core.tenants%ROWTYPE; v_p core.subscription_plans%ROWTYPE;
    v_start date; v_end date; v_amount numeric; v_row core.platform_invoices%ROWTYPE;
BEGIN
    SELECT * INTO v_t FROM core.tenants WHERE id = p_tenant FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Tenant not found' USING ERRCODE = 'DC404'; END IF;
    IF v_t.status = 'closed' OR v_t.subscription_status = 'cancelled' THEN
        RAISE EXCEPTION 'This membership has ended' USING ERRCODE = 'DC422', HINT = 'membership_ended';
    END IF;
    SELECT * INTO v_p FROM core.subscription_plans WHERE id = v_t.plan_id;
    v_amount := CASE v_t.billing_cycle WHEN 'yearly' THEN v_p.price_yearly ELSE v_p.price_monthly END;
    IF v_amount <= 0 THEN
        RAISE EXCEPTION 'The % plan is free, so there is nothing to invoice', v_p.name USING ERRCODE = 'DC422', HINT = 'free_plan';
    END IF;

    IF EXISTS (SELECT 1 FROM core.platform_invoices WHERE tenant_id = p_tenant AND status = 'open') THEN
        RAISE EXCEPTION 'This restaurant already has an unpaid invoice' USING ERRCODE = 'DC409', HINT = 'open_invoice_exists';
    END IF;

    -- The next period starts where the last invoice (or the paid-through date) ends.
    SELECT max(period_end) INTO v_start FROM core.platform_invoices WHERE tenant_id = p_tenant AND status <> 'void';
    v_start := coalesce(v_start, v_t.plan_expires_at::date, current_date);
    IF v_start < current_date - 31 THEN v_start := current_date; END IF;   -- long lapse: restart today
    v_end := (v_start + CASE v_t.billing_cycle WHEN 'yearly' THEN interval '1 year' ELSE interval '1 month' END)::date;
    IF v_t.cancel_at_period_end AND v_t.plan_expires_at IS NOT NULL AND v_start >= v_t.plan_expires_at::date THEN
        RAISE EXCEPTION 'This membership ends at the current period' USING ERRCODE = 'DC422', HINT = 'membership_ending';
    END IF;

    BEGIN
        INSERT INTO core.platform_invoices
            (tenant_id, number, plan_code, billing_cycle, description, period_start, period_end, amount, currency,
             due_date, notes, created_by)
        VALUES (p_tenant,
                'DC-' || to_char(current_date, 'YYYY') || '-' || lpad(nextval('core.platform_invoice_seq')::text, 5, '0'),
                v_p.code, v_t.billing_cycle,
                v_p.name || ' plan · ' || initcap(v_t.billing_cycle) || ' · '
                    || to_char(v_start, 'DD Mon YYYY') || ' – ' || to_char(v_end - 1, 'DD Mon YYYY'),
                v_start, v_end, v_amount, v_p.currency,
                current_date + least(greatest(coalesce(p_due_days, 7), 0), 90),
                nullif(trim(p_notes), ''), core.ctx_platform_admin_id())
        RETURNING * INTO v_row;
    EXCEPTION WHEN unique_violation THEN
        RAISE EXCEPTION 'An invoice for this period already exists' USING ERRCODE = 'DC409', HINT = 'invoice_exists';
    END;
    RETURN v_row;
END $$;
REVOKE EXECUTE ON FUNCTION plat._invoice_create(uuid, int, text) FROM dinecore_app;

CREATE OR REPLACE FUNCTION plat.invoice_generate(p_tenant uuid, p_due_days int, p_notes text)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v core.platform_invoices%ROWTYPE;
BEGIN
    PERFORM plat._require_admin();
    v := plat._invoice_create(p_tenant, p_due_days, p_notes);
    PERFORM plat._audit_entity('platform.invoice_issued', p_tenant, 'platform_invoice', v.id,
                               jsonb_build_object('number', v.number, 'amount', v.amount::text, 'currency', v.currency,
                                                  'dueDate', v.due_date));
    RETURN plat._invoice_doc(v);
END $$;

-- Invoice every paying member whose paid period ends within p_days_ahead days
-- and who has no unpaid invoice yet. Safe to run repeatedly.
CREATE OR REPLACE FUNCTION plat.invoices_generate_due(p_days_ahead int, p_due_days int)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_id uuid; v core.platform_invoices%ROWTYPE; v_count int := 0; v_items jsonb := '[]';
BEGIN
    PERFORM plat._require_admin();
    FOR v_id IN
        SELECT t.id FROM core.tenants t JOIN core.subscription_plans p ON p.id = t.plan_id
         WHERE t.status <> 'closed' AND t.subscription_status <> 'cancelled' AND NOT t.cancel_at_period_end
           AND (CASE t.billing_cycle WHEN 'yearly' THEN p.price_yearly ELSE p.price_monthly END) > 0
           AND (t.plan_expires_at IS NULL OR t.plan_expires_at <= now() + make_interval(days => least(greatest(coalesce(p_days_ahead, 7), 0), 60)))
           AND NOT EXISTS (SELECT 1 FROM core.platform_invoices i WHERE i.tenant_id = t.id AND i.status = 'open')
         ORDER BY t.created_at
    LOOP
        v := plat._invoice_create(v_id, p_due_days, NULL);
        PERFORM plat._audit_entity('platform.invoice_issued', v_id, 'platform_invoice', v.id,
                                   jsonb_build_object('number', v.number, 'amount', v.amount::text, 'currency', v.currency,
                                                      'dueDate', v.due_date, 'bulk', true));
        v_items := v_items || jsonb_build_array(plat._invoice_doc(v));
        v_count := v_count + 1;
    END LOOP;
    RETURN jsonb_build_object('created', v_count, 'items', v_items);
END $$;

-- p_filter: open | overdue | due_soon | paid | void | NULL (all)
CREATE OR REPLACE FUNCTION plat.invoices_list(p_filter text, p_tenant uuid, p_search text, p_limit int, p_offset int)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM plat._require_admin();
    RETURN (
        WITH f AS (
            SELECT i.id, i.status, i.due_date, i.issued_at
              FROM core.platform_invoices i JOIN core.tenants t ON t.id = i.tenant_id
             WHERE (p_tenant IS NULL OR i.tenant_id = p_tenant)
               AND (p_search IS NULL OR i.number ILIKE '%' || p_search || '%' OR t.name ILIKE '%' || p_search || '%')
               AND CASE p_filter
                       WHEN 'open'     THEN i.status = 'open'
                       WHEN 'overdue'  THEN i.status = 'open' AND i.due_date < current_date
                       WHEN 'due_soon' THEN i.status = 'open' AND i.due_date BETWEEN current_date AND current_date + 7
                       WHEN 'paid'     THEN i.status = 'paid'
                       WHEN 'void'     THEN i.status = 'void'
                       ELSE true END),
        page AS (
            SELECT f.id FROM f
             ORDER BY (f.status = 'open') DESC, CASE WHEN f.status = 'open' THEN f.due_date END, f.issued_at DESC
             LIMIT least(greatest(coalesce(p_limit, 50), 1), 200) OFFSET greatest(coalesce(p_offset, 0), 0))
        SELECT jsonb_build_object(
            'total', (SELECT count(*) FROM f),
            'items', coalesce((SELECT jsonb_agg(plat._invoice_doc(x) || jsonb_build_object(
                                        'billingEmail', coalesce(t.billing_email, (SELECT u.email FROM core.users u
                                            WHERE u.tenant_id = t.id AND u.role_code = 'owner' AND u.archived_at IS NULL
                                            ORDER BY u.created_at LIMIT 1)),
                                        'tenantStatus', t.status, 'subscriptionStatus', t.subscription_status)
                                        ORDER BY (x.status = 'open') DESC,
                                                 CASE WHEN x.status = 'open' THEN x.due_date END,
                                                 x.issued_at DESC)
                               FROM core.platform_invoices x JOIN core.tenants t ON t.id = x.tenant_id
                               WHERE x.id IN (SELECT id FROM page)), '[]')));
END $$;

CREATE OR REPLACE FUNCTION plat.invoice_record_payment(
    p_id uuid, p_method text, p_reference text, p_paid_at timestamptz, p_notes text
)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v core.platform_invoices%ROWTYPE;
BEGIN
    PERFORM plat._require_admin();
    SELECT * INTO v FROM core.platform_invoices WHERE id = p_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Invoice not found' USING ERRCODE = 'DC404'; END IF;
    IF v.status <> 'open' THEN
        RAISE EXCEPTION 'Only unpaid invoices can be marked as paid' USING ERRCODE = 'DC409', HINT = 'invoice_not_open';
    END IF;
    IF p_paid_at IS NOT NULL AND p_paid_at > now() + interval '1 day' THEN
        RAISE EXCEPTION 'Payment date cannot be in the future' USING ERRCODE = 'DC400', HINT = 'paidAt';
    END IF;

    UPDATE core.platform_invoices
       SET status = 'paid', paid_at = coalesce(p_paid_at, now()), payment_method = p_method,
           payment_reference = nullif(trim(p_reference), ''),
           notes = coalesce(nullif(trim(p_notes), ''), notes), updated_at = now()
     WHERE id = p_id
    RETURNING * INTO v;

    -- Paying extends the membership to the end of the invoiced period.
    UPDATE core.tenants t
       SET plan_expires_at = greatest(coalesce(t.plan_expires_at, '-infinity'), v.period_end::timestamptz),
           subscription_status = CASE
               WHEN t.subscription_status = 'cancelled' THEN 'cancelled'
               WHEN EXISTS (SELECT 1 FROM core.platform_invoices i WHERE i.tenant_id = t.id AND i.status = 'open'
                            AND i.due_date < current_date) THEN 'past_due'
               ELSE 'active' END
     WHERE t.id = v.tenant_id;

    -- "Until the bill is paid" messages and pauses end with the last open invoice,
    -- and are deleted (R__83: messages are not kept once over).
    DELETE FROM core.platform_notices
     WHERE tenant_id = v.tenant_id AND until_paid
       AND NOT EXISTS (SELECT 1 FROM core.platform_invoices WHERE tenant_id = v.tenant_id AND status = 'open');

    PERFORM plat._audit_entity('platform.invoice_paid', v.tenant_id, 'platform_invoice', v.id,
                               jsonb_build_object('number', v.number, 'amount', v.amount::text, 'currency', v.currency,
                                                  'method', p_method, 'reference', v.payment_reference));
    RETURN plat._invoice_doc(v);
END $$;

CREATE OR REPLACE FUNCTION plat.invoice_void(p_id uuid, p_reason text)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v core.platform_invoices%ROWTYPE;
BEGIN
    PERFORM plat._require_admin();
    IF p_reason IS NULL OR length(trim(p_reason)) < 3 THEN
        RAISE EXCEPTION 'A reason is required' USING ERRCODE = 'DC400', HINT = 'reason';
    END IF;
    SELECT * INTO v FROM core.platform_invoices WHERE id = p_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Invoice not found' USING ERRCODE = 'DC404'; END IF;
    IF v.status <> 'open' THEN
        RAISE EXCEPTION 'Only unpaid invoices can be voided' USING ERRCODE = 'DC409', HINT = 'invoice_not_open';
    END IF;
    UPDATE core.platform_invoices SET status = 'void', void_reason = trim(p_reason), updated_at = now()
     WHERE id = p_id RETURNING * INTO v;
    PERFORM plat._audit_entity('platform.invoice_voided', v.tenant_id, 'platform_invoice', v.id,
                               jsonb_build_object('number', v.number, 'reason', trim(p_reason)));
    RETURN plat._invoice_doc(v);
END $$;

-- Who to remind. p_ids NULL = every overdue invoice not reminded in the last
-- 20 hours (the "remind all overdue" button and the daily job).
CREATE OR REPLACE FUNCTION plat.invoice_reminders_prepare(p_ids uuid[])
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM plat._require_admin();
    RETURN coalesce((
        SELECT jsonb_agg(plat._invoice_doc(i) || jsonb_build_object(
                   'toEmail', coalesce(t.billing_email, o.email),
                   'toName', coalesce(o.full_name, t.name)) ORDER BY i.due_date)
          FROM core.platform_invoices i
          JOIN core.tenants t ON t.id = i.tenant_id
          LEFT JOIN LATERAL (SELECT u.email, u.full_name FROM core.users u
                              WHERE u.tenant_id = t.id AND u.role_code = 'owner' AND u.archived_at IS NULL
                              ORDER BY u.created_at LIMIT 1) o ON true
         WHERE i.status = 'open'
           AND CASE WHEN p_ids IS NULL
                    THEN i.due_date < current_date
                         AND (i.last_reminder_at IS NULL OR i.last_reminder_at < now() - interval '20 hours')
                    ELSE i.id = ANY (p_ids) END
           AND coalesce(t.billing_email, o.email) IS NOT NULL), '[]');
END $$;

CREATE OR REPLACE FUNCTION plat.invoice_mark_reminded(p_id uuid, p_to text)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v core.platform_invoices%ROWTYPE;
BEGIN
    PERFORM plat._require_admin();
    UPDATE core.platform_invoices SET reminder_count = reminder_count + 1, last_reminder_at = now(), updated_at = now()
     WHERE id = p_id AND status = 'open' RETURNING * INTO v;
    IF NOT FOUND THEN RAISE EXCEPTION 'Invoice not found' USING ERRCODE = 'DC404'; END IF;
    PERFORM plat._audit_entity('platform.invoice_reminder', v.tenant_id, 'platform_invoice', v.id,
                               jsonb_build_object('number', v.number, 'to', p_to, 'count', v.reminder_count));
END $$;

-- =============================================================================
-- Per-tenant email provider (Brevo / SendGrid / SMTP)
-- =============================================================================
-- p_secret_enc NULL = keep the stored key (only allowed when the provider is unchanged).
CREATE OR REPLACE FUNCTION plat.email_settings_save(
    p_tenant uuid, p_provider text, p_from_email text, p_from_name text, p_reply_to text,
    p_secret_enc text, p_secret_hint text,
    p_smtp_host text, p_smtp_port int, p_smtp_secure boolean, p_smtp_user text, p_is_enabled boolean
)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_old core.tenant_email_settings%ROWTYPE; v_smtp boolean := p_provider = 'smtp';
BEGIN
    PERFORM plat._require_admin();
    IF NOT EXISTS (SELECT 1 FROM core.tenants WHERE id = p_tenant) THEN
        RAISE EXCEPTION 'Tenant not found' USING ERRCODE = 'DC404';
    END IF;
    IF p_provider NOT IN ('brevo', 'sendgrid', 'smtp') THEN
        RAISE EXCEPTION 'Unsupported provider' USING ERRCODE = 'DC400', HINT = 'provider';
    END IF;
    SELECT * INTO v_old FROM core.tenant_email_settings WHERE tenant_id = p_tenant FOR UPDATE;
    IF p_secret_enc IS NULL AND (NOT FOUND OR v_old.provider <> p_provider) THEN
        RAISE EXCEPTION 'Enter the API key or password for this provider' USING ERRCODE = 'DC400', HINT = 'secret';
    END IF;

    INSERT INTO core.tenant_email_settings AS e
        (tenant_id, provider, from_email, from_name, reply_to, secret_enc, secret_hint,
         smtp_host, smtp_port, smtp_secure, smtp_user, is_enabled, updated_by)
    VALUES (p_tenant, p_provider, lower(trim(p_from_email)), trim(p_from_name), nullif(lower(trim(p_reply_to)), ''),
            coalesce(p_secret_enc, v_old.secret_enc), coalesce(p_secret_hint, v_old.secret_hint),
            CASE WHEN v_smtp THEN p_smtp_host END, CASE WHEN v_smtp THEN p_smtp_port END,
            v_smtp AND coalesce(p_smtp_secure, false), CASE WHEN v_smtp THEN nullif(trim(p_smtp_user), '') END,
            coalesce(p_is_enabled, true), core.ctx_platform_admin_id())
    ON CONFLICT (tenant_id) DO UPDATE SET
        provider = EXCLUDED.provider, from_email = EXCLUDED.from_email, from_name = EXCLUDED.from_name,
        reply_to = EXCLUDED.reply_to, secret_enc = EXCLUDED.secret_enc, secret_hint = EXCLUDED.secret_hint,
        smtp_host = EXCLUDED.smtp_host, smtp_port = EXCLUDED.smtp_port, smtp_secure = EXCLUDED.smtp_secure,
        smtp_user = EXCLUDED.smtp_user, is_enabled = EXCLUDED.is_enabled, updated_by = EXCLUDED.updated_by,
        last_test_at = NULL, last_test_ok = NULL, last_error = NULL, updated_at = now();

    PERFORM plat._audit('platform.email_settings_saved', p_tenant,
                        jsonb_build_object('provider', p_provider, 'fromEmail', lower(trim(p_from_email)),
                                           'keyChanged', p_secret_enc IS NOT NULL, 'enabled', coalesce(p_is_enabled, true)));
END $$;

CREATE OR REPLACE FUNCTION plat.email_settings_delete(p_tenant uuid)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM plat._require_admin();
    DELETE FROM core.tenant_email_settings WHERE tenant_id = p_tenant;
    IF FOUND THEN
        PERFORM plat._audit('platform.email_settings_removed', p_tenant, '{}');
    END IF;
END $$;

-- The stored (encrypted) configuration, for a test send from the console.
CREATE OR REPLACE FUNCTION plat.email_settings_secret(p_tenant uuid)
RETURNS TABLE (provider text, from_email text, from_name text, reply_to text, secret_enc text,
               smtp_host text, smtp_port int, smtp_secure boolean, smtp_user text)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
BEGIN
    PERFORM plat._require_admin();
    RETURN QUERY SELECT e.provider, e.from_email, e.from_name, e.reply_to, e.secret_enc,
                        e.smtp_host, e.smtp_port, e.smtp_secure, e.smtp_user
                   FROM core.tenant_email_settings e WHERE e.tenant_id = p_tenant;
END $$;

CREATE OR REPLACE FUNCTION plat.email_settings_test_result(p_tenant uuid, p_ok boolean, p_error text)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM plat._require_admin();
    UPDATE core.tenant_email_settings
       SET last_test_at = now(), last_test_ok = p_ok, last_error = CASE WHEN p_ok THEN NULL ELSE left(p_error, 500) END
     WHERE tenant_id = p_tenant;
    PERFORM plat._audit('platform.email_test', p_tenant, jsonb_build_object('ok', p_ok));
END $$;

-- Used by the API mailer when it sends an email on behalf of a restaurant
-- (staff invitations, password resets). Disabled settings fall back to the
-- platform's own mail server.
CREATE OR REPLACE FUNCTION sys.tenant_email_config(p_tenant uuid)
RETURNS TABLE (provider text, from_email text, from_name text, reply_to text, secret_enc text,
               smtp_host text, smtp_port int, smtp_secure boolean, smtp_user text, updated_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT e.provider, e.from_email, e.from_name, e.reply_to, e.secret_enc,
           e.smtp_host, e.smtp_port, e.smtp_secure, e.smtp_user, e.updated_at
      FROM core.tenant_email_settings e
     WHERE e.tenant_id = p_tenant AND e.is_enabled
$$;

COMMIT;
