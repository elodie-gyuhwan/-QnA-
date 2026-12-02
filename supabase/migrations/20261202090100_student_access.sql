-- Apply after the teacher has reviewed every published legacy question. Run as postgres.
begin;

lock table public.questions in access exclusive mode;
lock table public.hermes_legacy_review in share mode;

do $checks$
begin
  if not exists (select from auth.users where id = '342c4b80-baca-40df-818a-f975bd9ba7e6'::uuid) then
    raise exception 'The existing HERMES teacher Auth user was not found';
  end if;
  if not exists (
    select from pg_roles role
    join pg_class relation on relation.oid = 'public.questions'::regclass
    where role.rolname = current_user and (
      role.rolsuper or role.rolbypassrls or (relation.relowner = role.oid and not relation.relforcerowsecurity)
    )
  ) then
    raise exception 'The migration owner cannot serve the reviewed public view under RLS';
  end if;
  if not exists (
       select from storage.buckets where id = 'question-pdfs' and public is false
         and file_size_limit between 1 and 5242880 and allowed_mime_types = array['application/pdf']::text[]
     ) then
    raise exception 'Set question-pdfs to a private, PDF-only bucket with a limit of at most 5 MiB in Storage before cutover';
  end if;
  if not (select relrowsecurity from pg_class where oid = 'storage.objects'::regclass)
     or not exists (
       select from pg_attribute
       where attrelid = 'storage.objects'::regclass and attname = 'owner_id' and not attisdropped
     ) then
    raise exception 'Verify the existing HERMES bucket, Storage RLS and owner_id support';
  end if;
  if exists (
    select from public.questions q
    left join public.hermes_legacy_review r on r.question_key = q.id::text
    where q.status = 'approved'
      and r.source_digest is distinct from sha256(convert_to(jsonb_build_array(q.title, q.body, q.answer)::text, 'UTF8'))
  ) then
    raise exception 'Published legacy rows are missing a current privacy review. Refresh the review before cutover.';
  end if;
end
$checks$;

create schema hermes_private;
revoke all on schema hermes_private from public;
grant usage on schema hermes_private to anon, authenticated;

create table public.student_profiles (
  user_id uuid primary key default auth.uid() references auth.users(id) on delete restrict,
  school text not null check (char_length(btrim(school)) between 1 and 100),
  school_year smallint not null check (school_year between 2000 and 2100),
  grade smallint not null check (grade between 1 and 12),
  class_no smallint not null check (class_no between 1 and 99),
  student_no smallint not null check (student_no between 1 and 99),
  student_name text not null check (char_length(btrim(student_name)) between 1 and 50),
  status text not null default 'pending' check (status in ('pending', 'approved', 'restricted')),
  created_at timestamptz not null default now(),
  reviewed_at timestamptz,
  reviewed_by uuid
);

create function hermes_private.is_teacher()
returns boolean language sql stable set search_path = ''
as $$
  select coalesce(
    auth.uid() = '342c4b80-baca-40df-818a-f975bd9ba7e6'::uuid
    and auth.jwt()->'amr' @> '[{"method":"password"}]'::jsonb,
    false
  )
$$;

create function hermes_private.is_google_student()
returns boolean language sql stable security definer set search_path = ''
as $$
  select auth.uid() <> '342c4b80-baca-40df-818a-f975bd9ba7e6'::uuid
    and exists (
      select from auth.identities i where i.user_id = auth.uid() and i.provider = 'google'
    )
$$;

create function hermes_private.can_submit()
returns boolean language sql stable security definer set search_path = ''
as $$
  select hermes_private.is_google_student()
    and exists (
      select from public.student_profiles p where p.user_id = auth.uid() and p.status = 'approved'
    )
$$;

create function hermes_private.student_pdf_path(object_name text)
returns boolean language sql stable set search_path = ''
as $$
  select coalesce(object_name ~ (
    '^incoming/' || auth.uid()::text || '/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}[.]pdf$'
  ), false)
$$;

create function hermes_private.owns_pdf(object_name text)
returns boolean language sql stable security definer set search_path = ''
as $$
  select hermes_private.student_pdf_path(object_name)
    and exists (
      select from storage.objects o
      where o.bucket_id = 'question-pdfs' and o.name = object_name and o.owner_id::text = auth.uid()::text
    )
$$;

create function hermes_private.record_student_review()
returns trigger language plpgsql set search_path = ''
as $$
begin
  if row(new.school, new.school_year, new.grade, new.class_no, new.student_no, new.student_name)
     is distinct from row(old.school, old.school_year, old.grade, old.class_no, old.student_no, old.student_name) then
    new.status := case when old.status = 'restricted' then 'restricted' else 'pending' end;
    new.reviewed_at := now();
    new.reviewed_by := auth.uid();
  elsif new.status is distinct from old.status then
    new.reviewed_at := now();
    new.reviewed_by := auth.uid();
  end if;
  return new;
end
$$;

revoke execute on all functions in schema hermes_private from public, anon, authenticated;
grant execute on function hermes_private.is_teacher(), hermes_private.can_submit(),
  hermes_private.student_pdf_path(text) to anon, authenticated;
grant execute on function hermes_private.is_google_student(), hermes_private.owns_pdf(text) to authenticated;

create trigger hermes_student_review before update on public.student_profiles
for each row execute function hermes_private.record_student_review();

alter table public.student_profiles enable row level security;
revoke all on table public.student_profiles from public, anon, authenticated;
grant select on table public.student_profiles to authenticated;
grant insert (school, school_year, grade, class_no, student_no, student_name)
  on table public.student_profiles to authenticated;
grant update (status, school, school_year, grade, class_no, student_no, student_name) on table public.student_profiles to authenticated;

create policy hermes_student_read on public.student_profiles for select to authenticated
  using (hermes_private.is_teacher() or (user_id = (select auth.uid()) and hermes_private.is_google_student()));
create policy hermes_student_register on public.student_profiles for insert to authenticated
  with check (user_id = (select auth.uid()) and status = 'pending' and hermes_private.is_google_student());
create policy hermes_teacher_review_student on public.student_profiles for update to authenticated
  using ((select hermes_private.is_teacher())) with check ((select hermes_private.is_teacher()));

alter table public.questions
  add column author_uid uuid references public.student_profiles(user_id) on delete restrict,
  add column public_title text,
  add column public_body text,
  add column public_answer text;

update public.questions q
set public_title = r.public_title, public_body = r.public_body, public_answer = r.public_answer
from public.hermes_legacy_review r
where q.status = 'approved' and q.id::text = r.question_key;

-- Set defaults after adding the nullable column so earlier rows keep their NULL authors.
alter table public.questions
  alter column author_uid set default auth.uid(),
  alter column author_name set default '학생',
  alter column status set default 'pending',
  add constraint hermes_approved_public_copy check (
    status <> 'approved' or (
      public_title is not null and public_body is not null
      and char_length(btrim(public_title)) between 1 and 150
      and char_length(btrim(public_body)) between 1 and 5000
      and (public_answer is null or char_length(public_answer) <= 5000)
    )
  );

create index hermes_question_author_history on public.questions (author_uid, created_at desc)
  where author_uid is not null;

alter table public.questions enable row level security;
revoke all on table public.questions from public, anon, authenticated;
do $replace_questions$
declare
  previous_policy name;
  columns text;
  sequence_name text := pg_get_serial_sequence('public.questions', 'id');
begin
  select string_agg(quote_ident(attname), ', ') into columns
  from pg_attribute where attrelid = 'public.questions'::regclass and attnum > 0 and not attisdropped;
  execute format('revoke all privileges (%s) on table public.questions from public, anon, authenticated', columns);
  for previous_policy in select polname from pg_policy where polrelid = 'public.questions'::regclass loop
    execute format('drop policy %I on public.questions', previous_policy);
  end loop;
  if sequence_name is not null then
    execute format('grant usage on sequence %s to authenticated', sequence_name);
  end if;
end
$replace_questions$;

grant select on table public.questions to authenticated;
grant insert (title, body, pdf_path) on table public.questions to authenticated;
grant update (status, answer, answered_at, public_title, public_body, public_answer)
  on table public.questions to authenticated;

create policy hermes_private_question_read on public.questions for select to authenticated
  using ((select hermes_private.is_teacher()) or (
    author_uid = (select auth.uid()) and (select hermes_private.is_google_student())
  ));
create policy hermes_approved_student_question_insert on public.questions for insert to authenticated
  with check (
    author_uid = (select auth.uid()) and (select hermes_private.can_submit())
    and author_name = '학생' and status = 'pending' and answer is null
    and public_title is null and public_body is null and public_answer is null
    and char_length(btrim(title)) between 1 and 150 and char_length(btrim(body)) between 1 and 5000
    and (pdf_path is null or hermes_private.owns_pdf(pdf_path))
  );
create policy hermes_teacher_question_update on public.questions for update to authenticated
  using ((select hermes_private.is_teacher())) with check (
    (select hermes_private.is_teacher())
    and status in ('pending', 'approved', 'rejected')
    and (answer is null or char_length(answer) <= 5000)
  );

-- The owner can read private rows. The view only exports reviewed copies of approved rows.
create view public.hermes_public_questions
with (security_barrier = true, security_invoker = false)
as
select id, public_title as title, public_body as body, public_answer as answer, created_at, answered_at, status,
       (author_uid is null) as legacy
from public.questions where status = 'approved' and public_title is not null and public_body is not null;
revoke all on table public.hermes_public_questions from public, anon, authenticated;
grant select on table public.hermes_public_questions to anon, authenticated;

-- Restrictive policies fence this bucket even if an old permissive policy is still active.
create policy hermes_pdf_insert_boundary on storage.objects
as restrictive for insert to anon, authenticated with check (
  bucket_id <> 'question-pdfs' or (
    (select hermes_private.can_submit()) and hermes_private.student_pdf_path(name)
    and owner_id::text = (select auth.uid())::text
  )
);
create policy hermes_pdf_student_insert on storage.objects for insert to authenticated
with check (bucket_id = 'question-pdfs' and (select hermes_private.can_submit()) and hermes_private.student_pdf_path(name));
create policy hermes_pdf_select_boundary on storage.objects
as restrictive for select to anon, authenticated using (
  bucket_id <> 'question-pdfs' or (select hermes_private.is_teacher())
);
create policy hermes_pdf_teacher_read on storage.objects for select to authenticated
using (bucket_id = 'question-pdfs' and (select hermes_private.is_teacher()));
create policy hermes_pdf_update_boundary on storage.objects
as restrictive for update to anon, authenticated
using (bucket_id <> 'question-pdfs') with check (bucket_id <> 'question-pdfs');
create policy hermes_pdf_delete_boundary on storage.objects
as restrictive for delete to anon, authenticated using (bucket_id <> 'question-pdfs');

-- Reopening uploads after a prior rollback is part of this same transaction.
drop policy if exists hermes_pdf_rollback_insert_block on storage.objects;
drop policy if exists hermes_pdf_rollback_select_boundary on storage.objects;
drop policy if exists hermes_pdf_rollback_update_block on storage.objects;
drop policy if exists hermes_pdf_rollback_delete_block on storage.objects;

drop table public.hermes_legacy_review;
notify pgrst, 'reload schema';
commit;
