-- Apply after 20261202090100_student_access.sql as the HERMES migration owner.
begin;
set local lock_timeout = '5s';

-- The signed JWT can outlive sign-out. Check the server-side session on each request.
create function hermes_private.has_active_session()
returns boolean language sql stable security definer set search_path = ''
as $$
  select exists (
    select from auth.sessions s
    where s.id = case
      when auth.jwt()->>'session_id' ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
      then (auth.jwt()->>'session_id')::uuid
    end
      and s.user_id = auth.uid()
  )
$$;
revoke all on function hermes_private.has_active_session() from public, anon, authenticated;
grant execute on function hermes_private.has_active_session() to anon, authenticated;

create or replace function hermes_private.is_teacher()
returns boolean language sql stable set search_path = ''
as $$
  select coalesce(
    auth.uid() = '342c4b80-baca-40df-818a-f975bd9ba7e6'::uuid
    and auth.jwt()->'amr' @> '[{"method":"password"}]'::jsonb
    and (select hermes_private.has_active_session()),
    false
  )
$$;

create or replace function hermes_private.is_google_student()
returns boolean language sql stable security definer set search_path = ''
as $$
  select auth.uid() <> '342c4b80-baca-40df-818a-f975bd9ba7e6'::uuid
    and (select hermes_private.has_active_session())
    and exists (
      select from auth.identities i where i.user_id = auth.uid() and i.provider = 'google'
    )
$$;

-- Existing can_submit() checks the student's current profile status in the database.
create function public.hermes_can_read_board()
returns boolean language sql stable security invoker set search_path = ''
as $$
  select (select hermes_private.is_teacher()) or coalesce((select hermes_private.can_submit()), false)
$$;
revoke all on function public.hermes_can_read_board() from public, anon, authenticated;
grant execute on function public.hermes_can_read_board() to authenticated;

-- Keep the reviewed projection and its privacy barrier. The predicate uses the caller's JWT.
create or replace view public.hermes_public_questions
with (security_barrier = true, security_invoker = false)
as
select id, public_title as title, public_body as body, public_answer as answer, created_at, answered_at, status,
       (author_uid is null) as legacy
from public.questions
where status = 'approved' and public_title is not null and public_body is not null
  and (select public.hermes_can_read_board());

revoke all on table public.hermes_public_questions from public, anon, authenticated;
revoke all privileges (id, title, body, answer, created_at, answered_at, status, legacy)
  on table public.hermes_public_questions from public, anon, authenticated;
grant select on table public.hermes_public_questions to authenticated;

do $verify$
begin
  if has_any_column_privilege('anon', 'public.hermes_public_questions', 'SELECT')
     or has_any_column_privilege('anon', 'public.questions', 'SELECT')
     or has_any_column_privilege('anon', 'public.student_profiles', 'SELECT')
     or has_function_privilege('anon', 'public.hermes_can_read_board()', 'EXECUTE') then
    raise exception 'An inherited anonymous grant still exposes a HERMES API object';
  end if;
  if exists (
    select from pg_class
    where oid in ('public.questions'::regclass, 'public.student_profiles'::regclass)
      and (not relrowsecurity or pg_has_role('authenticated', relowner, 'USAGE'))
  ) or exists (select from pg_roles where rolname = 'authenticated' and (rolsuper or rolbypassrls)) then
    raise exception 'HERMES API roles must be subject to row-level security';
  end if;
  if not has_table_privilege(current_user, 'auth.sessions', 'SELECT') or row_security_active('auth.sessions') then
    raise exception 'The HERMES migration owner must be able to read auth.sessions';
  end if;
  if exists (
    select from pg_policy
    where polpermissive and polcmd in ('r', '*') and (
      (polrelid = 'public.questions'::regclass and polname <> 'hermes_private_question_read')
      or (polrelid = 'public.student_profiles'::regclass and polname <> 'hermes_student_read')
    )
  ) then
    raise exception 'Review unexpected permissive read policies on HERMES data before cutover';
  end if;
  if exists (
    with recursive derived(oid) as (
      select unnest(array['public.questions'::regclass, 'public.student_profiles'::regclass,
        'public.hermes_public_questions'::regclass])::oid
      union
      select rw.ev_class from derived v
      join pg_depend d on d.refclassid = 'pg_class'::regclass and d.refobjid = v.oid
          and d.classid = 'pg_rewrite'::regclass
      join pg_rewrite rw on rw.oid = d.objid
      join pg_class c on c.oid = rw.ev_class and c.relkind in ('v', 'm')
    )
    select from derived v join pg_class c on c.oid = v.oid
    where c.relkind in ('v', 'm') and v.oid <> 'public.hermes_public_questions'::regclass
      and ((has_schema_privilege('anon', c.relnamespace, 'USAGE') and has_any_column_privilege('anon', v.oid, 'SELECT'))
        or (has_schema_privilege('authenticated', c.relnamespace, 'USAGE') and has_any_column_privilege('authenticated', v.oid, 'SELECT')))
  ) then
    raise exception 'Review an API-readable dependent view or materialized view before cutover';
  end if;
  if exists (
    select from pg_publication_tables where pubname like 'supabase_realtime%'
      and schemaname = 'public' and tablename in ('questions', 'student_profiles')
  ) then
    raise exception 'Review HERMES tables in the Realtime publication before cutover';
  end if;
end
$verify$;

notify pgrst, 'reload schema';
commit;
