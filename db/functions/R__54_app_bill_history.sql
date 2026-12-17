-- =============================================================================
-- app.* bill history: every bill of a branch (or all branches the user may see)
-- for a branch-local date range, filterable by status and searchable by bill
-- number or table, with a summary.
-- Repeatable. Runs as dinecore_exec.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL ROLE dinecore_exec;

CREATE OR REPLACE FUNCTION app.bills_list(
    p_branch_id uuid, p_from date, p_to date, p_status text, p_q text, p_limit int DEFAULT 50, p_offset int DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_branches uuid[]; v_q text := nullif(trim(p_q), ''); v_limit int := least(greatest(coalesce(p_limit, 50), 1), 200);
BEGIN
    IF NOT (core.has_permission('bill.manage') OR core.has_permission('payment.record') OR core.has_permission('report.read')) THEN
        PERFORM core.assert_permission('bill.manage');
    END IF;
    IF p_branch_id IS NULL THEN
        v_branches := app._report_branches(NULL);          -- all branches: managers / owners only
    ELSE
        PERFORM core.assert_branch(p_branch_id);
        v_branches := ARRAY[p_branch_id];
    END IF;
    PERFORM app._check_range(p_from, p_to);
    IF p_status IS NOT NULL AND p_status NOT IN ('open', 'paid', 'void') THEN
        RAISE EXCEPTION 'Unknown status' USING ERRCODE = 'DC400';
    END IF;
    IF length(v_q) > 60 THEN v_q := left(v_q, 60); END IF;

    RETURN (
        WITH f AS (
            SELECT b.*, br.name AS branch_name
              FROM core.branches br
              JOIN core.bills b ON b.branch_id = br.id
             WHERE br.id = ANY (v_branches)
               AND b.created_at >= p_from::timestamp AT TIME ZONE br.timezone AND b.created_at < (p_to + 1)::timestamp AT TIME ZONE br.timezone
               -- Short text (e.g. "5", "B2") is a table; 4+ characters also match bill numbers.
               AND (v_q IS NULL OR EXISTS (SELECT 1 FROM core.table_sessions s JOIN core.tables t ON t.id = s.table_id WHERE s.id = b.session_id
                                             AND (lower(t.label) = lower(v_q) OR lower('table ' || t.label) = lower(v_q)))
                    OR (length(v_q) >= 4 AND b.bill_number ILIKE '%' || v_q || '%'))
        ),
        paid AS (
            SELECT f.id, coalesce(sum(p.amount) FILTER (WHERE p.status = 'completed'), 0)::numeric(12,2) AS paid,
                   count(p.id) FILTER (WHERE p.status = 'reversed') AS reversals
              FROM f LEFT JOIN core.payments p ON p.bill_id = f.id GROUP BY f.id
        ),
        shown AS (
            SELECT f.*, paid.paid, paid.reversals FROM f JOIN paid ON paid.id = f.id
             WHERE p_status IS NULL OR f.status = p_status
             ORDER BY f.created_at DESC, f.id DESC
             LIMIT v_limit + 1 OFFSET greatest(coalesce(p_offset, 0), 0)
        )
        SELECT jsonb_build_object(
            -- Summary covers the date range and search, across every status.
            'summary', (SELECT jsonb_build_object(
                'bills', count(*) FILTER (WHERE f.status <> 'void'),
                'billed', coalesce(sum(f.total) FILTER (WHERE f.status <> 'void'), 0)::text,
                'collected', coalesce(sum(paid.paid) FILTER (WHERE f.status <> 'void'), 0)::text,
                'outstanding', coalesce(sum(f.total - paid.paid) FILTER (WHERE f.status = 'open'), 0)::text,
                'paid', count(*) FILTER (WHERE f.status = 'paid'),
                'open', count(*) FILTER (WHERE f.status = 'open'),
                'void', count(*) FILTER (WHERE f.status = 'void'),
                'voidedTotal', coalesce(sum(f.total) FILTER (WHERE f.status = 'void'), 0)::text,
                'average', coalesce(round(avg(f.total) FILTER (WHERE f.status = 'paid'), 2), 0)::text)
              FROM f JOIN paid ON paid.id = f.id),
            'items', coalesce((SELECT jsonb_agg(jsonb_build_object(
                'id', x.id, 'billNumber', x.bill_number, 'status', x.status, 'table', (SELECT t.label FROM core.table_sessions s JOIN core.tables t ON t.id = s.table_id WHERE s.id = x.session_id), 'branch', x.branch_name,
                'total', x.total::text, 'paid', x.paid::text, 'remaining', greatest(x.total - x.paid, 0)::text,
                'createdAt', x.created_at, 'paidAt', x.paid_at, 'voidedAt', x.voided_at, 'voidReason', x.void_reason,
                'splitMode', x.split_mode, 'reversals', x.reversals,
                'createdBy', coalesce((SELECT u.full_name FROM core.users u WHERE u.id = x.created_by), 'Guest request'))
                ORDER BY x.created_at DESC, x.id DESC)
              FROM (SELECT * FROM shown ORDER BY created_at DESC, id DESC LIMIT v_limit) x), '[]'),
            'total', (SELECT count(*) FROM f WHERE p_status IS NULL OR f.status = p_status),
            'hasMore', (SELECT count(*) > v_limit FROM shown))
    );
END $$;

COMMIT;
