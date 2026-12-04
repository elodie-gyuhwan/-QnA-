-- Read-only audit as the migration owner, before and after applying the board migration.
-- Use a consistent snapshot and compare counts/digests with writes paused for the comparison.
begin isolation level repeatable read read only;
set local timezone = 'UTC';

select current_user as sql_role,
       (has_table_privilege(current_user, 'auth.sessions', 'SELECT') and not row_security_active('auth.sessions')) as session_lookup_ok,
       current_setting('pgrst.db_schemas', true) as exposed_schemas_setting,
       pg_get_viewdef('public.hermes_public_questions'::regclass, true) as board_definition;

-- Includes direct and inherited table/column grants, and dependent views/materialized views in any schema.
with recursive surfaces(oid) as (
  select unnest(array['public.questions'::regclass, 'public.student_profiles'::regclass,
    'public.hermes_public_questions'::regclass, 'storage.objects'::regclass])::oid
  union
  select rw.ev_class from surfaces s
  join pg_depend d on d.refclassid = 'pg_class'::regclass and d.refobjid = s.oid
      and d.classid = 'pg_rewrite'::regclass
  join pg_rewrite rw on rw.oid = d.objid
  join pg_class c on c.oid = rw.ev_class and c.relkind in ('v', 'm')
)
select s.oid::regclass as relation, c.reloptions, c.relrowsecurity as rls,
       has_schema_privilege('anon', c.relnamespace, 'USAGE') and has_any_column_privilege('anon', s.oid, 'SELECT') as anon_read_grant,
       has_schema_privilege('authenticated', c.relnamespace, 'USAGE') and has_any_column_privilege('authenticated', s.oid, 'SELECT') as authenticated_read_grant,
       exists (
         select from aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
         where a.grantee = 0 and a.privilege_type = 'SELECT'
         union all
         select from pg_attribute col cross join lateral aclexplode(col.attacl) a
         where col.attrelid = s.oid and not col.attisdropped and a.grantee = 0 and a.privilege_type = 'SELECT'
       ) as public_read_grant
from surfaces s join pg_class c on c.oid = s.oid order by s.oid::regclass::text;

select schemaname, tablename, policyname, permissive, roles, cmd, qual, with_check
from pg_policies
where (schemaname, tablename) in (('public','questions'), ('public','student_profiles'), ('storage','objects'))
order by schemaname, tablename, policyname;

-- Review exposed routines, including SECURITY DEFINER and matching routine bodies.
select n.nspname as schema, p.oid::regprocedure as routine, p.prosecdef as security_definer,
       has_function_privilege('anon', p.oid, 'EXECUTE') as anon_execute,
       has_function_privilege('authenticated', p.oid, 'EXECUTE') as authenticated_execute
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where p.prokind in ('f', 'p') and n.nspname not in ('pg_catalog', 'information_schema', 'hermes_private')
  and ((has_schema_privilege('anon', n.oid, 'USAGE') and has_function_privilege('anon', p.oid, 'EXECUTE'))
    or (has_schema_privilege('authenticated', n.oid, 'USAGE') and has_function_privilege('authenticated', p.oid, 'EXECUTE')))
  and (p.prosecdef or case when p.prokind in ('f', 'p') then
    pg_get_functiondef(p.oid) ~* '(questions|student_profiles|question-pdfs)' end)
order by n.nspname, p.oid::regprocedure::text;

select pubname, schemaname, tablename from pg_publication_tables
where (schemaname, tablename) in (('public','questions'), ('public','student_profiles'), ('storage','objects'))
order by pubname, schemaname, tablename;

select 'questions' as dataset, count(*) as rows,
       encode(sha256(convert_to(coalesce(jsonb_agg(to_jsonb(q) order by q.id), '[]')::text, 'UTF8')), 'hex') as sha256
from public.questions q
union all
select 'student_profiles', count(*),
       encode(sha256(convert_to(coalesce(jsonb_agg(to_jsonb(p) order by p.user_id), '[]')::text, 'UTF8')), 'hex')
from public.student_profiles p
union all
select 'question-pdfs metadata', count(*),
       encode(sha256(convert_to(coalesce(jsonb_agg(to_jsonb(o) order by o.name), '[]')::text, 'UTF8')), 'hex')
from storage.objects o where o.bucket_id = 'question-pdfs';

commit;
