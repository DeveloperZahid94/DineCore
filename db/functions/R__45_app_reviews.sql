-- =============================================================================
-- app.* guest ratings & reviews: submit (guest) and the report (staff).
-- Repeatable. Runs as dinecore_exec.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL ROLE dinecore_exec;

-- Tags a guest can tap. Anything else is refused (no free-text tags).
CREATE OR REPLACE FUNCTION app._review_tags() RETURNS text[]
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT ARRAY['tasty_food', 'friendly_staff', 'fast_service', 'great_value', 'nice_ambience', 'clean',
                 'slow_service', 'cold_food', 'wrong_order', 'too_pricey', 'noisy', 'small_portions']
$$;
REVOKE EXECUTE ON FUNCTION app._review_tags() FROM dinecore_app;

-- This guest's own review for the visit (or null).
CREATE OR REPLACE FUNCTION app._guest_review(p_session_id uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT jsonb_build_object('rating', r.rating, 'food', r.food, 'service', r.service, 'tags', to_jsonb(r.tags),
                              'comment', r.comment, 'createdAt', r.created_at)
      FROM core.reviews r WHERE r.guest_id = core.ctx_guest_id() AND r.session_id = p_session_id
$$;
REVOKE EXECUTE ON FUNCTION app._guest_review(uuid) FROM dinecore_app;

-- Submit or change the review. Allowed while the table is open and for two hours
-- after it closes (guest tokens stop working then). Only after ordering something.
CREATE OR REPLACE FUNCTION app.guest_review_submit(p_rating int, p_food int, p_service int, p_tags text[], p_comment text)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_s core.table_sessions; v_new boolean;
BEGIN
    v_s := app._require_guest(false);
    IF NOT EXISTS (SELECT 1 FROM core.orders o WHERE o.session_id = v_s.id AND o.status <> 'cancelled') THEN
        RAISE EXCEPTION 'You can rate your visit after ordering' USING ERRCODE = 'DC422', HINT = 'nothing_ordered';
    END IF;
    IF NOT (coalesce(p_tags, '{}') <@ app._review_tags()) THEN
        RAISE EXCEPTION 'Unknown tag' USING ERRCODE = 'DC400', HINT = 'invalid_tag';
    END IF;
    BEGIN
        INSERT INTO core.reviews AS r (tenant_id, branch_id, session_id, guest_id, table_id, rating, food, service, tags, comment)
        VALUES (v_s.tenant_id, v_s.branch_id, v_s.id, core.ctx_guest_id(), v_s.table_id, p_rating, p_food, p_service,
                coalesce((SELECT array_agg(DISTINCT t) FROM unnest(p_tags) t), '{}'), nullif(trim(p_comment), ''))
        ON CONFLICT (guest_id) DO UPDATE SET rating = EXCLUDED.rating, food = EXCLUDED.food, service = EXCLUDED.service,
            tags = EXCLUDED.tags, comment = EXCLUDED.comment
        RETURNING (xmax = 0) INTO v_new;
    EXCEPTION WHEN check_violation THEN
        RAISE EXCEPTION 'Ratings go from 1 to 5 stars; comments up to 500 characters' USING ERRCODE = 'DC400', HINT = 'invalid_review';
    END;
    IF v_new THEN
        PERFORM core.emit('review.created', v_s.branch_id, NULL,
            jsonb_build_object('rating', p_rating, 'tableLabel', (SELECT label FROM core.tables WHERE id = v_s.table_id),
                               'hasComment', nullif(trim(p_comment), '') IS NOT NULL));
    END IF;
    RETURN app._guest_review(v_s.id);
END $$;

-- Reviews report: averages, star distribution, tags, latest comments.
CREATE OR REPLACE FUNCTION app.report_reviews(p_branch_id uuid, p_from date, p_to date)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_branches uuid[];
BEGIN
    v_branches := app._report_branches(p_branch_id);
    PERFORM app._check_range(p_from, p_to);
    RETURN (
        WITH r AS (
            SELECT rv.*, br.name AS branch_name, t.label AS table_label
              FROM core.reviews rv JOIN core.branches br ON br.id = rv.branch_id JOIN core.tables t ON t.id = rv.table_id
             WHERE rv.branch_id = ANY (v_branches)
               AND rv.created_at >= p_from::timestamp AT TIME ZONE br.timezone AND rv.created_at < (p_to + 1)::timestamp AT TIME ZONE br.timezone
        )
        SELECT jsonb_build_object(
            'count', (SELECT count(*) FROM r),
            'average', (SELECT round(avg(rating), 2) FROM r),
            'food', (SELECT round(avg(food), 2) FROM r),
            'service', (SELECT round(avg(service), 2) FROM r),
            'stars', (SELECT jsonb_object_agg(s, (SELECT count(*) FROM r WHERE r.rating = s)) FROM generate_series(1, 5) s),
            'tags', coalesce((SELECT jsonb_agg(jsonb_build_object('tag', tag, 'count', n) ORDER BY n DESC, tag)
                              FROM (SELECT unnest(tags) AS tag, count(*) AS n FROM r GROUP BY 1) x), '[]'),
            'latest', coalesce((SELECT jsonb_agg(jsonb_build_object(
                                    'id', id, 'rating', rating, 'food', food, 'service', service, 'tags', to_jsonb(tags),
                                    'comment', comment, 'table', table_label, 'branch', branch_name, 'at', created_at)
                                    ORDER BY created_at DESC)
                                FROM (SELECT * FROM r ORDER BY created_at DESC LIMIT 300) l), '[]'))
    );
END $$;

COMMIT;
