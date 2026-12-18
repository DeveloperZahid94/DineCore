-- =============================================================================
-- V034 — Ordering only at the restaurant. A photo of a table's QR code must not
-- let someone order (or open the table) from home.
--
--   branches.geo_mode      off | confirm | strict
--                            confirm: a phone that cannot share its location may still
--                                     order, but its orders wait for a waiter (held)
--                            strict:  a phone must be at the restaurant to join at all
--   branches.geo_lat/lng   the restaurant's position (set once from Settings)
--   branches.geo_radius_m  how far from it still counts as "here"
--   session_guests.location  inside | unknown   (a phone found away is refused, never stored)
--
-- Coordinates of guests are never stored: only whether the phone was inside.
-- Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

ALTER TABLE core.branches
    ADD COLUMN geo_mode     text         NOT NULL DEFAULT 'off' CHECK (geo_mode IN ('off', 'confirm', 'strict')),
    ADD COLUMN geo_lat      numeric(9,6) CHECK (geo_lat BETWEEN -90 AND 90),
    ADD COLUMN geo_lng      numeric(9,6) CHECK (geo_lng BETWEEN -180 AND 180),
    ADD COLUMN geo_radius_m int          NOT NULL DEFAULT 150 CHECK (geo_radius_m BETWEEN 30 AND 2000),
    ADD CONSTRAINT branches_geo_needs_point CHECK (geo_mode = 'off' OR (geo_lat IS NOT NULL AND geo_lng IS NOT NULL));

ALTER TABLE core.session_guests
    ADD COLUMN location    text CHECK (location IN ('inside', 'unknown')),
    ADD COLUMN location_at timestamptz;

INSERT INTO meta.schema_migrations (version, name) VALUES ('034', 'order_location');

COMMIT;
