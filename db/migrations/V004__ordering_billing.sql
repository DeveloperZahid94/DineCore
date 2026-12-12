-- =============================================================================
-- V004 — Table sessions & guests, orders (with immutable price snapshots),
-- kitchen tickets, order events, service requests, transactional outbox,
-- bills, payments & reversals.
-- Run as dinecore_owner.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM meta.schema_migrations WHERE version = '004') THEN
        RAISE EXCEPTION 'Migration V004 is already applied';
    END IF;
END $$;

-- Guest context (set by the API after resolving a guest token):
--   app.tenant_id, app.guest_id, app.session_id
CREATE FUNCTION core.ctx_guest_id() RETURNS uuid
LANGUAGE sql STABLE PARALLEL SAFE
AS $$ SELECT nullif(current_setting('app.guest_id', true), '')::uuid $$;

CREATE FUNCTION core.ctx_session_id() RETURNS uuid
LANGUAGE sql STABLE PARALLEL SAFE
AS $$ SELECT nullif(current_setting('app.session_id', true), '')::uuid $$;

-- -----------------------------------------------------------------------------
-- Table sessions: at most ONE open session per table (partial unique index).
-- -----------------------------------------------------------------------------
CREATE TABLE core.table_sessions (
    id            uuid        NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id     uuid        NOT NULL,
    branch_id     uuid        NOT NULL,
    table_id      uuid        NOT NULL,
    status        text        NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'bill_requested', 'closed')),
    confirmed     boolean     NOT NULL DEFAULT false,      -- staff has vouched for this session (anti-prank)
    opened_at     timestamptz NOT NULL DEFAULT now(),
    closed_at     timestamptz,
    closed_by     uuid,
    version       int         NOT NULL DEFAULT 1,
    updated_at    timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, id),
    FOREIGN KEY (tenant_id, branch_id, table_id) REFERENCES core.tables (tenant_id, branch_id, id)
);
CREATE UNIQUE INDEX one_open_session_per_table ON core.table_sessions (table_id) WHERE status <> 'closed';
CREATE INDEX sessions_branch_open_idx ON core.table_sessions (tenant_id, branch_id) WHERE status <> 'closed';
CREATE TRIGGER sessions_touch BEFORE UPDATE ON core.table_sessions FOR EACH ROW EXECUTE FUNCTION core.tg_touch();

CREATE TABLE core.session_guests (
    id           uuid        NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id    uuid        NOT NULL,
    session_id   uuid        NOT NULL,
    token_hash   bytea       NOT NULL UNIQUE CHECK (length(token_hash) = 32),
    created_at   timestamptz NOT NULL DEFAULT now(),
    last_seen_at timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (tenant_id, session_id) REFERENCES core.table_sessions (tenant_id, id)
);
CREATE INDEX guests_session_idx ON core.session_guests (session_id);

-- -----------------------------------------------------------------------------
-- Orders. Names and prices are SNAPSHOTS: later menu edits never change history.
-- -----------------------------------------------------------------------------
CREATE TABLE core.order_counters (
    branch_id   uuid NOT NULL REFERENCES core.branches (id),
    day         date NOT NULL,
    last_number int  NOT NULL DEFAULT 0,
    PRIMARY KEY (branch_id, day)
);

CREATE TABLE core.orders (
    id              uuid          NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id       uuid          NOT NULL,
    branch_id       uuid          NOT NULL,
    session_id      uuid          NOT NULL,
    table_id        uuid          NOT NULL,
    guest_id        uuid,
    placed_by_user  uuid,                                   -- when a waiter places it
    order_day       date          NOT NULL,
    order_number    int           NOT NULL,
    status          text          NOT NULL DEFAULT 'pending'
                                  CHECK (status IN ('awaiting_confirmation','pending','accepted','preparing','ready','served','completed','cancelled')),
    idempotency_key uuid          NOT NULL,
    note            text          CHECK (length(note) <= 300),
    subtotal        numeric(12,2) NOT NULL CHECK (subtotal >= 0),
    placed_at       timestamptz   NOT NULL DEFAULT now(),
    accepted_at     timestamptz,
    ready_at        timestamptz,
    served_at       timestamptz,
    cancelled_at    timestamptz,
    cancel_reason   text          CHECK (length(cancel_reason) <= 300),
    cancelled_by    uuid,
    version         int           NOT NULL DEFAULT 1,
    updated_at      timestamptz   NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, id),
    UNIQUE (tenant_id, idempotency_key),                   -- duplicate submissions => same order
    UNIQUE (branch_id, order_day, order_number),
    FOREIGN KEY (tenant_id, session_id) REFERENCES core.table_sessions (tenant_id, id),
    CHECK (status <> 'cancelled' OR cancel_reason IS NOT NULL)
);
CREATE INDEX orders_session_idx ON core.orders (session_id);
CREATE INDEX orders_branch_active_idx ON core.orders (tenant_id, branch_id, placed_at DESC)
    WHERE status NOT IN ('completed', 'cancelled');
CREATE INDEX orders_branch_time_idx ON core.orders (tenant_id, branch_id, placed_at DESC);
CREATE TRIGGER orders_touch BEFORE UPDATE ON core.orders FOR EACH ROW EXECUTE FUNCTION core.tg_touch();

-- One ticket per (order, station). Items without a station go to a NULL-station ticket.
CREATE TABLE core.kitchen_tickets (
    id           uuid        NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id    uuid        NOT NULL,
    branch_id    uuid        NOT NULL,
    order_id     uuid        NOT NULL,
    station_id   uuid,
    station_name text,
    status       text        NOT NULL DEFAULT 'new'
                             CHECK (status IN ('held','new','accepted','preparing','ready','served','cancelled')),
    created_at   timestamptz NOT NULL DEFAULT now(),
    released_at  timestamptz,
    accepted_at  timestamptz,
    started_at   timestamptz,
    ready_at     timestamptz,
    served_at    timestamptz,
    version      int         NOT NULL DEFAULT 1,
    updated_at   timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, id),
    FOREIGN KEY (tenant_id, order_id) REFERENCES core.orders (tenant_id, id)
);
CREATE INDEX tickets_active_idx ON core.kitchen_tickets (tenant_id, branch_id, created_at)
    WHERE status IN ('new','accepted','preparing','ready');
CREATE INDEX tickets_order_idx ON core.kitchen_tickets (order_id);
CREATE TRIGGER tickets_touch BEFORE UPDATE ON core.kitchen_tickets FOR EACH ROW EXECUTE FUNCTION core.tg_touch();

CREATE TABLE core.order_items (
    id             uuid          NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id      uuid          NOT NULL,
    order_id       uuid          NOT NULL,
    ticket_id      uuid          NOT NULL,
    menu_item_id   uuid          NOT NULL,
    name           text          NOT NULL,
    variant_id     uuid,
    variant_name   text,
    unit_price     numeric(12,2) NOT NULL CHECK (unit_price >= 0),     -- base/variant + options
    quantity       int           NOT NULL CHECK (quantity BETWEEN 1 AND 50),
    line_total     numeric(12,2) NOT NULL CHECK (line_total >= 0),
    note           text          CHECK (length(note) <= 200),
    status         text          NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','ready','cancelled')),
    UNIQUE (tenant_id, id),
    FOREIGN KEY (tenant_id, order_id)  REFERENCES core.orders (tenant_id, id),
    FOREIGN KEY (tenant_id, ticket_id) REFERENCES core.kitchen_tickets (tenant_id, id)
);
CREATE INDEX order_items_order_idx ON core.order_items (order_id);
CREATE INDEX order_items_ticket_idx ON core.order_items (ticket_id);
CREATE INDEX order_items_menu_idx ON core.order_items (tenant_id, menu_item_id);

CREATE TABLE core.order_item_options (
    id            uuid          NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id     uuid          NOT NULL,
    order_item_id uuid          NOT NULL,
    option_id     uuid          NOT NULL,
    group_name    text          NOT NULL,
    option_name   text          NOT NULL,
    price         numeric(12,2) NOT NULL CHECK (price >= 0),
    FOREIGN KEY (tenant_id, order_item_id) REFERENCES core.order_items (tenant_id, id)
);
CREATE INDEX order_item_options_item_idx ON core.order_item_options (order_item_id);

-- Status history for orders and tickets (append-only).
CREATE TABLE core.order_events (
    id          bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    tenant_id   uuid        NOT NULL,
    order_id    uuid        NOT NULL,
    ticket_id   uuid,
    from_status text,
    to_status   text        NOT NULL,
    actor_type  text        NOT NULL CHECK (actor_type IN ('user','customer','system')),
    actor_id    uuid,
    note        text,
    at          timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (tenant_id, order_id) REFERENCES core.orders (tenant_id, id)
);
CREATE INDEX order_events_order_idx ON core.order_events (order_id, at);
CREATE TRIGGER order_events_append_only BEFORE UPDATE OR DELETE ON core.order_events
    FOR EACH ROW EXECUTE FUNCTION core.tg_append_only();

-- -----------------------------------------------------------------------------
-- Customer service requests (call waiter / request bill). One open per kind per session.
-- -----------------------------------------------------------------------------
CREATE TABLE core.service_requests (
    id              uuid        NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id       uuid        NOT NULL,
    branch_id       uuid        NOT NULL,
    session_id      uuid        NOT NULL,
    table_id        uuid        NOT NULL,
    kind            text        NOT NULL CHECK (kind IN ('waiter','bill','water','cutlery')),
    note            text        CHECK (length(note) <= 200),
    status          text        NOT NULL DEFAULT 'open' CHECK (status IN ('open','acknowledged','resolved')),
    created_at      timestamptz NOT NULL DEFAULT now(),
    acknowledged_at timestamptz,
    acknowledged_by uuid,
    resolved_at     timestamptz,
    resolved_by     uuid,
    UNIQUE (tenant_id, id),
    FOREIGN KEY (tenant_id, session_id) REFERENCES core.table_sessions (tenant_id, id)
);
CREATE UNIQUE INDEX one_open_request_per_kind ON core.service_requests (session_id, kind) WHERE status <> 'resolved';
CREATE INDEX service_requests_open_idx ON core.service_requests (tenant_id, branch_id) WHERE status <> 'resolved';

-- -----------------------------------------------------------------------------
-- Transactional outbox: events are written in the SAME transaction as the
-- business change, then published to Socket.IO by the dispatcher.
-- -----------------------------------------------------------------------------
CREATE TABLE core.outbox_events (
    id           bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    tenant_id    uuid        NOT NULL,
    branch_id    uuid,
    session_id   uuid,
    topic        text        NOT NULL,
    payload      jsonb       NOT NULL DEFAULT '{}'::jsonb,
    created_at   timestamptz NOT NULL DEFAULT now(),
    published_at timestamptz,
    attempts     int         NOT NULL DEFAULT 0
);
CREATE INDEX outbox_pending_idx ON core.outbox_events (id) WHERE published_at IS NULL;

CREATE FUNCTION core.emit(p_topic text, p_branch_id uuid, p_session_id uuid, p_payload jsonb)
RETURNS void LANGUAGE sql VOLATILE
SET search_path = pg_catalog, pg_temp
AS $$
    INSERT INTO core.outbox_events (tenant_id, branch_id, session_id, topic, payload)
    VALUES (core.ctx_tenant_id(), p_branch_id, p_session_id, p_topic, coalesce(p_payload, '{}'::jsonb))
$$;

-- -----------------------------------------------------------------------------
-- Billing. Totals are computed by the database, never by a client.
-- -----------------------------------------------------------------------------
CREATE TABLE core.bill_counters (
    branch_id   uuid NOT NULL REFERENCES core.branches (id),
    year        int  NOT NULL,
    last_number int  NOT NULL DEFAULT 0,
    PRIMARY KEY (branch_id, year)
);

CREATE TABLE core.bills (
    id                  uuid          NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id           uuid          NOT NULL,
    branch_id           uuid          NOT NULL,
    session_id          uuid          NOT NULL,
    bill_number         text          NOT NULL,
    status              text          NOT NULL DEFAULT 'open' CHECK (status IN ('open','paid','void')),
    subtotal            numeric(12,2) NOT NULL CHECK (subtotal >= 0),
    service_charge      numeric(12,2) NOT NULL CHECK (service_charge >= 0),
    tax                 numeric(12,2) NOT NULL CHECK (tax >= 0),
    total               numeric(12,2) NOT NULL CHECK (total >= 0),
    tax_rate            numeric(5,2)  NOT NULL,
    service_charge_rate numeric(5,2)  NOT NULL,
    tax_inclusive       boolean       NOT NULL,
    created_by          uuid,
    created_at          timestamptz   NOT NULL DEFAULT now(),
    paid_at             timestamptz,
    voided_at           timestamptz,
    void_reason         text,
    version             int           NOT NULL DEFAULT 1,
    updated_at          timestamptz   NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, id),
    UNIQUE (branch_id, bill_number),
    FOREIGN KEY (tenant_id, session_id) REFERENCES core.table_sessions (tenant_id, id),
    CHECK (status <> 'void' OR void_reason IS NOT NULL)
);
CREATE UNIQUE INDEX one_live_bill_per_session ON core.bills (session_id) WHERE status <> 'void';
CREATE INDEX bills_branch_paid_idx ON core.bills (tenant_id, branch_id, paid_at) WHERE status = 'paid';
CREATE TRIGGER bills_touch BEFORE UPDATE ON core.bills FOR EACH ROW EXECUTE FUNCTION core.tg_touch();

CREATE TABLE core.bill_items (
    id            uuid          NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id     uuid          NOT NULL,
    bill_id       uuid          NOT NULL,
    order_item_id uuid,
    description   text          NOT NULL,
    quantity      int           NOT NULL CHECK (quantity > 0),
    unit_price    numeric(12,2) NOT NULL,
    line_total    numeric(12,2) NOT NULL,
    FOREIGN KEY (tenant_id, bill_id) REFERENCES core.bills (tenant_id, id)
);
CREATE INDEX bill_items_bill_idx ON core.bill_items (bill_id);

CREATE TABLE core.payments (
    id              uuid          NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id       uuid          NOT NULL,
    branch_id       uuid          NOT NULL,
    bill_id         uuid          NOT NULL,
    method          text          NOT NULL DEFAULT 'cash' CHECK (method IN ('cash')),
    amount          numeric(12,2) NOT NULL CHECK (amount > 0),
    tendered        numeric(12,2) NOT NULL CHECK (tendered >= amount),
    change_due      numeric(12,2) NOT NULL CHECK (change_due >= 0),
    status          text          NOT NULL DEFAULT 'completed' CHECK (status IN ('completed','reversed')),
    idempotency_key uuid          NOT NULL,
    recorded_by     uuid          NOT NULL,
    recorded_at     timestamptz   NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, id),
    UNIQUE (tenant_id, idempotency_key),                   -- duplicate taps => one payment
    FOREIGN KEY (tenant_id, bill_id) REFERENCES core.bills (tenant_id, id)
);
CREATE INDEX payments_bill_idx ON core.payments (bill_id);
CREATE INDEX payments_branch_time_idx ON core.payments (tenant_id, branch_id, recorded_at);

-- Financial records are never edited: only the status may change (completed -> reversed).
CREATE FUNCTION core.tg_payments_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Payments cannot be deleted' USING ERRCODE = 'DC403';
    END IF;
    IF (NEW.amount, NEW.tendered, NEW.change_due, NEW.bill_id, NEW.recorded_by, NEW.recorded_at, NEW.idempotency_key)
       IS DISTINCT FROM (OLD.amount, OLD.tendered, OLD.change_due, OLD.bill_id, OLD.recorded_by, OLD.recorded_at, OLD.idempotency_key)
       OR NOT (OLD.status = 'completed' AND NEW.status = 'reversed') THEN
        RAISE EXCEPTION 'Payments are immutable; use a reversal' USING ERRCODE = 'DC403';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER payments_guard BEFORE UPDATE OR DELETE ON core.payments FOR EACH ROW EXECUTE FUNCTION core.tg_payments_guard();

CREATE TABLE core.payment_reversals (
    id          uuid        NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    tenant_id   uuid        NOT NULL,
    payment_id  uuid        NOT NULL UNIQUE,
    reason      text        NOT NULL CHECK (length(reason) BETWEEN 3 AND 300),
    reversed_by uuid        NOT NULL,
    reversed_at timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (tenant_id, payment_id) REFERENCES core.payments (tenant_id, id)
);
CREATE TRIGGER payment_reversals_append_only BEFORE UPDATE OR DELETE ON core.payment_reversals
    FOR EACH ROW EXECUTE FUNCTION core.tg_append_only();

-- -----------------------------------------------------------------------------
-- Privileges & RLS
-- -----------------------------------------------------------------------------
GRANT SELECT, INSERT, UPDATE ON
    core.table_sessions, core.session_guests, core.order_counters, core.orders, core.kitchen_tickets,
    core.order_items, core.service_requests, core.bill_counters, core.bills, core.payments
TO dinecore_exec;
GRANT SELECT, INSERT ON core.order_item_options, core.order_events, core.outbox_events,
                        core.bill_items, core.payment_reversals TO dinecore_exec;

DO $$
DECLARE t text;
BEGIN
    FOREACH t IN ARRAY ARRAY['table_sessions','session_guests','orders','kitchen_tickets','order_items',
                             'order_item_options','order_events','service_requests','outbox_events',
                             'bills','bill_items','payments','payment_reversals']
    LOOP
        EXECUTE format('ALTER TABLE core.%I ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('CREATE POLICY tenant_isolation ON core.%I TO dinecore_exec
                        USING (tenant_id = core.ctx_tenant_id()) WITH CHECK (tenant_id = core.ctx_tenant_id())', t);
    END LOOP;
END $$;
-- Counters carry no tenant data beyond a branch id; access only via functions.
ALTER TABLE core.order_counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.bill_counters  ENABLE ROW LEVEL SECURITY;
CREATE POLICY branch_of_tenant ON core.order_counters TO dinecore_exec
    USING (EXISTS (SELECT 1 FROM core.branches b WHERE b.id = branch_id))
    WITH CHECK (EXISTS (SELECT 1 FROM core.branches b WHERE b.id = branch_id));
CREATE POLICY branch_of_tenant ON core.bill_counters TO dinecore_exec
    USING (EXISTS (SELECT 1 FROM core.branches b WHERE b.id = branch_id))
    WITH CHECK (EXISTS (SELECT 1 FROM core.branches b WHERE b.id = branch_id));

INSERT INTO meta.schema_migrations (version, name) VALUES ('004', 'ordering_billing');
COMMIT;
