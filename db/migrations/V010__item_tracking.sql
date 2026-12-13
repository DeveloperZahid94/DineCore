-- =============================================================================
-- V010 — Per-dish tracking and timing.
--
--   * order_items get their own lifecycle: pending -> preparing -> ready -> served
--     (+ cancelled), with start / ready / served times. Kitchen tickets (one per
--     station) now follow their dishes, so one dish can go out while another is
--     still cooking.
--   * prep_minutes: expected cooking time, fixed when the order is placed (learnt
--     from this branch's history, falling back to the menu's prep time).
--   * orders.serve_together: the guest asked for everything at once. Each dish
--     then gets fire_after_seconds, so the longest dish starts first and the
--     rest start later and finish at the same time.
-- Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM meta.schema_migrations WHERE version = '010') THEN
        RAISE EXCEPTION 'Migration V010 is already applied';
    END IF;
END $$;

ALTER TABLE core.orders ADD COLUMN serve_together boolean NOT NULL DEFAULT false;

ALTER TABLE core.order_items DROP CONSTRAINT order_items_status_check;
ALTER TABLE core.order_items
    ADD CONSTRAINT order_items_status_check CHECK (status IN ('pending', 'preparing', 'ready', 'served', 'cancelled')),
    ADD COLUMN prep_minutes       int NOT NULL DEFAULT 10 CHECK (prep_minutes BETWEEN 1 AND 240),
    ADD COLUMN fire_after_seconds int NOT NULL DEFAULT 0  CHECK (fire_after_seconds BETWEEN 0 AND 14400),
    ADD COLUMN started_at timestamptz,
    ADD COLUMN ready_at   timestamptz,
    ADD COLUMN served_at  timestamptz;

-- Bring existing orders in line with their tickets.
UPDATE core.order_items oi
   SET prep_minutes = least(greatest(coalesce(mi.prep_minutes, 10), 1), 240)
  FROM core.menu_items mi WHERE mi.id = oi.menu_item_id;
UPDATE core.order_items oi
   SET status = CASE WHEN k.status = 'served' AND oi.status = 'ready' THEN 'served'
                     WHEN k.status = 'preparing' AND oi.status = 'pending' THEN 'preparing'
                     ELSE oi.status END,
       started_at = k.started_at,
       ready_at   = CASE WHEN oi.status = 'ready' THEN k.ready_at END,
       served_at  = CASE WHEN k.status = 'served' AND oi.status = 'ready' THEN k.served_at END
  FROM core.kitchen_tickets k WHERE k.id = oi.ticket_id;

-- Learning prep times: recent finished dishes per menu item.
CREATE INDEX order_items_prep_idx ON core.order_items (tenant_id, menu_item_id, ready_at DESC) WHERE ready_at IS NOT NULL;

INSERT INTO meta.schema_migrations (version, name) VALUES ('010', 'item_tracking');
COMMIT;
