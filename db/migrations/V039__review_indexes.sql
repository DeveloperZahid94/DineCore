-- =============================================================================
-- V039: indexes for hot paths found in the 2026-12 code review.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

-- Waiter auto-assign (core.assign_pick, on every table open/close) looks up each on-shift
-- waiter's latest assignment by waiter_id alone; no index started with waiter_id.
CREATE INDEX IF NOT EXISTS sessions_waiter_assigned_idx
    ON core.table_sessions (waiter_id, assigned_at DESC) WHERE waiter_id IS NOT NULL;

-- Per-person pay and the staff home page (app._pay_calc, app.my_dashboard, app.my_leave)
-- read one person's shifts for a month.
CREATE INDEX IF NOT EXISTS staff_shifts_user_time_idx
    ON core.staff_shifts (tenant_id, user_id, started_at);

-- "Calls I answered this month" on the staff home page.
CREATE INDEX IF NOT EXISTS service_requests_ack_idx
    ON core.service_requests (tenant_id, acknowledged_by, created_at) WHERE acknowledged_by IS NOT NULL;

-- sys.outbox_purge removes sign-in rows long past their expiry.
CREATE INDEX IF NOT EXISTS refresh_tokens_expires_idx ON core.refresh_tokens (expires_at);

INSERT INTO meta.schema_migrations (version, name) VALUES ('039', 'review_indexes') ON CONFLICT (version) DO NOTHING;
COMMIT;
