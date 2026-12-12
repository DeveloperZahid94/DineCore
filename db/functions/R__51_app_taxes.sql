-- =============================================================================
-- app.* taxes & charges: one configuration per restaurant, applied to every
-- bill in every branch. ONE function (app._compute_charges) does the maths for
-- the guest's bill preview, the staff preview and the issued bill, so the
-- numbers can never disagree.
--
--   S        = subtotal (menu prices)
--   charges  = round(S * rate) each (service charge, packaging…), always added
--   taxes    prices exclusive: round(S * rate)                         added
--            prices inclusive: round(S / (1 + Σtax rates) * rate)       already inside S
--            + round(Σcharges * rate) when the tax also applies to charges (always added)
--   total    = S + charges + everything added
-- Repeatable. Runs as dinecore_exec.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL ROLE dinecore_exec;

CREATE OR REPLACE FUNCTION app._compute_charges(p_tenant uuid, p_subtotal numeric)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_incl    boolean;
    r         record;
    v_amt     numeric(12,2);
    v_charges numeric(12,2) := 0;
    v_rsum    numeric := 0;
    v_net     numeric;
    v_items   numeric(12,2);
    v_on_c    numeric(12,2);
    v_tax     numeric(12,2) := 0;
    v_added   numeric(12,2) := 0;
    v_lines   jsonb := '[]';
    v_i       int := 0;
BEGIN
    SELECT prices_include_tax INTO v_incl FROM core.tenants WHERE id = p_tenant;
    v_incl := coalesce(v_incl, false);

    FOR r IN SELECT * FROM core.tax_rules WHERE tenant_id = p_tenant AND is_active AND kind = 'charge'
             ORDER BY sort_order, name LOOP
        v_amt := round(p_subtotal * r.rate / 100, 2);
        v_charges := v_charges + v_amt;
        v_lines := v_lines || jsonb_build_object('name', r.name, 'kind', 'charge', 'rate', r.rate::text,
                                                 'amount', v_amt::text, 'included', false, 'sortOrder', v_i);
        v_i := v_i + 1;
    END LOOP;

    SELECT coalesce(sum(rate), 0) INTO v_rsum FROM core.tax_rules WHERE tenant_id = p_tenant AND is_active AND kind = 'tax';
    v_net := CASE WHEN v_incl AND v_rsum > 0 THEN p_subtotal / (1 + v_rsum / 100) ELSE p_subtotal END;

    FOR r IN SELECT * FROM core.tax_rules WHERE tenant_id = p_tenant AND is_active AND kind = 'tax'
             ORDER BY sort_order, name LOOP
        v_items := round(v_net * r.rate / 100, 2);
        v_on_c  := CASE WHEN r.applies_to_charges THEN round(v_charges * r.rate / 100, 2) ELSE 0 END;
        v_tax   := v_tax + v_items + v_on_c;
        v_added := v_added + CASE WHEN v_incl THEN v_on_c ELSE v_items + v_on_c END;
        v_lines := v_lines || jsonb_build_object('name', r.name, 'kind', 'tax', 'rate', r.rate::text,
                                                 'amount', (v_items + v_on_c)::text, 'included', v_incl AND v_on_c = 0,
                                                 'sortOrder', v_i);
        v_i := v_i + 1;
    END LOOP;

    RETURN jsonb_build_object(
        'subtotal', p_subtotal::numeric(12,2)::text,
        'serviceCharge', v_charges::text,
        'tax', v_tax::text,
        'total', (p_subtotal + v_charges + v_added)::numeric(12,2)::text,
        'pricesIncludeTax', v_incl,
        'taxRate', v_rsum::text,
        'chargeRate', (SELECT coalesce(sum(rate), 0) FROM core.tax_rules
                        WHERE tenant_id = p_tenant AND is_active AND kind = 'charge')::text,
        'charges', v_lines);
END $$;
REVOKE EXECUTE ON FUNCTION app._compute_charges(uuid, numeric) FROM dinecore_app;

-- What the table has ordered so far, consolidated like a bill.
CREATE OR REPLACE FUNCTION app._session_lines(p_session_id uuid)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT coalesce(jsonb_agg(jsonb_build_object('description', d.description, 'quantity', d.qty,
                                                 'unitPrice', d.unit_price::text, 'lineTotal', d.total::text)
                              ORDER BY d.description), '[]')
      FROM (SELECT x.description, x.unit_price, sum(x.quantity) AS qty, sum(x.line_total) AS total
              FROM (SELECT concat_ws(' · ', oi.name, oi.variant_name,
                                     (SELECT string_agg(o2.option_name, ', ' ORDER BY o2.option_name)
                                        FROM core.order_item_options o2 WHERE o2.order_item_id = oi.id)) AS description,
                           oi.quantity, oi.unit_price, oi.line_total
                      FROM core.order_items oi JOIN core.orders o ON o.id = oi.order_id
                     WHERE o.session_id = p_session_id AND oi.status <> 'cancelled' AND o.status <> 'cancelled') x
             GROUP BY x.description, x.unit_price) d
$$;
REVOKE EXECUTE ON FUNCTION app._session_lines(uuid) FROM dinecore_app;

CREATE OR REPLACE FUNCTION app._tax_settings_doc()
RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT jsonb_build_object(
        'version', t.version,
        'currency', t.currency,
        'pricesIncludeTax', t.prices_include_tax,
        'registrationLabel', t.tax_registration_label,
        'registrationNumber', t.tax_registration_number,
        'rules', coalesce((SELECT jsonb_agg(jsonb_build_object('id', r.id, 'name', r.name, 'kind', r.kind,
                                                               'rate', r.rate::text, 'appliesToCharges', r.applies_to_charges,
                                                               'isActive', r.is_active) ORDER BY r.sort_order, r.name)
                           FROM core.tax_rules r WHERE r.tenant_id = t.id), '[]'),
        -- Worked example so the owner can check the setup at a glance.
        'example', app._compute_charges(t.id, 1000))
    FROM core.tenants t WHERE t.id = core.ctx_tenant_id()
$$;
REVOKE EXECUTE ON FUNCTION app._tax_settings_doc() FROM dinecore_app;

CREATE OR REPLACE FUNCTION app.tax_settings_get()
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    -- Owners/managers edit; cashiers may read (they explain the bill to guests).
    IF NOT (core.has_permission('tenant.manage') OR core.has_permission('bill.manage') OR core.has_permission('payment.record')) THEN
        PERFORM core.assert_permission('tenant.manage');
    END IF;
    RETURN app._tax_settings_doc();
END $$;

-- Replaces the whole configuration atomically. p_rules: [{name, kind, rate, appliesToCharges, isActive}]
-- New bills use it immediately; bills already issued keep their own snapshot.
CREATE OR REPLACE FUNCTION app.tax_settings_save(
    p_version int, p_prices_include_tax boolean, p_registration_label text, p_registration_number text, p_rules jsonb
)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    v_tenant uuid := core.ctx_tenant_id();
    v_ver    int;
    r        jsonb;
    v_i      int := 0;
    v_rate   numeric;
BEGIN
    PERFORM core.assert_permission('tenant.manage');
    IF jsonb_typeof(p_rules) <> 'array' OR jsonb_array_length(p_rules) > 12 THEN
        RAISE EXCEPTION 'Add at most 12 taxes and charges' USING ERRCODE = 'DC400', HINT = 'rules';
    END IF;

    UPDATE core.tenants
       SET prices_include_tax = coalesce(p_prices_include_tax, false),
           tax_registration_label = nullif(trim(p_registration_label), ''),
           tax_registration_number = nullif(trim(p_registration_number), '')
     WHERE id = v_tenant AND version = p_version
    RETURNING version INTO v_ver;
    IF v_ver IS NULL THEN
        RAISE EXCEPTION 'The settings were changed by someone else. Reload and try again.'
              USING ERRCODE = 'DC409', HINT = 'version_conflict';
    END IF;

    DELETE FROM core.tax_rules WHERE tenant_id = v_tenant;
    FOR r IN SELECT * FROM jsonb_array_elements(p_rules) LOOP
        v_rate := (r->>'rate')::numeric;
        IF v_rate IS NULL OR v_rate < 0 OR v_rate > 100 THEN
            RAISE EXCEPTION 'Rates must be between 0 and 100' USING ERRCODE = 'DC400', HINT = 'rate';
        END IF;
        BEGIN
            INSERT INTO core.tax_rules (tenant_id, name, kind, rate, applies_to_charges, sort_order, is_active)
            VALUES (v_tenant, trim(r->>'name'), r->>'kind', v_rate,
                    r->>'kind' = 'tax' AND coalesce((r->>'appliesToCharges')::boolean, false),
                    v_i, coalesce((r->>'isActive')::boolean, true));
        EXCEPTION
            WHEN unique_violation THEN
                RAISE EXCEPTION 'Each tax or charge needs a different name' USING ERRCODE = 'DC400', HINT = 'name';
            WHEN check_violation OR not_null_violation THEN
                RAISE EXCEPTION 'Check the name, type and rate of every line' USING ERRCODE = 'DC400', HINT = 'rules';
        END;
        v_i := v_i + 1;
    END LOOP;

    PERFORM core.audit('tenant.taxes_updated', 'tenant', v_tenant,
                       jsonb_build_object('pricesIncludeTax', coalesce(p_prices_include_tax, false), 'rules', p_rules));
    RETURN app._tax_settings_doc();
END $$;

COMMIT;
