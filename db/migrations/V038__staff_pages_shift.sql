-- =============================================================================
-- V038: which pages each person may open, and their planned shift.
--   core.users.pages      the menu pages (core.page_allows, R__10) chosen for this
--                         person. NULL = everything their role allows (everyone
--                         before V038, and owners). "My dashboard" is always there.
--                         A page never adds anything the role lacks: the role is
--                         the ceiling, pages narrow it, and the database enforces
--                         it in core.has_permission.
--   core.users.shift_*    the shift they normally work: a name (morning, night…)
--                         and its times. Planning only; attendance stays in
--                         core.staff_shifts. shift_ends < shift_starts = past midnight.
--   user_claims_type.pages  sent to the app so its menu matches.
-- Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

ALTER TABLE core.users
    ADD COLUMN pages        text[] CHECK (pages <@ ARRAY['dashboard', 'orders', 'kitchen', 'floor', 'cashier', 'bills', 'expenses',
                                                         'menu', 'tables', 'staff', 'payroll', 'settings', 'reports', 'audit']::text[]
                                          AND cardinality(pages) <= 14),
    ADD COLUMN shift_code   text CHECK (shift_code IN ('morning', 'afternoon', 'evening', 'night', 'day', 'day_night', 'custom')),
    ADD COLUMN shift_starts time,
    ADD COLUMN shift_ends   time,
    ADD CONSTRAINT users_shift_times CHECK ((shift_code IS NULL) = (shift_starts IS NULL) AND (shift_code IS NULL) = (shift_ends IS NULL));

ALTER TYPE core.user_claims_type ADD ATTRIBUTE pages text[];

INSERT INTO meta.schema_migrations (version, name) VALUES ('038', 'staff_pages_shift');
COMMIT;
