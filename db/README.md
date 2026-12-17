# DineCore database

PostgreSQL 18. **The SQL in this folder is the source of truth.** Every script can be run by hand with `psql`; the Node runner (`npm run db:migrate`) only adds bookkeeping.

## Layout

| Folder                       | What                                             | Runs                                                                          |
| ---------------------------- | ------------------------------------------------ | ----------------------------------------------------------------------------- |
| `bootstrap/00_roles.sql`     | Creates the database roles                          | Once per server, as superuser                                                 |
| `migrations/V###__name.sql`  | Schemas, tables, indexes, RLS, grants            | Once each, in order. **Never edit after it has been applied**: add a new file |
| `functions/R__##_module.sql` | Stored functions (all CRUD), one file per module | Re-run whenever changed (`CREATE OR REPLACE`)                                 |
| `seed/R__*.sql`              | Reference data (roles, permissions, plans)       | Re-run whenever changed (idempotent upserts)                                  |
| `tests/T###__name.sql`       | Security tests, run **as the API role**          | `npm run db:test` (they roll back)                                            |
| `run_all.sql`                | Manual full run of everything above, in order    | `psql … -f db/run_all.sql`                                                    |

## Security model

| Role             | Can log in    | Owns                      | Can do                                                                               |
| ---------------- | ------------- | ------------------------- | ------------------------------------------------------------------------------------ |
| `dinecore_owner` | yes           | tables, `sys.*` functions | Runs migrations                                                                      |
| `dinecore_exec`  | no            | `app.*` functions         | DML on tenant tables, **subject to RLS**                                             |
| `dinecore_app`   | yes (the API) | nothing                   | **Only `EXECUTE` on `app.*` and `sys.*` functions.** No table access, no temp tables |
| `dinecore_sql`   | no            | the two runner functions in `data` | Runs statements typed in the platform SQL editor: `SELECT`, and `UPDATE` / `DELETE` where granted, on the `data.*` views only |

- **`app.*`**: tenant-scoped functions. Tenant and user come from `SET LOCAL app.tenant_id / app.user_id`, which the API sets from the **verified JWT**, never from request input. RLS policies on every tenant table enforce isolation even if a function has a bug.
- **`sys.*`**: the few functions that run before a tenant is known (register, login, refresh, logout, password reset). They are owned by the table owner, so review them most carefully.
- There is no `DELETE` for the application. Records are archived instead, and the audit log is append-only (enforced by a trigger).
- Functions raise `DCxxx` SQLSTATEs that the API maps to HTTP: `DC400` 400 · `DC401` 401 · `DC403` 403 · `DC404` 404 · `DC409` 409 · `DC422` 422. The `HINT` carries a machine code such as `plan_limit` or `version_conflict`.

## Writing a new `app` function (checklist)

```sql
CREATE OR REPLACE FUNCTION app.thing_update(p_id uuid, p_version int, …)
RETURNS int
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp          -- 1. no search_path hijacking
AS $$
#variable_conflict use_column
BEGIN
    PERFORM core.assert_permission('thing.manage');   -- 2. permission (DC403)
    PERFORM core.assert_branch(v_branch_id);         -- 3. branch scope (DC404)
    UPDATE … WHERE id = p_id AND version = p_version  -- 4. optimistic lock (DC409)
    PERFORM core.audit('thing.updated', 'thing', p_id, …); -- 5. audit every write
END $$;
```

Files in `functions/` that create `app` functions start with `SET LOCAL ROLE dinecore_exec;` so the function is owned by the RLS-bound role.

> **Never `RAISE` after a write you need to keep.** An exception rolls back the whole call. For example, refresh-token reuse detection revokes the token family and then returns zero rows instead of raising (see `sys.auth_rotate_session`).

## Manual run (e.g. on a server without Node)

```bash
# 1. once, as superuser
psql -U postgres -d dinecore -v owner_password='…' -v app_password='…' -f db/bootstrap/00_roles.sql
# 2. everything else, as the owner, from the repo root
psql "postgresql://dinecore_owner:…@host:5432/dinecore" -f db/run_all.sql
```

**Lists that grow** need an index that starts with `(tenant_id, branch_id, <date>)`. Filter days as `x >= p_from::timestamp AT TIME ZONE tz AND x < (p_to + 1)::timestamp AT TIME ZONE tz`, because `(x AT TIME ZONE tz)::date BETWEEN …` cannot use it. Call permission helpers once into a variable, never once per row.

After adding a table or column, touch `functions/R__80_platform_sql.sql` so the SQL editor's views are rebuilt (`T021` fails until then). Hide new secret columns there.

The runner (`apps/api/src/infrastructure/database/migrator.ts`) is shared by `npm run db:migrate`, the pipeline and the platform console's Migrations screen.

Remember to add new files to `run_all.sql`; the Node runner discovers them automatically.

## Local development

```bash
docker compose up -d --wait     # Postgres on localhost:5433, Mailpit UI on http://localhost:8026
npm run db:migrate              # apply pending migrations + changed functions/seed
npm run db:status               # show what would run
npm run db:test                 # security tests as the API role
npm run db:psql                 # psql shell as the owner
```
