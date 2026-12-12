-- =============================================================================
-- V003 — Staff invitations, branch operating settings, dining areas, tables,
-- QR tokens, kitchen stations and the menu (categories, items, variants,
-- add-on groups/options, per-branch availability).
-- Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM meta.schema_migrations WHERE version = '003') THEN
        RAISE EXCEPTION 'Migration V003 is already applied';
    END IF;
END $$;

-- -----------------------------------------------------------------------------
-- Branch operating settings
-- -----------------------------------------------------------------------------
ALTER TABLE core.branches
    ADD COLUMN tax_rate                   numeric(5,2) NOT NULL DEFAULT 0 CHECK (tax_rate BETWEEN 0 AND 100),
    ADD COLUMN service_charge_rate        numeric(5,2) NOT NULL DEFAULT 0 CHECK (service_charge_rate BETWEEN 0 AND 100),
    ADD COLUMN require_order_confirmation boolean      NOT NULL DEFAULT false,  -- waiter confirms first order of a session
    ADD COLUMN receipt_footer             text         CHECK (length(receipt_footer) <= 300);

-- -----------------------------------------------------------------------------
-- Staff invitations (token hash only)
-- -----------------------------------------------------------------------------
CREATE TABLE core.user_invitations (
    id          uuid        NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id   uuid        NOT NULL,
    user_id     uuid        NOT NULL,
    token_hash  bytea       NOT NULL UNIQUE CHECK (length(token_hash) = 32),
    expires_at  timestamptz NOT NULL,
    accepted_at timestamptz,
    revoked_at  timestamptz,
    created_by  uuid,
    created_at  timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (tenant_id, user_id) REFERENCES core.users (tenant_id, id)
);
CREATE INDEX invitations_user_idx ON core.user_invitations (user_id) WHERE accepted_at IS NULL AND revoked_at IS NULL;

-- -----------------------------------------------------------------------------
-- Dining areas & tables
-- -----------------------------------------------------------------------------
CREATE TABLE core.dining_areas (
    id          uuid        NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id   uuid        NOT NULL,
    branch_id   uuid        NOT NULL,
    name        text        NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
    sort_order  int         NOT NULL DEFAULT 0,
    archived_at timestamptz,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now(),
    version     int         NOT NULL DEFAULT 1,
    UNIQUE (tenant_id, branch_id, id),
    FOREIGN KEY (tenant_id, branch_id) REFERENCES core.branches (tenant_id, id)
);
CREATE UNIQUE INDEX dining_areas_name_uq ON core.dining_areas (branch_id, lower(name)) WHERE archived_at IS NULL;
CREATE TRIGGER dining_areas_touch BEFORE UPDATE ON core.dining_areas FOR EACH ROW EXECUTE FUNCTION core.tg_touch();

CREATE TABLE core.tables (
    id          uuid        NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id   uuid        NOT NULL,
    branch_id   uuid        NOT NULL,
    area_id     uuid        NOT NULL,
    label       text        NOT NULL CHECK (length(label) BETWEEN 1 AND 20),
    seats       int         NOT NULL DEFAULT 4 CHECK (seats BETWEEN 1 AND 50),
    is_active   boolean     NOT NULL DEFAULT true,
    archived_at timestamptz,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now(),
    version     int         NOT NULL DEFAULT 1,
    UNIQUE (tenant_id, id),
    UNIQUE (tenant_id, branch_id, id),
    -- the area must belong to the same branch (and tenant)
    FOREIGN KEY (tenant_id, branch_id, area_id) REFERENCES core.dining_areas (tenant_id, branch_id, id)
);
CREATE UNIQUE INDEX tables_label_uq ON core.tables (branch_id, lower(label)) WHERE archived_at IS NULL;
CREATE TRIGGER tables_touch BEFORE UPDATE ON core.tables FOR EACH ROW EXECUTE FUNCTION core.tg_touch();

-- QR tokens: 256-bit random, URL-safe. Never derived from ids. One active per table.
CREATE TABLE core.table_qr_tokens (
    id          uuid        NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id   uuid        NOT NULL,
    table_id    uuid        NOT NULL,
    token       text        NOT NULL UNIQUE CHECK (token ~ '^[A-Za-z0-9_-]{32,64}$'),
    created_by  uuid,
    created_at  timestamptz NOT NULL DEFAULT now(),
    revoked_at  timestamptz,
    FOREIGN KEY (tenant_id, table_id) REFERENCES core.tables (tenant_id, id)
);
CREATE UNIQUE INDEX qr_one_active_per_table ON core.table_qr_tokens (table_id) WHERE revoked_at IS NULL;

-- -----------------------------------------------------------------------------
-- Kitchen stations (tenant-level routing targets, e.g. Grill, Hot line, Bar)
-- -----------------------------------------------------------------------------
CREATE TABLE core.kitchen_stations (
    id          uuid        NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id   uuid        NOT NULL REFERENCES core.tenants (id),
    name        text        NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
    color       text        NOT NULL DEFAULT '#ff8a3d' CHECK (color ~ '^#[0-9a-fA-F]{6}$'),
    sort_order  int         NOT NULL DEFAULT 0,
    archived_at timestamptz,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now(),
    version     int         NOT NULL DEFAULT 1,
    UNIQUE (tenant_id, id)
);
CREATE UNIQUE INDEX stations_name_uq ON core.kitchen_stations (tenant_id, lower(name)) WHERE archived_at IS NULL;
CREATE TRIGGER stations_touch BEFORE UPDATE ON core.kitchen_stations FOR EACH ROW EXECUTE FUNCTION core.tg_touch();

-- -----------------------------------------------------------------------------
-- Menu (tenant-level; per-branch availability overrides)
-- -----------------------------------------------------------------------------
CREATE TABLE core.menu_categories (
    id          uuid        NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id   uuid        NOT NULL REFERENCES core.tenants (id),
    name        text        NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
    icon        text        CHECK (length(icon) <= 8),
    sort_order  int         NOT NULL DEFAULT 0,
    is_active   boolean     NOT NULL DEFAULT true,
    archived_at timestamptz,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now(),
    version     int         NOT NULL DEFAULT 1,
    UNIQUE (tenant_id, id)
);
CREATE UNIQUE INDEX categories_name_uq ON core.menu_categories (tenant_id, lower(name)) WHERE archived_at IS NULL;
CREATE TRIGGER categories_touch BEFORE UPDATE ON core.menu_categories FOR EACH ROW EXECUTE FUNCTION core.tg_touch();

CREATE TABLE core.menu_items (
    id           uuid          NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id    uuid          NOT NULL,
    category_id  uuid          NOT NULL,
    station_id   uuid,
    name         text          NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
    description  text          NOT NULL DEFAULT '' CHECK (length(description) <= 600),
    image_url    text          CHECK (length(image_url) <= 500),
    model_url    text          CHECK (length(model_url) <= 500),
    base_price   numeric(12,2) NOT NULL CHECK (base_price >= 0),
    tags         text[]        NOT NULL DEFAULT '{}'
                               CHECK (tags <@ ARRAY['veg','vegan','spicy','gluten_free','contains_nuts','chef_pick','new']::text[]),
    prep_minutes int           CHECK (prep_minutes BETWEEN 0 AND 240),
    calories     int           CHECK (calories BETWEEN 0 AND 10000),
    is_available boolean       NOT NULL DEFAULT true,
    sort_order   int           NOT NULL DEFAULT 0,
    archived_at  timestamptz,
    created_at   timestamptz   NOT NULL DEFAULT now(),
    updated_at   timestamptz   NOT NULL DEFAULT now(),
    version      int           NOT NULL DEFAULT 1,
    UNIQUE (tenant_id, id),
    FOREIGN KEY (tenant_id, category_id) REFERENCES core.menu_categories (tenant_id, id),
    FOREIGN KEY (tenant_id, station_id)  REFERENCES core.kitchen_stations (tenant_id, id)
);
CREATE INDEX menu_items_category_idx ON core.menu_items (tenant_id, category_id) WHERE archived_at IS NULL;
CREATE TRIGGER menu_items_touch BEFORE UPDATE ON core.menu_items FOR EACH ROW EXECUTE FUNCTION core.tg_touch();

CREATE TABLE core.menu_item_variants (
    id          uuid          NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id   uuid          NOT NULL,
    item_id     uuid          NOT NULL,
    name        text          NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
    price       numeric(12,2) NOT NULL CHECK (price >= 0),
    sort_order  int           NOT NULL DEFAULT 0,
    archived_at timestamptz,
    UNIQUE (tenant_id, id),
    FOREIGN KEY (tenant_id, item_id) REFERENCES core.menu_items (tenant_id, id)
);
CREATE INDEX variants_item_idx ON core.menu_item_variants (item_id) WHERE archived_at IS NULL;

CREATE TABLE core.add_on_groups (
    id          uuid        NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id   uuid        NOT NULL,
    item_id     uuid        NOT NULL,
    name        text        NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
    min_select  int         NOT NULL DEFAULT 0 CHECK (min_select >= 0),
    max_select  int         NOT NULL DEFAULT 1 CHECK (max_select >= 1),
    sort_order  int         NOT NULL DEFAULT 0,
    archived_at timestamptz,
    UNIQUE (tenant_id, id),
    CHECK (min_select <= max_select),
    FOREIGN KEY (tenant_id, item_id) REFERENCES core.menu_items (tenant_id, id)
);
CREATE INDEX addon_groups_item_idx ON core.add_on_groups (item_id) WHERE archived_at IS NULL;

CREATE TABLE core.add_on_options (
    id           uuid          NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id    uuid          NOT NULL,
    group_id     uuid          NOT NULL,
    name         text          NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
    price        numeric(12,2) NOT NULL DEFAULT 0 CHECK (price >= 0),
    is_available boolean       NOT NULL DEFAULT true,
    sort_order   int           NOT NULL DEFAULT 0,
    archived_at  timestamptz,
    UNIQUE (tenant_id, id),
    FOREIGN KEY (tenant_id, group_id) REFERENCES core.add_on_groups (tenant_id, id)
);
CREATE INDEX addon_options_group_idx ON core.add_on_options (group_id) WHERE archived_at IS NULL;

-- "Sold out at this branch" overrides
CREATE TABLE core.menu_item_branch_settings (
    tenant_id    uuid    NOT NULL,
    item_id      uuid    NOT NULL,
    branch_id    uuid    NOT NULL,
    is_available boolean NOT NULL,
    PRIMARY KEY (item_id, branch_id),
    FOREIGN KEY (tenant_id, item_id)   REFERENCES core.menu_items (tenant_id, id),
    FOREIGN KEY (tenant_id, branch_id) REFERENCES core.branches (tenant_id, id)
);

-- -----------------------------------------------------------------------------
-- Privileges & RLS
-- -----------------------------------------------------------------------------
GRANT SELECT, INSERT, UPDATE ON
    core.user_invitations, core.dining_areas, core.tables, core.table_qr_tokens, core.kitchen_stations,
    core.menu_categories, core.menu_items, core.menu_item_variants, core.add_on_groups, core.add_on_options,
    core.menu_item_branch_settings
TO dinecore_exec;
GRANT DELETE ON core.menu_item_branch_settings TO dinecore_exec;

DO $$
DECLARE t text;
BEGIN
    FOREACH t IN ARRAY ARRAY['user_invitations','dining_areas','tables','table_qr_tokens','kitchen_stations',
                             'menu_categories','menu_items','menu_item_variants','add_on_groups','add_on_options',
                             'menu_item_branch_settings']
    LOOP
        EXECUTE format('ALTER TABLE core.%I ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('CREATE POLICY tenant_isolation ON core.%I TO dinecore_exec
                        USING (tenant_id = core.ctx_tenant_id()) WITH CHECK (tenant_id = core.ctx_tenant_id())', t);
    END LOOP;
END $$;

INSERT INTO meta.schema_migrations (version, name) VALUES ('003', 'staff_venue_menu');
COMMIT;
