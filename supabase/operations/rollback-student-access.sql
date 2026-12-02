-- Emergency rollback after 4-D only. Replace the token locally with private_snapshot_base64.
begin;
set local lock_timeout = '5s';
lock table public.questions, public.student_profiles in access exclusive mode;
lock table storage.buckets, storage.objects in share row exclusive mode;

do $rollback$
declare
  snapshot jsonb := convert_from(decode('REPLACE_WITH_PRIVATE_SNAPSHOT_BASE64', 'base64'), 'UTF8')::jsonb;
  original_columns jsonb;
  current_columns jsonb;
  sequence_name text := pg_get_serial_sequence('public.questions', 'id');
  column_list text;
  default_column text;
  default_expression text;
  statement text;
  rollback_policy_names text[] := array[
    'hermes_pdf_rollback_insert_block', 'hermes_pdf_rollback_select_boundary',
    'hermes_pdf_rollback_update_block', 'hermes_pdf_rollback_delete_block'
  ];
begin
  if snapshot->>'version' is distinct from '1'
     or snapshot->>'database' is distinct from current_database()
     or snapshot->>'question_owner' is distinct from (
       select pg_get_userbyid(relowner) from pg_class where oid = 'public.questions'::regclass
     )
     or jsonb_array_length(snapshot->'questions') is distinct from 4
     or jsonb_array_length(snapshot->'reviews') is distinct from 2
     or snapshot#>>'{bucket,id}' is distinct from 'question-pdfs'
     or to_regclass('public.hermes_legacy_review') is not null then
    raise exception 'The snapshot does not match this cutover';
  end if;

  if (select jsonb_build_object('id', b.id, 'public', b.public, 'file_size_limit', b.file_size_limit,
                               'allowed_mime_types', b.allowed_mime_types)
      from storage.buckets b where b.id = 'question-pdfs') is distinct from snapshot->'bucket' then
    raise exception 'The PDF bucket settings changed since the backup; review the bucket before rollback';
  end if;

  -- Retype the archived rows so session timezone and JSON representation cannot cause false drift.
  select jsonb_agg(to_jsonb(q) - array['author_uid', 'public_title', 'public_body', 'public_answer'] order by q.id)
  into original_columns
  from jsonb_populate_recordset(null::public.questions, snapshot->'questions') q;

  select jsonb_agg(to_jsonb(q) - array['author_uid', 'public_title', 'public_body', 'public_answer'] order by q.id)
  into current_columns from public.questions q;

  if current_columns is distinct from original_columns
     or exists (select 1 from public.student_profiles)
     or exists (select 1 from storage.objects where bucket_id = 'question-pdfs')
     or exists (select 1 from public.questions where author_uid is not null)
     or exists (
       select 1 from public.questions q
       left join jsonb_to_recordset(snapshot->'reviews') as r(
         question_key text, public_title text, public_body text, public_answer text
       ) on r.question_key = q.id::text
       where row(q.public_title, q.public_body, q.public_answer)
         is distinct from row(r.public_title, r.public_body, r.public_answer)
     ) then
    raise exception 'Questions, reviews, students, or PDF objects changed after cutover; preserve new data before rollback';
  end if;

  if (select array_agg(polname::text order by polname::text) from pg_policy
      where polrelid = 'public.questions'::regclass) is distinct from array[
        'hermes_approved_student_question_insert', 'hermes_private_question_read', 'hermes_teacher_question_update'
      ] then
    raise exception 'Question policies changed after cutover; review the policies before rollback';
  end if;

  drop view public.hermes_public_questions;
  drop policy hermes_approved_student_question_insert on public.questions;
  drop policy hermes_private_question_read on public.questions;
  drop policy hermes_teacher_question_update on public.questions;
  alter table public.questions
    drop constraint hermes_approved_public_copy,
    drop column author_uid, drop column public_title, drop column public_body, drop column public_answer;

  for default_column, default_expression in
    select key, value from jsonb_each_text(snapshot->'question_defaults')
  loop
    execute format('alter table public.questions alter column %I %s', default_column,
      case when default_expression is null then 'drop default' else 'set default ' || default_expression end);
  end loop;

  revoke all on table public.questions from public, anon, authenticated;
  select string_agg(quote_ident(attname), ', ' order by attnum) into column_list
  from pg_attribute where attrelid = 'public.questions'::regclass and attnum > 0 and not attisdropped;
  execute format('revoke all privileges (%s) on table public.questions from public, anon, authenticated', column_list);
  if sequence_name is not null then
    execute format('revoke usage on sequence %s from authenticated', sequence_name);
  end if;
  for statement in select value from jsonb_array_elements_text(snapshot->'client_grants')
  loop execute statement;
  end loop;
  for statement in select value from jsonb_array_elements_text(snapshot->'question_policies')
  loop execute statement;
  end loop;

  if not (snapshot->>'questions_rls')::boolean then
    alter table public.questions disable row level security;
  end if;

  drop policy hermes_pdf_insert_boundary on storage.objects;
  drop policy hermes_pdf_student_insert on storage.objects;
  drop policy hermes_pdf_select_boundary on storage.objects;
  drop policy hermes_pdf_teacher_read on storage.objects;
  drop policy hermes_pdf_update_boundary on storage.objects;
  drop policy hermes_pdf_delete_boundary on storage.objects;

  if (select coalesce(jsonb_agg(to_jsonb(p) order by p.tablename, p.policyname), '[]'::jsonb)
      from pg_policies p
      where p.schemaname = 'storage' and p.tablename in ('objects', 'buckets')) is distinct from (
        select coalesce(jsonb_agg(value order by value->>'tablename', value->>'policyname'), '[]'::jsonb)
        from jsonb_array_elements(snapshot->'storage_policies')
        where value->>'tablename' <> 'objects' or not ((value->>'policyname') = any(rollback_policy_names))
      ) then
    raise exception 'Existing Storage policies changed since the backup; review Storage before rollback';
  end if;

  -- The old site can resume text questions while PDF writes remain closed.
  create policy hermes_pdf_rollback_insert_block on storage.objects
  as restrictive for insert to anon, authenticated with check (bucket_id <> 'question-pdfs');

  create policy hermes_pdf_rollback_select_boundary on storage.objects
  as restrictive for select to anon, authenticated using (
    bucket_id <> 'question-pdfs' or (
      (select auth.uid()) = '342c4b80-baca-40df-818a-f975bd9ba7e6'::uuid
      and (select auth.jwt())->'amr' @> '[{"method":"password"}]'::jsonb
    )
  );

  create policy hermes_pdf_rollback_update_block on storage.objects
  as restrictive for update to anon, authenticated
  using (bucket_id <> 'question-pdfs') with check (bucket_id <> 'question-pdfs');

  create policy hermes_pdf_rollback_delete_block on storage.objects
  as restrictive for delete to anon, authenticated using (bucket_id <> 'question-pdfs');

  drop table public.student_profiles;
  drop function hermes_private.can_submit(), hermes_private.is_google_student(), hermes_private.is_teacher(),
    hermes_private.owns_pdf(text), hermes_private.student_pdf_path(text), hermes_private.record_student_review();
  drop schema hermes_private;

  create table public.hermes_legacy_review (
    question_key text primary key,
    source_digest bytea not null,
    public_title text not null check (char_length(btrim(public_title)) between 1 and 150),
    public_body text not null check (char_length(btrim(public_body)) between 1 and 5000),
    public_answer text check (public_answer is null or char_length(public_answer) <= 5000)
  );
  alter table public.hermes_legacy_review enable row level security;
  revoke all on table public.hermes_legacy_review from public, anon, authenticated, service_role;
  insert into public.hermes_legacy_review
  select * from jsonb_populate_recordset(null::public.hermes_legacy_review, snapshot->'reviews');
end
$rollback$;

notify pgrst, 'reload schema';
commit;
