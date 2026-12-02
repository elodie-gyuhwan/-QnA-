-- Read-only. Compare both SHA-256 values to the successful pre-cutover capture.
with legacy as (
  select count(*) as total,
         count(*) filter (where q.status = 'approved') as approved,
         count(*) filter (where q.author_uid is not null) as linked_authors,
         encode(sha256(convert_to(coalesce(jsonb_agg(jsonb_build_array(
           q.id, q.author_name, q.title, q.body, q.answer, extract(epoch from q.created_at),
           extract(epoch from q.answered_at), q.status, q.pdf_path
         ) order by q.id), '[]'::jsonb)::text, 'UTF8')), 'hex') as fingerprint
  from public.questions q
), published as (
  select count(*) as total,
         count(*) filter (where p.legacy) as legacy_total,
         encode(sha256(convert_to(coalesce(jsonb_agg(jsonb_build_array(
           p.id::text, p.title, p.body, p.answer
         ) order by p.id::text), '[]'::jsonb)::text, 'UTF8')), 'hex') as fingerprint
  from public.hermes_public_questions p
), expected_pdf_policies (name, command, permissive, roles, has_using, has_check) as (
  values
    ('hermes_pdf_insert_boundary', 'INSERT', 'RESTRICTIVE', array['anon', 'authenticated'], false, true),
    ('hermes_pdf_student_insert', 'INSERT', 'PERMISSIVE', array['authenticated'], false, true),
    ('hermes_pdf_select_boundary', 'SELECT', 'RESTRICTIVE', array['anon', 'authenticated'], true, false),
    ('hermes_pdf_teacher_read', 'SELECT', 'PERMISSIVE', array['authenticated'], true, false),
    ('hermes_pdf_update_boundary', 'UPDATE', 'RESTRICTIVE', array['anon', 'authenticated'], true, true),
    ('hermes_pdf_delete_boundary', 'DELETE', 'RESTRICTIVE', array['anon', 'authenticated'], true, false)
)
select legacy.total as question_rows, legacy.approved as approved_rows, published.total as public_rows,
       legacy.linked_authors, published.legacy_total as public_legacy_rows,
       legacy.fingerprint as question_sha256, published.fingerprint as public_copy_sha256,
       has_table_privilege('anon', 'public.hermes_public_questions', 'SELECT') as anon_can_read_view,
       not has_any_column_privilege('anon', 'public.questions', 'SELECT') as anon_cannot_read_originals,
       not has_any_column_privilege('anon', 'public.student_profiles', 'SELECT') as anon_cannot_read_profiles,
       to_regclass('public.hermes_legacy_review') is null as review_table_removed,
       exists (
         select 1 from storage.buckets where id = 'question-pdfs' and public is false
           and file_size_limit between 1 and 5242880 and allowed_mime_types = array['application/pdf']::text[]
       ) as pdf_bucket_ok,
       (select relrowsecurity from pg_class where oid = 'storage.objects'::regclass)
         and not exists (
           select 1 from expected_pdf_policies e
           left join pg_policies p on p.schemaname = 'storage' and p.tablename = 'objects' and p.policyname = e.name
           where p.cmd is distinct from e.command or p.permissive is distinct from e.permissive
             or not (p.roles::text[] @> e.roles and cardinality(p.roles) = cardinality(e.roles))
             or (p.qual is not null) is distinct from e.has_using
             or (p.with_check is not null) is distinct from e.has_check
         ) and not exists (
           select 1 from pg_policies p where p.schemaname = 'storage' and p.tablename = 'objects'
             and starts_with(p.policyname::text, 'hermes_pdf_rollback_')
         ) as pdf_storage_policies_ok
from legacy cross join published;
