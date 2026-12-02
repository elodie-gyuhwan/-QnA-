-- Read-only. Hosted Supabase can delegate policy DDL separately from table ownership.
with settings as (
  select nullif(current_setting('supautils.policy_grants', true), '')::jsonb as grants
), permissions as (
  select current_user as sql_role,
         pg_get_userbyid(o.relowner) as storage_table_owner,
         o.relrowsecurity as storage_rls_enabled,
         (r.rolsuper or pg_has_role(r.oid, o.relowner, 'USAGE')) as storage_owner_access,
         coalesce((settings.grants -> r.rolname::text) ? 'storage.objects', false) as delegated_policy_ddl,
         has_table_privilege(r.oid, o.oid, 'SELECT')
           and has_table_privilege(r.oid, o.oid, 'UPDATE, DELETE, TRUNCATE')
           and has_table_privilege(r.oid, b.oid, 'SELECT')
           and has_table_privilege(r.oid, b.oid, 'UPDATE') as storage_table_access_ok
  from settings
  join pg_roles r on r.rolname = current_user
  join pg_class o on o.oid = 'storage.objects'::regclass
  join pg_class b on b.oid = 'storage.buckets'::regclass
)
select *, storage_owner_access or delegated_policy_ddl as storage_policy_ddl_ok
from permissions;
