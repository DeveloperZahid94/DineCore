-- =============================================================================
-- app.* menu management: categories, items (with variants & add-ons saved
-- atomically from one JSON document), availability, admin read model.
-- Past orders keep their own snapshots, so editing/archiving never changes history.
-- Repeatable. Runs as dinecore_exec.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL ROLE dinecore_exec;

-- Validate a media URL: our own /media/ path or https only (no javascript:, data:, http:).
CREATE OR REPLACE FUNCTION app._media_url(p_url text) RETURNS text
LANGUAGE plpgsql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF p_url IS NULL OR trim(p_url) = '' THEN RETURN NULL; END IF;
    IF p_url !~ '^(https://[^\s<>"]+|/media/[A-Za-z0-9/_.-]+)$' THEN
        RAISE EXCEPTION 'Media URL must be https:// or an uploaded file' USING ERRCODE = 'DC400', HINT = 'media_url';
    END IF;
    RETURN p_url;
END $$;
REVOKE EXECUTE ON FUNCTION app._media_url(text) FROM dinecore_app;

-- How much this restaurant may keep in uploaded photos and 3D models, in MB (its plan's
-- limit, V040). The API checks it before saving an upload.
CREATE OR REPLACE FUNCTION app.media_limit_mb() RETURNS int
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM core.assert_permission('menu.manage');
    RETURN (SELECT p.max_media_mb FROM core.tenants t JOIN core.subscription_plans p ON p.id = t.plan_id
             WHERE t.id = core.ctx_tenant_id());
END $$;

CREATE OR REPLACE FUNCTION app._money(p_value text, p_field text) RETURNS numeric
LANGUAGE plpgsql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF p_value IS NULL OR p_value !~ '^\d{1,10}(\.\d{1,2})?$' THEN
        RAISE EXCEPTION 'Invalid amount for %', p_field USING ERRCODE = 'DC400', HINT = p_field;
    END IF;
    RETURN p_value::numeric(12,2);
END $$;
REVOKE EXECUTE ON FUNCTION app._money(text, text) FROM dinecore_app;

-- -----------------------------------------------------------------------------
-- Admin read model: everything needed by the menu editor in one call.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.menu_admin_get()
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM core.assert_permission('menu.read');
    RETURN jsonb_build_object(
        'categories', coalesce((
            SELECT jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name, 'icon', c.icon, 'sortOrder', c.sort_order,
                                                'isActive', c.is_active, 'version', c.version)
                             ORDER BY c.sort_order, c.name)
            FROM core.menu_categories c WHERE c.archived_at IS NULL), '[]'),
        'stations', app.station_list(),
        'items', coalesce((
            SELECT jsonb_agg(jsonb_build_object(
                'id', i.id, 'categoryId', i.category_id, 'stationId', i.station_id, 'name', i.name,
                'description', i.description, 'imageUrl', i.image_url, 'modelUrl', i.model_url,
                'basePrice', i.base_price::text, 'tags', to_jsonb(i.tags), 'allergens', to_jsonb(i.allergens),
                'prepMinutes', i.prep_minutes, 'calories', i.calories, 'isAvailable', i.is_available, 'sortOrder', i.sort_order, 'version', i.version,
                'soldOutBranchIds', coalesce((SELECT jsonb_agg(s.branch_id) FROM core.menu_item_branch_settings s
                                              WHERE s.item_id = i.id AND NOT s.is_available), '[]'),
                'variants', coalesce((
                    SELECT jsonb_agg(jsonb_build_object('id', v.id, 'name', v.name, 'price', v.price::text, 'sortOrder', v.sort_order)
                                     ORDER BY v.sort_order, v.price)
                    FROM core.menu_item_variants v WHERE v.item_id = i.id AND v.archived_at IS NULL), '[]'),
                'addOnGroups', coalesce((
                    SELECT jsonb_agg(jsonb_build_object(
                        'id', g.id, 'name', g.name, 'minSelect', g.min_select, 'maxSelect', g.max_select, 'sortOrder', g.sort_order,
                        'options', coalesce((
                            SELECT jsonb_agg(jsonb_build_object('id', o.id, 'name', o.name, 'price', o.price::text,
                                                                'isAvailable', o.is_available, 'sortOrder', o.sort_order)
                                             ORDER BY o.sort_order, o.name)
                            FROM core.add_on_options o WHERE o.group_id = g.id AND o.archived_at IS NULL), '[]'))
                        ORDER BY g.sort_order, g.name)
                    FROM core.add_on_groups g WHERE g.item_id = i.id AND g.archived_at IS NULL), '[]'))
                ORDER BY i.sort_order, i.name)
            FROM core.menu_items i WHERE i.archived_at IS NULL), '[]'));
END $$;

-- -----------------------------------------------------------------------------
-- Categories
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.category_create(p_name text, p_icon text, p_sort_order int DEFAULT 0)
RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_id uuid;
BEGIN
    PERFORM core.assert_permission('menu.manage');
    BEGIN
        INSERT INTO core.menu_categories (tenant_id, name, icon, sort_order)
        VALUES (core.ctx_tenant_id(), trim(p_name), nullif(trim(p_icon), ''), coalesce(p_sort_order, 0))
        RETURNING id INTO v_id;
    EXCEPTION WHEN unique_violation THEN
        RAISE EXCEPTION 'A category named "%" already exists', p_name USING ERRCODE = 'DC409', HINT = 'name_taken';
    END;
    PERFORM core.audit('menu.category_created', 'menu_category', v_id, jsonb_build_object('name', p_name));
    RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION app.category_update(
    p_id uuid, p_version int, p_name text, p_icon text, p_sort_order int, p_is_active boolean
)
RETURNS int
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_version int;
BEGIN
    PERFORM core.assert_permission('menu.manage');
    BEGIN
        UPDATE core.menu_categories
           SET name = trim(p_name), icon = nullif(trim(p_icon), ''), sort_order = coalesce(p_sort_order, 0), is_active = p_is_active
         WHERE id = p_id AND version = p_version AND archived_at IS NULL RETURNING version INTO v_version;
    EXCEPTION WHEN unique_violation THEN
        RAISE EXCEPTION 'A category named "%" already exists', p_name USING ERRCODE = 'DC409', HINT = 'name_taken';
    END;
    IF v_version IS NULL THEN
        RAISE EXCEPTION 'This category was changed by someone else. Reload and try again.' USING ERRCODE = 'DC409', HINT = 'version_conflict';
    END IF;
    PERFORM core.audit('menu.category_updated', 'menu_category', p_id, jsonb_build_object('name', p_name, 'active', p_is_active));
    RETURN v_version;
END $$;

CREATE OR REPLACE FUNCTION app.category_archive(p_id uuid, p_version int)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
BEGIN
    PERFORM core.assert_permission('menu.manage');
    IF EXISTS (SELECT 1 FROM core.menu_items WHERE category_id = p_id AND archived_at IS NULL) THEN
        RAISE EXCEPTION 'Move or remove the dishes in this category first' USING ERRCODE = 'DC422', HINT = 'category_not_empty';
    END IF;
    UPDATE core.menu_categories SET archived_at = now() WHERE id = p_id AND version = p_version AND archived_at IS NULL;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'This category was changed by someone else. Reload and try again.' USING ERRCODE = 'DC409', HINT = 'version_conflict';
    END IF;
    PERFORM core.audit('menu.category_archived', 'menu_category', p_id);
END $$;

-- -----------------------------------------------------------------------------
-- Items: create (p_id NULL) or update (p_id + p_version) from one JSON document.
-- Variants/groups/options keep their ids when present; missing ones are archived.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.menu_item_save(p_id uuid, p_version int, p_data jsonb)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    v_id       uuid := p_id;
    v_version  int;
    v_tags     text[];
    v_allergen text[];
    v_variant  jsonb;
    v_group    jsonb;
    v_option   jsonb;
    v_group_id uuid;
    v_keep_v   uuid[] := '{}';
    v_keep_g   uuid[] := '{}';
    v_keep_o   uuid[];
    v_row_id   uuid;
BEGIN
    PERFORM core.assert_permission('menu.manage');

    IF jsonb_typeof(p_data) <> 'object' THEN
        RAISE EXCEPTION 'Invalid item' USING ERRCODE = 'DC400';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM core.menu_categories WHERE id = (p_data->>'categoryId')::uuid AND archived_at IS NULL) THEN
        RAISE EXCEPTION 'Category not found' USING ERRCODE = 'DC404', HINT = 'categoryId';
    END IF;
    IF p_data->>'stationId' IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM core.kitchen_stations WHERE id = (p_data->>'stationId')::uuid AND archived_at IS NULL) THEN
        RAISE EXCEPTION 'Kitchen station not found' USING ERRCODE = 'DC404', HINT = 'stationId';
    END IF;
    SELECT coalesce(array_agg(DISTINCT t), '{}') INTO v_tags FROM jsonb_array_elements_text(coalesce(p_data->'tags', '[]')) t;
    SELECT coalesce(array_agg(DISTINCT a ORDER BY a), '{}') INTO v_allergen
      FROM jsonb_array_elements_text(coalesce(p_data->'allergens', '[]')) a;
    IF v_tags && ARRAY['veg','vegan']::text[] AND 'non_veg' = ANY (v_tags) THEN
        RAISE EXCEPTION 'A dish cannot be both vegetarian and non-vegetarian' USING ERRCODE = 'DC400', HINT = 'tags';
    END IF;
    IF jsonb_array_length(coalesce(p_data->'variants', '[]')) > 12 OR jsonb_array_length(coalesce(p_data->'addOnGroups', '[]')) > 10 THEN
        RAISE EXCEPTION 'Too many variants or add-on groups' USING ERRCODE = 'DC400';
    END IF;

    IF v_id IS NULL THEN
        INSERT INTO core.menu_items (tenant_id, category_id, station_id, name, description, image_url, model_url,
                                     base_price, tags, allergens, prep_minutes, calories, is_available, sort_order)
        VALUES (core.ctx_tenant_id(), (p_data->>'categoryId')::uuid, (p_data->>'stationId')::uuid,
                trim(p_data->>'name'), coalesce(trim(p_data->>'description'), ''),
                app._media_url(p_data->>'imageUrl'), app._media_url(p_data->>'modelUrl'),
                app._money(p_data->>'basePrice', 'basePrice'), v_tags, v_allergen,
                (p_data->>'prepMinutes')::int, (p_data->>'calories')::int,
                coalesce((p_data->>'isAvailable')::boolean, true), coalesce((p_data->>'sortOrder')::int, 0))
        RETURNING id, version INTO v_id, v_version;
    ELSE
        UPDATE core.menu_items
           SET category_id = (p_data->>'categoryId')::uuid, station_id = (p_data->>'stationId')::uuid,
               name = trim(p_data->>'name'), description = coalesce(trim(p_data->>'description'), ''),
               image_url = app._media_url(p_data->>'imageUrl'), model_url = app._media_url(p_data->>'modelUrl'),
               base_price = app._money(p_data->>'basePrice', 'basePrice'), tags = v_tags, allergens = v_allergen,
               prep_minutes = (p_data->>'prepMinutes')::int, calories = (p_data->>'calories')::int,
               is_available = coalesce((p_data->>'isAvailable')::boolean, true),
               sort_order = coalesce((p_data->>'sortOrder')::int, 0)
         WHERE id = v_id AND version = p_version AND archived_at IS NULL
        RETURNING version INTO v_version;
        IF v_version IS NULL THEN
            IF NOT EXISTS (SELECT 1 FROM core.menu_items WHERE id = v_id AND archived_at IS NULL) THEN
                RAISE EXCEPTION 'Dish not found' USING ERRCODE = 'DC404';
            END IF;
            RAISE EXCEPTION 'This dish was changed by someone else. Reload and try again.' USING ERRCODE = 'DC409', HINT = 'version_conflict';
        END IF;
    END IF;

    -- Variants
    FOR v_variant IN SELECT * FROM jsonb_array_elements(coalesce(p_data->'variants', '[]')) LOOP
        IF v_variant->>'id' IS NOT NULL THEN
            UPDATE core.menu_item_variants
               SET name = trim(v_variant->>'name'), price = app._money(v_variant->>'price', 'variants.price'),
                   sort_order = coalesce((v_variant->>'sortOrder')::int, 0), archived_at = NULL
             WHERE id = (v_variant->>'id')::uuid AND item_id = v_id
            RETURNING id INTO v_row_id;
            IF v_row_id IS NULL THEN RAISE EXCEPTION 'Unknown variant' USING ERRCODE = 'DC400', HINT = 'variants'; END IF;
        ELSE
            INSERT INTO core.menu_item_variants (tenant_id, item_id, name, price, sort_order)
            VALUES (core.ctx_tenant_id(), v_id, trim(v_variant->>'name'), app._money(v_variant->>'price', 'variants.price'),
                    coalesce((v_variant->>'sortOrder')::int, 0))
            RETURNING id INTO v_row_id;
        END IF;
        v_keep_v := v_keep_v || v_row_id;
        v_row_id := NULL;
    END LOOP;
    UPDATE core.menu_item_variants SET archived_at = now()
     WHERE item_id = v_id AND archived_at IS NULL AND NOT (id = ANY (v_keep_v));

    -- Add-on groups & options
    FOR v_group IN SELECT * FROM jsonb_array_elements(coalesce(p_data->'addOnGroups', '[]')) LOOP
        IF coalesce((v_group->>'minSelect')::int, 0) > coalesce((v_group->>'maxSelect')::int, 1) THEN
            RAISE EXCEPTION 'Minimum selections cannot exceed maximum' USING ERRCODE = 'DC400', HINT = 'addOnGroups';
        END IF;
        IF v_group->>'id' IS NOT NULL THEN
            UPDATE core.add_on_groups
               SET name = trim(v_group->>'name'), min_select = coalesce((v_group->>'minSelect')::int, 0),
                   max_select = coalesce((v_group->>'maxSelect')::int, 1),
                   sort_order = coalesce((v_group->>'sortOrder')::int, 0), archived_at = NULL
             WHERE id = (v_group->>'id')::uuid AND item_id = v_id
            RETURNING id INTO v_group_id;
            IF v_group_id IS NULL THEN RAISE EXCEPTION 'Unknown add-on group' USING ERRCODE = 'DC400', HINT = 'addOnGroups'; END IF;
        ELSE
            INSERT INTO core.add_on_groups (tenant_id, item_id, name, min_select, max_select, sort_order)
            VALUES (core.ctx_tenant_id(), v_id, trim(v_group->>'name'), coalesce((v_group->>'minSelect')::int, 0),
                    coalesce((v_group->>'maxSelect')::int, 1), coalesce((v_group->>'sortOrder')::int, 0))
            RETURNING id INTO v_group_id;
        END IF;
        v_keep_g := v_keep_g || v_group_id;

        v_keep_o := '{}';
        FOR v_option IN SELECT * FROM jsonb_array_elements(coalesce(v_group->'options', '[]')) LOOP
            IF v_option->>'id' IS NOT NULL THEN
                UPDATE core.add_on_options
                   SET name = trim(v_option->>'name'), price = app._money(coalesce(v_option->>'price', '0'), 'options.price'),
                       is_available = coalesce((v_option->>'isAvailable')::boolean, true),
                       sort_order = coalesce((v_option->>'sortOrder')::int, 0), archived_at = NULL
                 WHERE id = (v_option->>'id')::uuid AND group_id = v_group_id
                RETURNING id INTO v_row_id;
                IF v_row_id IS NULL THEN RAISE EXCEPTION 'Unknown add-on option' USING ERRCODE = 'DC400', HINT = 'options'; END IF;
            ELSE
                INSERT INTO core.add_on_options (tenant_id, group_id, name, price, is_available, sort_order)
                VALUES (core.ctx_tenant_id(), v_group_id, trim(v_option->>'name'),
                        app._money(coalesce(v_option->>'price', '0'), 'options.price'),
                        coalesce((v_option->>'isAvailable')::boolean, true), coalesce((v_option->>'sortOrder')::int, 0))
                RETURNING id INTO v_row_id;
            END IF;
            v_keep_o := v_keep_o || v_row_id;
            v_row_id := NULL;
        END LOOP;
        UPDATE core.add_on_options SET archived_at = now()
         WHERE group_id = v_group_id AND archived_at IS NULL AND NOT (id = ANY (v_keep_o));
        v_group_id := NULL;
    END LOOP;
    UPDATE core.add_on_groups SET archived_at = now()
     WHERE item_id = v_id AND archived_at IS NULL AND NOT (id = ANY (v_keep_g));

    PERFORM core.audit(CASE WHEN p_id IS NULL THEN 'menu.item_created' ELSE 'menu.item_updated' END,
                       'menu_item', v_id, jsonb_build_object('name', p_data->>'name', 'basePrice', p_data->>'basePrice'));
    SELECT version INTO v_version FROM core.menu_items WHERE id = v_id;
    RETURN jsonb_build_object('id', v_id, 'version', v_version);
END $$;

CREATE OR REPLACE FUNCTION app.menu_item_archive(p_id uuid, p_version int)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
BEGIN
    PERFORM core.assert_permission('menu.manage');
    UPDATE core.menu_items SET archived_at = now() WHERE id = p_id AND version = p_version AND archived_at IS NULL;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'This dish was changed by someone else. Reload and try again.' USING ERRCODE = 'DC409', HINT = 'version_conflict';
    END IF;
    PERFORM core.audit('menu.item_archived', 'menu_item', p_id);
END $$;

-- Sold-out switch: globally (p_branch_id NULL) or for one branch ("86 it").
CREATE OR REPLACE FUNCTION app.menu_item_set_availability(p_id uuid, p_branch_id uuid, p_available boolean)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
BEGIN
    IF NOT (core.has_permission('menu.manage') OR core.has_permission('kitchen.manage')) THEN
        PERFORM core.assert_permission('menu.manage');
    END IF;
    IF NOT EXISTS (SELECT 1 FROM core.menu_items WHERE id = p_id AND archived_at IS NULL) THEN
        RAISE EXCEPTION 'Dish not found' USING ERRCODE = 'DC404';
    END IF;
    IF p_branch_id IS NULL THEN
        PERFORM core.assert_permission('menu.manage');
        UPDATE core.menu_items SET is_available = p_available WHERE id = p_id;
    ELSE
        PERFORM core.assert_branch(p_branch_id);
        IF p_available THEN
            DELETE FROM core.menu_item_branch_settings WHERE item_id = p_id AND branch_id = p_branch_id;
        ELSE
            INSERT INTO core.menu_item_branch_settings (tenant_id, item_id, branch_id, is_available)
            VALUES (core.ctx_tenant_id(), p_id, p_branch_id, false)
            ON CONFLICT (item_id, branch_id) DO UPDATE SET is_available = false;
        END IF;
        PERFORM core.emit('menu.availability', p_branch_id, NULL, jsonb_build_object('itemId', p_id, 'available', p_available));
    END IF;
    PERFORM core.audit('menu.item_availability', 'menu_item', p_id, jsonb_build_object('available', p_available), p_branch_id);
END $$;

COMMIT;
