-- =============================================================================
-- V009 — Dietary marking and allergens.
--
--   * tags gain 'non_veg' and 'egg' so every dish can carry a clear
--     veg / egg / non-veg mark (common legal practice in South Asia).
--     A dish cannot be both veg/vegan and non-veg.
--   * allergens: the 14 major food allergens (EU / UK list, also used by
--     most allergen-labelling schemes). Guests can hide dishes containing them.
-- Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM meta.schema_migrations WHERE version = '009') THEN
        RAISE EXCEPTION 'Migration V009 is already applied';
    END IF;
END $$;

ALTER TABLE core.menu_items DROP CONSTRAINT menu_items_tags_check;
ALTER TABLE core.menu_items
    ADD CONSTRAINT menu_items_tags_check
        CHECK (tags <@ ARRAY['veg','vegan','egg','non_veg','spicy','gluten_free','contains_nuts','chef_pick','new']::text[]),
    ADD CONSTRAINT menu_items_diet_check
        CHECK (NOT (tags && ARRAY['veg','vegan']::text[] AND tags && ARRAY['non_veg']::text[])),
    ADD COLUMN allergens text[] NOT NULL DEFAULT '{}'
        CHECK (allergens <@ ARRAY['gluten','crustaceans','eggs','fish','peanuts','soy','milk','tree_nuts',
                                  'celery','mustard','sesame','sulphites','lupin','molluscs']::text[]);

-- Existing "contains nuts" tags become a proper allergen.
UPDATE core.menu_items SET allergens = ARRAY['tree_nuts'] WHERE 'contains_nuts' = ANY (tags);

-- Popularity & "ordered together" read recent order lines per branch.
CREATE INDEX IF NOT EXISTS order_item_options_item_idx ON core.order_item_options (order_item_id);

INSERT INTO meta.schema_migrations (version, name) VALUES ('009', 'diet_allergens');
COMMIT;
