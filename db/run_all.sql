-- =============================================================================
-- Manual full run (fresh database), as dinecore_owner, from the repo root:
--
--   psql "postgresql://dinecore_owner:<pwd>@localhost:5432/dinecore" -f db/run_all.sql
--
-- Bootstrap (db/bootstrap/00_roles.sql) must have been run once as superuser.
-- Versioned migrations refuse to run twice; functions and seed are repeatable.
-- Add every new file here in order (the automated runner discovers them itself).
-- =============================================================================
\set ON_ERROR_STOP on

\echo '== migrations =='
\i db/migrations/V001__foundation.sql
\i db/migrations/V002__tenancy_identity.sql
\i db/migrations/V003__staff_venue_menu.sql
\i db/migrations/V004__ordering_billing.sql
\i db/migrations/V005__platform.sql
\i db/migrations/V006__outbox_notify.sql
\i db/migrations/V007__memberships_email.sql
\i db/migrations/V008__taxes_charges.sql
\i db/migrations/V009__diet_allergens.sql
\i db/migrations/V010__item_tracking.sql
\i db/migrations/V011__floor_management.sql
\i db/migrations/V012__whatsapp.sql
\i db/migrations/V013__kitchen_voice.sql
\i db/migrations/V014__guest_voice.sql
\i db/migrations/V015__reviews.sql
\i db/migrations/V016__split_bills.sql
\i db/migrations/V017__expenses.sql
\i db/migrations/V018__table_games.sql
\i db/migrations/V019__service_staff.sql
\i db/migrations/V020__payroll.sql
\i db/migrations/V021__leave.sql
\i db/migrations/V022__assign_fallback.sql
\i db/migrations/V023__assign_overflow_new_tables.sql
\i db/migrations/V024__staff_messages.sql
\i db/migrations/V025__modules.sql
\i db/migrations/V026__record_modules.sql
\i db/migrations/V027__sql_editor_backups.sql
\i db/migrations/V028__migration_history.sql
\i db/migrations/V029__plans_and_speed.sql
\i db/migrations/V030__platform_notices.sql
\i db/migrations/V031__finance_report_indexes.sql
\i db/migrations/V032__money_accounts.sql
\i db/migrations/V033__session_control.sql
\i db/migrations/V034__order_location.sql
\i db/migrations/V035__tenant_delete.sql
\i db/migrations/V036__platform_session_family.sql
\i db/migrations/V037__online_payment.sql
\i db/migrations/V038__staff_pages_shift.sql
\i db/migrations/V039__review_indexes.sql
\i db/migrations/V040__media_storage.sql
\i db/migrations/V041__plans_inr.sql

\echo '== functions =='
\i db/functions/R__09_core_modules.sql
\i db/functions/R__10_core_authz.sql
\i db/functions/R__20_sys_auth.sql
\i db/functions/R__22_sys_invites.sql
\i db/functions/R__30_app_tenancy.sql
\i db/functions/R__31_app_staff.sql
\i db/functions/R__32_app_venue.sql
\i db/functions/R__33_app_menu.sql
\i db/functions/R__40_sys_guest.sql
\i db/functions/R__41_app_ordering.sql
\i db/functions/R__42_app_suggestions.sql
\i db/functions/R__43_app_floor.sql
\i db/functions/R__44_app_kitchen_voice.sql
\i db/functions/R__45_app_reviews.sql
\i db/functions/R__50_app_billing.sql
\i db/functions/R__51_app_taxes.sql
\i db/functions/R__52_app_whatsapp.sql
\i db/functions/R__53_app_split_bills.sql
\i db/functions/R__54_app_bill_history.sql
\i db/functions/R__55_app_paged_lists.sql
\i db/functions/R__56_app_expenses.sql
\i db/functions/R__57_app_service_staff.sql
\i db/functions/R__58_app_payroll.sql
\i db/functions/R__59_app_leave.sql
\i db/functions/R__62_app_my_dashboard.sql
\i db/functions/R__63_app_payroll_overview.sql
\i db/functions/R__64_app_modules.sql
\i db/functions/R__65_app_money_accounts.sql
\i db/functions/R__66_app_online_payment.sql
\i db/functions/R__60_app_reports.sql
\i db/functions/R__61_app_finance_reports.sql
\i db/functions/R__70_platform.sql
\i db/functions/R__71_platform_memberships.sql
\i db/functions/R__72_platform_modules.sql
\i db/functions/R__80_platform_sql.sql
\i db/functions/R__81_platform_backups.sql
\i db/functions/R__82_platform_migrations.sql
\i db/functions/R__83_platform_notices.sql
\i db/functions/R__84_platform_tenant_delete.sql
\i db/functions/R__85_platform_media.sql

\echo '== seed =='
\i db/seed/R__reference_data.sql

\echo 'DineCore database is up to date.'
