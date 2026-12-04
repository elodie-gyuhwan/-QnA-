-- Restores the previous public board and previous session behavior. Requires release approval.
-- Roll back Pages in the same work window. Does not change any application rows or files.
begin;
set local lock_timeout = '5s';

create or replace view public.hermes_public_questions
with (security_barrier = true, security_invoker = false)
as
select id, public_title as title, public_body as body, public_answer as answer, created_at, answered_at, status,
       (author_uid is null) as legacy
from public.questions where status = 'approved' and public_title is not null and public_body is not null;
grant select on table public.hermes_public_questions to anon, authenticated;

drop function public.hermes_can_read_board();

create or replace function hermes_private.is_teacher()
returns boolean language sql stable set search_path = ''
as $$
  select coalesce(
    auth.uid() = '342c4b80-baca-40df-818a-f975bd9ba7e6'::uuid
    and auth.jwt()->'amr' @> '[{"method":"password"}]'::jsonb,
    false
  )
$$;

create or replace function hermes_private.is_google_student()
returns boolean language sql stable security definer set search_path = ''
as $$
  select auth.uid() <> '342c4b80-baca-40df-818a-f975bd9ba7e6'::uuid
    and exists (
      select from auth.identities i where i.user_id = auth.uid() and i.provider = 'google'
    )
$$;

drop function hermes_private.has_active_session();
notify pgrst, 'reload schema';
commit;
