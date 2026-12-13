-- =============================================================================
-- V011 — Intelligent table management.
--
--   * Floor plan: each table gets a position (percent of its area's canvas) and
--     a shape, so the floor can be drawn the way the room really looks.
--   * Reservations: who is coming, when, for how many, optionally on which table.
--   * Merged tables: extra tables linked to one session (one bill). Guests who
--     scan a linked table's QR join that session.
--   * Table moves: append-only history of transfers, merges, splits and orders
--     moved between tables (who, when, from, to, why).
-- Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM meta.schema_migrations WHERE version = '011') THEN
        RAISE EXCEPTION 'Migration V011 is already applied';
    END IF;
END $$;

-- -----------------------------------------------------------------------------
-- Floor plan
-- -----------------------------------------------------------------------------
ALTER TABLE core.tables
    ADD COLUMN pos_x numeric(5,2) CHECK (pos_x BETWEEN 0 AND 100),
    ADD COLUMN pos_y numeric(5,2) CHECK (pos_y BETWEEN 0 AND 100),
    ADD COLUMN shape text NOT NULL DEFAULT 'square' CHECK (shape IN ('square', 'round', 'rect'));

-- -----------------------------------------------------------------------------
-- Reservations
-- -----------------------------------------------------------------------------
CREATE TABLE core.reservations (
    id               uuid        NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id        uuid        NOT NULL,
    branch_id        uuid        NOT NULL,
    table_id         uuid,
    guest_name       text        NOT NULL CHECK (length(guest_name) BETWEEN 1 AND 80),
    guest_phone      text        CHECK (length(guest_phone) <= 30),
    party_size       int         NOT NULL CHECK (party_size BETWEEN 1 AND 50),
    starts_at        timestamptz NOT NULL,
    duration_minutes int         NOT NULL DEFAULT 90 CHECK (duration_minutes BETWEEN 15 AND 480),
    status           text        NOT NULL DEFAULT 'booked' CHECK (status IN ('booked', 'seated', 'cancelled', 'no_show')),
    note             text        CHECK (length(note) <= 200),
    session_id       uuid,
    created_by       uuid,
    created_at       timestamptz NOT NULL DEFAULT now(),
    updated_at       timestamptz NOT NULL DEFAULT now(),
    version          int         NOT NULL DEFAULT 1,
    UNIQUE (tenant_id, id),
    FOREIGN KEY (tenant_id, branch_id) REFERENCES core.branches (tenant_id, id),
    FOREIGN KEY (tenant_id, branch_id, table_id) REFERENCES core.tables (tenant_id, branch_id, id),
    FOREIGN KEY (tenant_id, session_id) REFERENCES core.table_sessions (tenant_id, id)
);
CREATE INDEX reservations_day_idx ON core.reservations (tenant_id, branch_id, starts_at);
CREATE INDEX reservations_table_idx ON core.reservations (table_id, starts_at) WHERE status = 'booked';
CREATE TRIGGER reservations_touch BEFORE UPDATE ON core.reservations FOR EACH ROW EXECUTE FUNCTION core.tg_touch();

ALTER TABLE core.table_sessions
    ADD COLUMN merged_into    uuid,          -- this session was folded into another one
    ADD COLUMN reservation_id uuid;

-- -----------------------------------------------------------------------------
-- Merged tables: extra tables served by one session.
-- -----------------------------------------------------------------------------
CREATE TABLE core.session_tables (
    id          uuid        NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id   uuid        NOT NULL,
    branch_id   uuid        NOT NULL,
    session_id  uuid        NOT NULL,
    table_id    uuid        NOT NULL,
    linked_by   uuid,
    linked_at   timestamptz NOT NULL DEFAULT now(),
    released_at timestamptz,
    FOREIGN KEY (tenant_id, session_id) REFERENCES core.table_sessions (tenant_id, id),
    FOREIGN KEY (tenant_id, branch_id, table_id) REFERENCES core.tables (tenant_id, branch_id, id)
);
CREATE UNIQUE INDEX one_link_per_table ON core.session_tables (table_id) WHERE released_at IS NULL;
CREATE INDEX session_tables_session_idx ON core.session_tables (session_id) WHERE released_at IS NULL;

-- -----------------------------------------------------------------------------
-- Move history (append-only).
-- -----------------------------------------------------------------------------
CREATE TABLE core.table_moves (
    id              uuid        NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id       uuid        NOT NULL,
    branch_id       uuid        NOT NULL,
    kind            text        NOT NULL CHECK (kind IN ('transfer', 'merge', 'split', 'order_move')),
    from_table_id   uuid        NOT NULL,
    to_table_id     uuid        NOT NULL,
    from_session_id uuid,
    to_session_id   uuid,
    order_id        uuid,
    reason          text        CHECK (length(reason) <= 200),
    moved_by        uuid        NOT NULL,
    at              timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (tenant_id, branch_id) REFERENCES core.branches (tenant_id, id)
);
CREATE INDEX table_moves_branch_idx ON core.table_moves (tenant_id, branch_id, at DESC);
CREATE TRIGGER table_moves_append_only BEFORE UPDATE OR DELETE ON core.table_moves
    FOR EACH ROW EXECUTE FUNCTION core.tg_append_only();

-- Turnover analytics read closed sessions by branch and time.
CREATE INDEX sessions_branch_closed_idx ON core.table_sessions (tenant_id, branch_id, closed_at) WHERE status = 'closed';

-- -----------------------------------------------------------------------------
-- Privileges & RLS
-- -----------------------------------------------------------------------------
GRANT SELECT, INSERT, UPDATE ON core.reservations, core.session_tables TO dinecore_exec;
GRANT SELECT, INSERT         ON core.table_moves TO dinecore_exec;

DO $$
DECLARE t text;
BEGIN
    FOREACH t IN ARRAY ARRAY['reservations', 'session_tables', 'table_moves'] LOOP
        EXECUTE format('ALTER TABLE core.%I ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('CREATE POLICY tenant_isolation ON core.%I TO dinecore_exec
                        USING (tenant_id = core.ctx_tenant_id()) WITH CHECK (tenant_id = core.ctx_tenant_id())', t);
    END LOOP;
END $$;

INSERT INTO meta.schema_migrations (version, name) VALUES ('011', 'floor_management');
COMMIT;
