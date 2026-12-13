-- =============================================================================
-- app.* kitchen voice announcements: read (kitchen screens) and save (managers).
-- Repeatable. Runs as dinecore_exec.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL ROLE dinecore_exec;

-- Placeholders a message may use. Anything else in braces is refused.
CREATE OR REPLACE FUNCTION app._voice_template_ok(p_template text) RETURNS boolean
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT p_template IS NOT NULL
       AND length(trim(p_template)) BETWEEN 1 AND 200
       AND regexp_replace(p_template, '\{(order|table|items|count|station)\}', '', 'g') !~ '[{}<>]'
$$;
REVOKE EXECUTE ON FUNCTION app._voice_template_ok(text) FROM dinecore_app;

-- Guest messages: {order} {table} {minutes} {restaurant}.
CREATE OR REPLACE FUNCTION app._guest_voice_ok(p_text text) RETURNS boolean
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT p_text IS NOT NULL
       AND length(trim(p_text)) BETWEEN 1 AND 200
       AND regexp_replace(p_text, '\{(order|table|minutes|restaurant)\}', '', 'g') !~ '[{}<>]'
$$;
REVOKE EXECUTE ON FUNCTION app._guest_voice_ok(text) FROM dinecore_app;

-- Guest voice for a branch (defaults when never saved). Used inside guest_session().
CREATE OR REPLACE FUNCTION app._guest_voice(p_branch_id uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT coalesce(
        (SELECT jsonb_build_object('enabled', k.guest_voice_enabled, 'placed', k.guest_placed_text,
                                   'ready', k.guest_ready_text, 'lang', k.guest_voice_lang)
           FROM core.branch_kitchen_settings k WHERE k.branch_id = p_branch_id),
        jsonb_build_object('enabled', true,
            'placed', 'Thank you! Your order {order} has been sent to the kitchen. It will be ready in about {minutes} minutes.',
            'ready', 'Good news! Your order {order} is ready and on its way to your table. You will receive it shortly.',
            'lang', 'en-US'))
$$;
REVOKE EXECUTE ON FUNCTION app._guest_voice(uuid) FROM dinecore_app;

CREATE OR REPLACE FUNCTION app.kitchen_voice_get(p_branch_id uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF NOT core.has_permission('kitchen.operate') THEN PERFORM core.assert_permission('branch.manage'); END IF;
    PERFORM core.assert_branch(p_branch_id);
    RETURN coalesce(
        (SELECT jsonb_build_object('enabled', k.voice_enabled, 'template', k.voice_template, 'lang', k.voice_lang,
                                   'rate', k.voice_rate, 'version', k.version)
           FROM core.branch_kitchen_settings k WHERE k.branch_id = p_branch_id),
        jsonb_build_object('enabled', true, 'template', 'New order {order} for table {table}. {items}.',
                           'lang', 'en-US', 'rate', 1.0, 'version', 0))
        || jsonb_build_object('guest', app._guest_voice(p_branch_id));
END $$;

-- Version 0 = first save for this branch.
CREATE OR REPLACE FUNCTION app.kitchen_voice_save(p_branch_id uuid, p_version int, p_enabled boolean,
                                                  p_template text, p_lang text, p_rate numeric)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_old int;
BEGIN
    PERFORM core.assert_permission('branch.manage');
    PERFORM core.assert_branch(p_branch_id);
    IF NOT app._voice_template_ok(p_template) THEN
        RAISE EXCEPTION 'Use plain words and only these placeholders: {order} {table} {items} {count} {station}'
              USING ERRCODE = 'DC400', HINT = 'voice_template';
    END IF;
    SELECT version INTO v_old FROM core.branch_kitchen_settings WHERE branch_id = p_branch_id FOR UPDATE;
    IF coalesce(v_old, 0) <> p_version THEN
        RAISE EXCEPTION 'These settings were changed by someone else. Reload and try again.' USING ERRCODE = 'DC409', HINT = 'version_conflict';
    END IF;
    BEGIN
        INSERT INTO core.branch_kitchen_settings AS k (branch_id, tenant_id, voice_enabled, voice_template, voice_lang, voice_rate, updated_by)
        VALUES (p_branch_id, core.ctx_tenant_id(), p_enabled, trim(p_template), p_lang, p_rate, core.ctx_user_id())
        ON CONFLICT (branch_id) DO UPDATE SET voice_enabled = EXCLUDED.voice_enabled, voice_template = EXCLUDED.voice_template,
            voice_lang = EXCLUDED.voice_lang, voice_rate = EXCLUDED.voice_rate, updated_by = EXCLUDED.updated_by;
    EXCEPTION WHEN check_violation THEN
        RAISE EXCEPTION 'Check the language and speed' USING ERRCODE = 'DC400', HINT = 'invalid_settings';
    END;
    PERFORM core.audit('kitchen.voice_saved', 'branch', p_branch_id,
                       jsonb_build_object('enabled', p_enabled, 'lang', p_lang, 'rate', p_rate), p_branch_id);
    PERFORM core.emit('kitchen.settings.updated', p_branch_id, NULL, '{}');
    RETURN app.kitchen_voice_get(p_branch_id);
END $$;

-- What guests' phones say. Shares the branch row (and its version) with the kitchen voice.
CREATE OR REPLACE FUNCTION app.guest_voice_save(p_branch_id uuid, p_version int, p_enabled boolean,
                                                p_placed text, p_ready text, p_lang text)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_old int;
BEGIN
    PERFORM core.assert_permission('branch.manage');
    PERFORM core.assert_branch(p_branch_id);
    IF NOT app._guest_voice_ok(p_placed) OR NOT app._guest_voice_ok(p_ready) THEN
        RAISE EXCEPTION 'Use plain words and only these placeholders: {order} {table} {minutes} {restaurant}'
              USING ERRCODE = 'DC400', HINT = 'voice_template';
    END IF;
    SELECT version INTO v_old FROM core.branch_kitchen_settings WHERE branch_id = p_branch_id FOR UPDATE;
    IF coalesce(v_old, 0) <> p_version THEN
        RAISE EXCEPTION 'These settings were changed by someone else. Reload and try again.' USING ERRCODE = 'DC409', HINT = 'version_conflict';
    END IF;
    BEGIN
        INSERT INTO core.branch_kitchen_settings AS k (branch_id, tenant_id, guest_voice_enabled, guest_placed_text, guest_ready_text,
                                                       guest_voice_lang, updated_by)
        VALUES (p_branch_id, core.ctx_tenant_id(), p_enabled, trim(p_placed), trim(p_ready), p_lang, core.ctx_user_id())
        ON CONFLICT (branch_id) DO UPDATE SET guest_voice_enabled = EXCLUDED.guest_voice_enabled,
            guest_placed_text = EXCLUDED.guest_placed_text, guest_ready_text = EXCLUDED.guest_ready_text,
            guest_voice_lang = EXCLUDED.guest_voice_lang, updated_by = EXCLUDED.updated_by;
    EXCEPTION WHEN check_violation THEN
        RAISE EXCEPTION 'Check the language' USING ERRCODE = 'DC400', HINT = 'invalid_settings';
    END;
    PERFORM core.audit('guest.voice_saved', 'branch', p_branch_id, jsonb_build_object('enabled', p_enabled, 'lang', p_lang), p_branch_id);
    RETURN app.kitchen_voice_get(p_branch_id);
END $$;

COMMIT;
