-- =============================================================================
-- WhatsApp notifications: consent, queueing from business events, settings,
-- and the sender's claim / mark / stop / purge entry points.
-- Repeatable. Run as dinecore_owner (core.* / sys.* parts), then dinecore_exec (app.*).
--
-- A message is queued ONLY when all of these hold, inside the business
-- transaction: the restaurant enabled WhatsApp and that kind of message, the
-- phone has an active opt-in, and the phone belongs to this table / booking.
-- Consent is checked again when the message is sent.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

-- -----------------------------------------------------------------------------
-- core: queueing (owner; runs inside the outbox trigger)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION core._wa_queue(
    p_tenant uuid, p_branch uuid, p_phone text, p_kind text, p_params jsonb, p_dedupe text
) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF p_phone IS NULL OR NOT core.tenant_module_on(p_tenant, 'whatsapp') OR NOT EXISTS (
        SELECT 1 FROM core.whatsapp_contacts c WHERE c.tenant_id = p_tenant AND c.phone = p_phone AND c.opted_in) THEN
        RETURN;
    END IF;
    INSERT INTO core.whatsapp_messages (tenant_id, branch_id, phone, phone_hint, kind, params, dedupe_key)
    VALUES (p_tenant, p_branch, p_phone, '…' || right(p_phone, 4), p_kind, p_params, p_dedupe)
    ON CONFLICT (tenant_id, dedupe_key) DO NOTHING;
END $$;
REVOKE EXECUTE ON FUNCTION core._wa_queue(uuid, uuid, text, text, jsonb, text) FROM PUBLIC, dinecore_exec, dinecore_app;

CREATE OR REPLACE FUNCTION core.tg_whatsapp_enqueue() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    s       core.tenant_whatsapp_settings%ROWTYPE;
    v_o     core.orders%ROWTYPE;
    v_b     core.bills%ROWTYPE;
    v_r     core.reservations%ROWTYPE;
    v_rest  text; v_tz text; v_table text; v_kind text; v_params jsonb; v_phone text; v_action text;
BEGIN
    SELECT * INTO s FROM core.tenant_whatsapp_settings WHERE tenant_id = NEW.tenant_id AND is_enabled;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT name INTO v_rest FROM core.tenants WHERE id = NEW.tenant_id;

    -- Order updates go to the guest who ordered (or, for waiter orders, everyone at the table who opted in).
    IF NEW.topic IN ('order.created', 'order.ready', 'order.cancelled') THEN
        IF NOT s.send_order_updates THEN RETURN NULL; END IF;
        IF NEW.topic = 'order.created' AND coalesce((NEW.payload->>'held')::boolean, false) THEN RETURN NULL; END IF;
        SELECT * INTO v_o FROM core.orders WHERE id = (NEW.payload->>'orderId')::uuid;
        IF NOT FOUND THEN RETURN NULL; END IF;
        SELECT label INTO v_table FROM core.tables WHERE id = v_o.table_id;
        v_kind := CASE NEW.topic WHEN 'order.created' THEN 'order_confirmed' WHEN 'order.ready' THEN 'order_ready' ELSE 'order_cancelled' END;
        v_params := jsonb_build_object('restaurant', v_rest, 'orderNumber', v_o.order_number, 'table', v_table);
        IF v_kind = 'order_confirmed' THEN
            v_params := v_params || jsonb_build_object('minutes', (
                SELECT coalesce(max(ceil(oi.fire_after_seconds / 60.0) + oi.prep_minutes), 10)::int
                  FROM core.order_items oi WHERE oi.order_id = v_o.id AND oi.status <> 'cancelled'));
        ELSIF v_kind = 'order_cancelled' THEN
            v_params := v_params || jsonb_build_object('reason', coalesce(v_o.cancel_reason, ''));
        END IF;
        FOR v_phone IN
            SELECT DISTINCT g.whatsapp_phone FROM core.session_guests g
             WHERE g.session_id = v_o.session_id AND g.whatsapp_phone IS NOT NULL
               AND (v_o.guest_id IS NULL OR g.id = v_o.guest_id)
        LOOP
            PERFORM core._wa_queue(NEW.tenant_id, v_o.branch_id, v_phone, v_kind, v_params,
                                   v_kind || ':' || v_o.id || ':' || v_phone);
        END LOOP;

    -- Receipt: once the bill is fully paid, to everyone at the table who opted in.
    ELSIF NEW.topic = 'payment.recorded' THEN
        IF NOT s.send_receipts OR NOT coalesce((NEW.payload->>'paid')::boolean, false) THEN RETURN NULL; END IF;
        SELECT * INTO v_b FROM core.bills WHERE id = (NEW.payload->>'billId')::uuid;
        IF NOT FOUND THEN RETURN NULL; END IF;
        SELECT br.timezone INTO v_tz FROM core.branches br WHERE br.id = v_b.branch_id;
        SELECT t.label INTO v_table FROM core.table_sessions ts JOIN core.tables t ON t.id = ts.table_id WHERE ts.id = v_b.session_id;
        v_params := jsonb_build_object(
            'restaurant', v_rest, 'billNumber', v_b.bill_number, 'table', v_table,
            'total', v_b.total::text, 'currency', (SELECT currency FROM core.tenants WHERE id = NEW.tenant_id),
            'date', to_char(coalesce(v_b.paid_at, now()) AT TIME ZONE v_tz, 'DD Mon YYYY, HH24:MI'),
            'items', coalesce((SELECT jsonb_agg(jsonb_build_object('d', bi.description, 'q', bi.quantity, 't', bi.line_total::text))
                                 FROM (SELECT * FROM core.bill_items WHERE bill_id = v_b.id LIMIT 40) bi), '[]'),
            'charges', coalesce((SELECT jsonb_agg(jsonb_build_object('n', c.name, 'a', c.amount::text) ORDER BY c.sort_order)
                                   FROM core.bill_charges c WHERE c.bill_id = v_b.id), '[]'));
        FOR v_phone IN
            SELECT DISTINCT g.whatsapp_phone FROM core.session_guests g
             WHERE g.session_id = v_b.session_id AND g.whatsapp_phone IS NOT NULL
        LOOP
            PERFORM core._wa_queue(NEW.tenant_id, v_b.branch_id, v_phone, 'receipt', v_params, 'receipt:' || v_b.id || ':' || v_phone);
        END LOOP;

    -- Bookings: confirmation (again after a change) and cancellation, to the guest who agreed.
    ELSIF NEW.topic = 'reservation.changed' THEN
        IF NOT s.send_reservations THEN RETURN NULL; END IF;
        v_action := NEW.payload->>'action';
        IF v_action NOT IN ('created', 'updated', 'cancelled') THEN RETURN NULL; END IF;
        SELECT * INTO v_r FROM core.reservations WHERE id = (NEW.payload->>'reservationId')::uuid;
        IF NOT FOUND OR v_r.whatsapp_phone IS NULL THEN RETURN NULL; END IF;
        SELECT br.timezone INTO v_tz FROM core.branches br WHERE br.id = v_r.branch_id;
        v_kind := CASE v_action WHEN 'cancelled' THEN 'reservation_cancelled' ELSE 'reservation_confirmed' END;
        v_params := jsonb_build_object(
            'restaurant', v_rest, 'name', v_r.guest_name, 'partySize', v_r.party_size,
            'when', to_char(v_r.starts_at AT TIME ZONE v_tz, 'Dy DD Mon, HH24:MI'),
            'branch', (SELECT name FROM core.branches WHERE id = v_r.branch_id));
        PERFORM core._wa_queue(NEW.tenant_id, v_r.branch_id, v_r.whatsapp_phone, v_kind, v_params,
                               v_kind || ':' || v_r.id || ':' || v_r.version);
    END IF;
    RETURN NULL;
END $$;

-- Record an opt-in / opt-out (current state + append-only evidence).
CREATE OR REPLACE FUNCTION core._wa_consent(
    p_tenant uuid, p_phone text, p_opt_in boolean, p_source text, p_wording text,
    p_session uuid, p_reservation uuid, p_actor uuid
) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    BEGIN
        INSERT INTO core.whatsapp_contacts AS c (tenant_id, phone, opted_in, stop_token)
        VALUES (p_tenant, p_phone, p_opt_in, replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''))
        ON CONFLICT (tenant_id, phone) DO UPDATE SET opted_in = EXCLUDED.opted_in, changed_at = now()
            WHERE c.opted_in IS DISTINCT FROM EXCLUDED.opted_in;
    EXCEPTION WHEN check_violation THEN
        RAISE EXCEPTION 'Enter the WhatsApp number with its country code' USING ERRCODE = 'DC400', HINT = 'phone_invalid';
    END;
    INSERT INTO core.consent_events (tenant_id, phone, action, source, wording, session_id, reservation_id, actor_user)
    VALUES (p_tenant, p_phone, CASE WHEN p_opt_in THEN 'opt_in' ELSE 'opt_out' END, p_source, left(p_wording, 400),
            p_session, p_reservation, p_actor);
END $$;
REVOKE EXECUTE ON FUNCTION core._wa_consent(uuid, text, boolean, text, text, uuid, uuid, uuid) FROM PUBLIC, dinecore_app;
GRANT EXECUTE ON FUNCTION core._wa_consent(uuid, text, boolean, text, text, uuid, uuid, uuid) TO dinecore_exec;

-- -----------------------------------------------------------------------------
-- sys: the API's sender and the public "stop" link
-- -----------------------------------------------------------------------------
-- Claim due messages (lease of 2 minutes). Messages whose consent or settings
-- went away since queueing are skipped here, never sent.
CREATE OR REPLACE FUNCTION sys.whatsapp_claim(p_limit int)
RETURNS TABLE (id uuid, tenant_id uuid, phone text, kind text, params jsonb, attempts int,
               provider text, sender_id text, account_id text, secret_enc text,
               template text, template_language text, stop_token text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
BEGIN
    UPDATE core.whatsapp_messages m SET status = 'skipped', error = 'No consent or WhatsApp is switched off', phone = NULL
     WHERE m.status IN ('queued', 'sending') AND m.next_attempt_at <= now()
       AND (NOT EXISTS (SELECT 1 FROM core.tenant_whatsapp_settings s WHERE s.tenant_id = m.tenant_id AND s.is_enabled)
            OR NOT EXISTS (SELECT 1 FROM core.whatsapp_contacts c WHERE c.tenant_id = m.tenant_id AND c.phone = m.phone AND c.opted_in));

    RETURN QUERY
    WITH due AS (
        SELECT m.id FROM core.whatsapp_messages m
         WHERE m.status IN ('queued', 'sending') AND m.next_attempt_at <= now()
         ORDER BY m.next_attempt_at
         LIMIT least(greatest(p_limit, 1), 100)
         FOR UPDATE SKIP LOCKED
    ), claimed AS (
        UPDATE core.whatsapp_messages m
           SET status = 'sending', attempts = m.attempts + 1, next_attempt_at = now() + interval '2 minutes'
          FROM due WHERE m.id = due.id
        RETURNING m.*
    )
    SELECT c.id, c.tenant_id, c.phone, c.kind, c.params, c.attempts,
           s.provider, s.sender_id, s.account_id, s.secret_enc,
           s.templates->>c.kind, s.template_language, ct.stop_token
      FROM claimed c
      JOIN core.tenant_whatsapp_settings s ON s.tenant_id = c.tenant_id
      JOIN core.whatsapp_contacts ct ON ct.tenant_id = c.tenant_id AND ct.phone = c.phone;
END $$;

-- Result of one send. Temporary failures retry with backoff (1, 2, 4, 8 min), at most 5 attempts.
CREATE OR REPLACE FUNCTION sys.whatsapp_mark(p_id uuid, p_ok boolean, p_provider text, p_provider_id text, p_error text, p_retry boolean)
RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    UPDATE core.whatsapp_messages m
       SET status = CASE WHEN p_ok THEN 'sent' WHEN p_retry AND m.attempts < 5 THEN 'queued' ELSE 'failed' END,
           provider = p_provider,
           provider_message_id = CASE WHEN p_ok THEN left(p_provider_id, 200) END,
           error = CASE WHEN p_ok THEN NULL ELSE left(p_error, 500) END,
           sent_at = CASE WHEN p_ok THEN now() END,
           next_attempt_at = now() + make_interval(mins => power(2, greatest(m.attempts - 1, 0))::int)
     WHERE m.id = p_id AND m.status = 'sending'
$$;

-- What a "stop" link refers to (for its confirmation page). Unknown tokens: no row.
CREATE OR REPLACE FUNCTION sys.whatsapp_stop_info(p_token text)
RETURNS TABLE (restaurant text, phone_hint text, opted_in boolean)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT t.name, '…' || right(c.phone, 4), c.opted_in
      FROM core.whatsapp_contacts c JOIN core.tenants t ON t.id = c.tenant_id
     WHERE p_token ~ '^[0-9a-f]{64}$' AND c.stop_token = p_token
$$;

CREATE OR REPLACE FUNCTION sys.whatsapp_stop(p_token text)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_c core.whatsapp_contacts%ROWTYPE;
BEGIN
    SELECT * INTO v_c FROM core.whatsapp_contacts WHERE p_token ~ '^[0-9a-f]{64}$' AND stop_token = p_token FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'This link is not valid' USING ERRCODE = 'DC404', HINT = 'stop_invalid'; END IF;
    IF v_c.opted_in THEN
        PERFORM core._wa_consent(v_c.tenant_id, v_c.phone, false, 'stop_link', NULL, NULL, NULL, NULL);
    END IF;
    RETURN (SELECT name FROM core.tenants WHERE id = v_c.tenant_id);
END $$;

-- Retention: phone numbers are kept only as long as they are useful.
CREATE OR REPLACE FUNCTION sys.whatsapp_purge()
RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    UPDATE core.whatsapp_messages SET phone = NULL
     WHERE phone IS NOT NULL AND status IN ('sent', 'failed', 'skipped') AND created_at < now() - interval '30 days';
    UPDATE core.session_guests g SET whatsapp_phone = NULL
      FROM core.table_sessions s
     WHERE s.id = g.session_id AND g.whatsapp_phone IS NOT NULL AND s.status = 'closed' AND s.closed_at < now() - interval '1 day';
    UPDATE core.reservations SET whatsapp_phone = NULL
     WHERE whatsapp_phone IS NOT NULL AND starts_at < now() - interval '7 days';
$$;

-- Decryptable sender settings for the "send test message" button.
CREATE OR REPLACE FUNCTION sys.tenant_whatsapp_config(p_tenant uuid)
RETURNS TABLE (provider text, sender_id text, account_id text, secret_enc text, template_language text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT s.provider, s.sender_id, s.account_id, s.secret_enc, s.template_language
      FROM core.tenant_whatsapp_settings s WHERE s.tenant_id = p_tenant
$$;

-- =============================================================================
-- app.* (tenant context)
-- =============================================================================
SET LOCAL ROLE dinecore_exec;

CREATE OR REPLACE FUNCTION app._wa_settings_doc() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT coalesce((
        SELECT jsonb_build_object(
            'configured', true, 'provider', s.provider, 'enabled', s.is_enabled,
            'senderId', s.sender_id, 'accountId', s.account_id, 'secretHint', s.secret_hint, 'hasSecret', s.secret_enc IS NOT NULL,
            'defaultCountryCode', s.default_country_code, 'templateLanguage', s.template_language,
            'sendOrderUpdates', s.send_order_updates, 'sendReceipts', s.send_receipts, 'sendReservations', s.send_reservations,
            'templates', s.templates, 'lastTestAt', s.last_test_at, 'lastTestOk', s.last_test_ok, 'lastError', s.last_error,
            'version', s.version,
            'optedIn', (SELECT count(*) FROM core.whatsapp_contacts c WHERE c.opted_in),
            'sent30d', (SELECT count(*) FROM core.whatsapp_messages m WHERE m.status = 'sent' AND m.created_at > now() - interval '30 days'))
        FROM core.tenant_whatsapp_settings s WHERE s.tenant_id = core.ctx_tenant_id()),
        jsonb_build_object('configured', false, 'provider', 'dev', 'enabled', false, 'defaultCountryCode', '92',
                           'templateLanguage', 'en', 'sendOrderUpdates', true, 'sendReceipts', true, 'sendReservations', true,
                           'templates', '{}'::jsonb, 'version', 0, 'hasSecret', false, 'optedIn', 0, 'sent30d', 0))
$$;
REVOKE EXECUTE ON FUNCTION app._wa_settings_doc() FROM dinecore_app;

CREATE OR REPLACE FUNCTION app.whatsapp_settings_get()
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM core.assert_permission('tenant.manage');
    RETURN app._wa_settings_doc();
END $$;

-- p_doc: { provider, enabled, senderId, accountId, defaultCountryCode, templateLanguage,
--          sendOrderUpdates, sendReceipts, sendReservations, templates }
-- p_secret_enc NULL keeps the stored token. Version 0 = first save.
CREATE OR REPLACE FUNCTION app.whatsapp_settings_save(p_version int, p_doc jsonb, p_secret_enc text, p_secret_hint text)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_old core.tenant_whatsapp_settings%ROWTYPE; v_provider text := p_doc->>'provider'; v_secret text;
BEGIN
    PERFORM core.assert_permission('tenant.manage');
    PERFORM core.assert_module('whatsapp');
    SELECT * INTO v_old FROM core.tenant_whatsapp_settings WHERE tenant_id = core.ctx_tenant_id() FOR UPDATE;
    IF coalesce(v_old.version, 0) <> p_version THEN
        RAISE EXCEPTION 'These settings were changed by someone else. Reload and try again.' USING ERRCODE = 'DC409', HINT = 'version_conflict';
    END IF;
    -- A different provider needs its own token; the old one is never reused for it.
    v_secret := CASE WHEN p_secret_enc IS NOT NULL THEN p_secret_enc
                     WHEN v_old.provider = v_provider THEN v_old.secret_enc END;
    IF v_provider <> 'dev' AND coalesce((p_doc->>'enabled')::boolean, false) AND v_secret IS NULL THEN
        RAISE EXCEPTION 'Enter the access token for this provider' USING ERRCODE = 'DC422', HINT = 'secret_required';
    END IF;
    BEGIN
        INSERT INTO core.tenant_whatsapp_settings AS w (
            tenant_id, provider, is_enabled, sender_id, account_id, secret_enc, secret_hint, default_country_code,
            template_language, send_order_updates, send_receipts, send_reservations, templates, updated_by)
        VALUES (core.ctx_tenant_id(), v_provider, coalesce((p_doc->>'enabled')::boolean, false),
                nullif(trim(p_doc->>'senderId'), ''), nullif(trim(p_doc->>'accountId'), ''),
                v_secret, CASE WHEN p_secret_enc IS NOT NULL THEN p_secret_hint WHEN v_secret IS NOT NULL THEN v_old.secret_hint END,
                coalesce(p_doc->>'defaultCountryCode', '92'), coalesce(p_doc->>'templateLanguage', 'en'),
                coalesce((p_doc->>'sendOrderUpdates')::boolean, true), coalesce((p_doc->>'sendReceipts')::boolean, true),
                coalesce((p_doc->>'sendReservations')::boolean, true), coalesce(p_doc->'templates', '{}'::jsonb), core.ctx_user_id())
        ON CONFLICT (tenant_id) DO UPDATE SET
            provider = EXCLUDED.provider, is_enabled = EXCLUDED.is_enabled, sender_id = EXCLUDED.sender_id,
            account_id = EXCLUDED.account_id, secret_enc = EXCLUDED.secret_enc, secret_hint = EXCLUDED.secret_hint,
            default_country_code = EXCLUDED.default_country_code, template_language = EXCLUDED.template_language,
            send_order_updates = EXCLUDED.send_order_updates, send_receipts = EXCLUDED.send_receipts,
            send_reservations = EXCLUDED.send_reservations, templates = EXCLUDED.templates, updated_by = EXCLUDED.updated_by,
            last_test_at = CASE WHEN w.provider = EXCLUDED.provider AND w.sender_id IS NOT DISTINCT FROM EXCLUDED.sender_id
                                 AND p_secret_enc IS NULL THEN w.last_test_at END,
            last_test_ok = CASE WHEN w.provider = EXCLUDED.provider AND w.sender_id IS NOT DISTINCT FROM EXCLUDED.sender_id
                                 AND p_secret_enc IS NULL THEN w.last_test_ok END;
    EXCEPTION WHEN check_violation THEN
        RAISE EXCEPTION 'Check the sender ID, account ID, country code and template language' USING ERRCODE = 'DC400', HINT = 'invalid_settings';
    END;
    PERFORM core.audit('whatsapp.settings_saved', 'tenant', core.ctx_tenant_id(),
                       jsonb_build_object('provider', v_provider, 'enabled', (p_doc->>'enabled')::boolean, 'tokenChanged', p_secret_enc IS NOT NULL));
    RETURN app._wa_settings_doc();
END $$;

CREATE OR REPLACE FUNCTION app.whatsapp_test_result(p_ok boolean, p_error text)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM core.assert_permission('tenant.manage');
    UPDATE core.tenant_whatsapp_settings
       SET last_test_at = now(), last_test_ok = p_ok, last_error = CASE WHEN p_ok THEN NULL ELSE left(p_error, 500) END
     WHERE tenant_id = core.ctx_tenant_id();
    PERFORM core.audit('whatsapp.test', 'tenant', core.ctx_tenant_id(), jsonb_build_object('ok', p_ok));
END $$;

-- Delivery log (phone numbers masked).
CREATE OR REPLACE FUNCTION app.whatsapp_log(p_limit int DEFAULT 50)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM core.assert_permission('tenant.manage');
    RETURN coalesce((
        SELECT jsonb_agg(jsonb_build_object(
            'id', m.id, 'kind', m.kind, 'to', m.phone_hint, 'status', m.status, 'attempts', m.attempts,
            'provider', m.provider, 'error', m.error, 'createdAt', m.created_at, 'sentAt', m.sent_at,
            'branch', (SELECT name FROM core.branches b WHERE b.id = m.branch_id),
            'summary', CASE m.kind
                WHEN 'receipt' THEN 'Receipt ' || (m.params->>'billNumber')
                WHEN 'order_confirmed' THEN 'Order #' || (m.params->>'orderNumber') || ' received'
                WHEN 'order_ready' THEN 'Order #' || (m.params->>'orderNumber') || ' ready'
                WHEN 'order_cancelled' THEN 'Order #' || (m.params->>'orderNumber') || ' cancelled'
                WHEN 'reservation_confirmed' THEN 'Booking ' || (m.params->>'when')
                WHEN 'reservation_cancelled' THEN 'Booking cancelled ' || (m.params->>'when')
                ELSE m.kind END) ORDER BY m.created_at DESC, m.id DESC)
        FROM (SELECT * FROM core.whatsapp_messages ORDER BY created_at DESC, id DESC LIMIT least(greatest(p_limit, 1), 200)) m), '[]');
END $$;

-- -----------------------------------------------------------------------------
-- Guests: opt in / out from their phone (only for this restaurant).
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app._guest_whatsapp(p_session_id uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT jsonb_build_object(
        'enabled', core.tenant_module_on(core.ctx_tenant_id(), 'whatsapp') AND coalesce((SELECT s.is_enabled AND (s.send_order_updates OR s.send_receipts)
                               FROM core.tenant_whatsapp_settings s WHERE s.tenant_id = core.ctx_tenant_id()), false),
        'defaultCountryCode', coalesce((SELECT s.default_country_code FROM core.tenant_whatsapp_settings s
                                        WHERE s.tenant_id = core.ctx_tenant_id()), '92'),
        'phoneHint', (SELECT '…' || right(g.whatsapp_phone, 4) FROM core.session_guests g
                       WHERE g.id = core.ctx_guest_id() AND g.session_id = p_session_id
                         AND EXISTS (SELECT 1 FROM core.whatsapp_contacts c WHERE c.phone = g.whatsapp_phone AND c.opted_in)))
$$;
REVOKE EXECUTE ON FUNCTION app._guest_whatsapp(uuid) FROM dinecore_app;

CREATE OR REPLACE FUNCTION app.guest_whatsapp_optin(p_phone text, p_wording text)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_s core.table_sessions;
BEGIN
    v_s := app._require_guest(true);
    IF NOT core.tenant_module_on(v_s.tenant_id, 'whatsapp')
       OR NOT coalesce((SELECT is_enabled FROM core.tenant_whatsapp_settings WHERE tenant_id = v_s.tenant_id), false) THEN
        RAISE EXCEPTION 'WhatsApp updates are not available here' USING ERRCODE = 'DC422', HINT = 'whatsapp_off';
    END IF;
    IF p_wording IS NULL OR length(trim(p_wording)) < 20 THEN
        RAISE EXCEPTION 'Consent wording is required' USING ERRCODE = 'DC400';
    END IF;
    -- A table cannot be used to message lots of numbers.
    IF (SELECT count(DISTINCT whatsapp_phone) FROM core.session_guests
         WHERE session_id = v_s.id AND whatsapp_phone IS NOT NULL AND whatsapp_phone <> p_phone) >= 8 THEN
        RAISE EXCEPTION 'Too many numbers for this table' USING ERRCODE = 'DC422', HINT = 'too_many_numbers';
    END IF;
    PERFORM core._wa_consent(v_s.tenant_id, p_phone, true, 'guest_app', p_wording, v_s.id, NULL, NULL);
    UPDATE core.session_guests SET whatsapp_phone = p_phone WHERE id = core.ctx_guest_id() AND session_id = v_s.id;
    RETURN app._guest_whatsapp(v_s.id);
END $$;

CREATE OR REPLACE FUNCTION app.guest_whatsapp_optout()
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_s core.table_sessions; v_phone text;
BEGIN
    v_s := app._require_guest(false);
    SELECT whatsapp_phone INTO v_phone FROM core.session_guests WHERE id = core.ctx_guest_id() AND session_id = v_s.id;
    IF v_phone IS NOT NULL THEN
        PERFORM core._wa_consent(v_s.tenant_id, v_phone, false, 'guest_app_stop', NULL, v_s.id, NULL, NULL);
        UPDATE core.session_guests SET whatsapp_phone = NULL WHERE id = core.ctx_guest_id();
    END IF;
    RETURN app._guest_whatsapp(v_s.id);
END $$;

-- Booking confirmations: is WhatsApp on for bookings? (reservation screen)
CREATE OR REPLACE FUNCTION app._wa_reservations_on() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT coalesce((SELECT s.is_enabled AND s.send_reservations FROM core.tenant_whatsapp_settings s
                      WHERE s.tenant_id = core.ctx_tenant_id()), false)
$$;
REVOKE EXECUTE ON FUNCTION app._wa_reservations_on() FROM dinecore_app;

COMMIT;
