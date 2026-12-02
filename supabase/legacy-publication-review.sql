-- Optional read-only inventory before running either migration.
select column_name, data_type, is_nullable, column_default
from information_schema.columns where table_schema = 'public' and table_name = 'questions'
order by ordinal_position;

select schemaname, tablename, policyname, roles, cmd, qual, with_check
from pg_policies where (schemaname = 'public' and tablename = 'questions')
  or (schemaname = 'storage' and tablename = 'objects');

select id, public, file_size_limit, allowed_mime_types from storage.buckets where id = 'question-pdfs';
select status, count(*) from public.questions group by status order by status;

-- After the first migration, in the restricted SQL editor, review all approved legacy rows.
-- These results include original private text. Keep them out of Git and shared exports.
select id::text as question_key, title, body, answer
from public.questions where status = 'approved' order by created_at, id;

-- After reviewing one row, enter the real key and reviewed public copy. This example is inactive.
-- insert into public.hermes_legacy_review (question_key, source_digest, public_title, public_body, public_answer)
-- select id::text, sha256(convert_to(jsonb_build_array(title, body, answer)::text, 'UTF8')), '<reviewed title>', '<reviewed body>', null
-- from public.questions where status = 'approved' and id::text = '<reviewed key>'
-- on conflict (question_key) do update set
--   source_digest = excluded.source_digest, public_title = excluded.public_title,
--   public_body = excluded.public_body, public_answer = excluded.public_answer;

-- The second migration stops if this returns any rows.
select q.id::text as question_key
from public.questions q
left join public.hermes_legacy_review r on r.question_key = q.id::text
where q.status = 'approved' and r.source_digest is distinct from sha256(convert_to(jsonb_build_array(q.title, q.body, q.answer)::text, 'UTF8'));
