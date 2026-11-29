-- public_profiles: make the view read-only for clients (SELECT for `authenticated` only).
--
-- Why: 20261202000100_create_shortform_tables.sql ran
--   revoke all on public.public_profiles from public, anon;
--   grant select on public.public_profiles to authenticated;
-- but never revoked from `authenticated`. Supabase's default privileges had already granted
-- ALL (INSERT/UPDATE/DELETE/TRUNCATE/REFERENCES/TRIGGER) to it when the view was created.
-- A single-table view is auto-updatable and runs with the owner's rights, so any signed-in
-- user could update or delete other users' rows in `profiles` through it, bypassing RLS.
-- service_role and postgres privileges are not touched.
--
-- BEFORE APPLYING (run one at a time):
--   -- who can write today (expect authenticated with INSERT/UPDATE/DELETE/... rows):
--   select grantee, privilege_type from information_schema.role_table_grants
--     where table_schema = 'public' and table_name = 'public_profiles' order by grantee, privilege_type;
--   -- the view must still be a plain single-table view over profiles:
--   select pg_get_viewdef('public.public_profiles'::regclass);
--
-- AFTER APPLYING (run one at a time):
--   -- expect exactly one row for authenticated: SELECT (plus service_role / postgres rows, unchanged):
--   select grantee, privilege_type from information_schema.role_table_grants
--     where table_schema = 'public' and table_name = 'public_profiles' order by grantee, privilege_type;
--   -- expect false for every write privilege:
--   select has_table_privilege('authenticated', 'public.public_profiles', 'INSERT') as can_insert,
--          has_table_privilege('authenticated', 'public.public_profiles', 'UPDATE') as can_update,
--          has_table_privilege('authenticated', 'public.public_profiles', 'DELETE') as can_delete,
--          has_table_privilege('authenticated', 'public.public_profiles', 'SELECT') as can_select;
--
-- ROLLBACK (this reopens the hole; only for debugging):
--   grant insert, update, delete, truncate, references, trigger
--     on public.public_profiles to authenticated;

revoke all on public.public_profiles from anon, authenticated, public;

grant select on public.public_profiles to authenticated;
