-- Run as postgres before cutover. Save the private result outside the repository.
with question_table as (
  select c.*, to_regclass(pg_get_serial_sequence('public.questions', 'id')) as id_sequence
  from pg_class c where c.oid = 'public.questions'::regclass
), legacy as (
  select count(*) as total,
         count(*) filter (where q.status = 'approved') as approved,
         count(*) filter (where q.pdf_path is not null and q.pdf_path <> '') as attachments,
         coalesce(jsonb_agg(to_jsonb(q) order by q.id), '[]'::jsonb) as rows,
         encode(sha256(convert_to(coalesce(jsonb_agg(jsonb_build_array(
           q.id, q.author_name, q.title, q.body, q.answer, extract(epoch from q.created_at),
           extract(epoch from q.answered_at), q.status, q.pdf_path
         ) order by q.id), '[]'::jsonb)::text, 'UTF8')), 'hex') as fingerprint
  from public.questions q
), reviews as (
  select count(*) as total,
         coalesce(jsonb_agg(to_jsonb(r) order by r.question_key), '[]'::jsonb) as rows,
         encode(sha256(convert_to(coalesce(jsonb_agg(jsonb_build_array(
           r.question_key, r.public_title, r.public_body, r.public_answer
         ) order by r.question_key), '[]'::jsonb)::text, 'UTF8')), 'hex') as fingerprint
  from public.hermes_legacy_review r
), pending_reviews as (
  select count(*) as total
  from public.questions q
  left join public.hermes_legacy_review r on r.question_key = q.id::text
  where q.status = 'approved'
    and r.source_digest is distinct from sha256(
      convert_to(jsonb_build_array(q.title, q.body, q.answer)::text, 'UTF8')
    )
), question_policies as (
  select coalesce(jsonb_agg(format(
    'create policy %I on public.questions as %s for %s to %s%s%s',
    p.polname,
    case when p.polpermissive then 'permissive' else 'restrictive' end,
    case p.polcmd when 'r' then 'select' when 'a' then 'insert' when 'w' then 'update'
                  when 'd' then 'delete' else 'all' end,
    (select string_agg(case when role_id = 0 then 'public' else quote_ident(pg_get_userbyid(role_id)) end,
                       ', ' order by role_id) from unnest(p.polroles) as roles(role_id)),
    coalesce(' using (' || pg_get_expr(p.polqual, p.polrelid) || ')', ''),
    coalesce(' with check (' || pg_get_expr(p.polwithcheck, p.polrelid) || ')', '')
  ) order by p.polname), '[]'::jsonb) as statements
  from pg_policy p where p.polrelid = 'public.questions'::regclass
), grant_targets as (
  select 'table public.questions' as object_sql, null::name as column_name, q.relowner as owner, q.relacl as acl
  from question_table q
  union all
  select 'table public.questions', a.attname, q.relowner, a.attacl
  from question_table q
  join pg_attribute a on a.attrelid = q.oid and a.attnum > 0 and not a.attisdropped
  union all
  select format('sequence %I.%I', n.nspname, s.relname), null::name, s.relowner, s.relacl
  from question_table q
  join pg_class s on s.oid = q.id_sequence
  join pg_namespace n on n.oid = s.relnamespace
), client_grants as (
  select coalesce(jsonb_agg(format(
    'grant %s%s on %s to %s%s',
    g.privilege_type, case when t.column_name is not null then format(' (%I)', t.column_name) else '' end,
    t.object_sql, case when g.grantee = 0 then 'public' else quote_ident(pg_get_userbyid(g.grantee)) end,
    case when g.is_grantable then ' with grant option' else '' end
  ) order by t.object_sql, t.column_name, g.grantee, g.privilege_type), '[]'::jsonb) as statements,
  coalesce(bool_and(g.grantor = t.owner), true) as owner_grants_only
  from grant_targets t cross join lateral aclexplode(t.acl) g
  where (t.object_sql = 'table public.questions'
           and (g.grantee = 0 or pg_get_userbyid(g.grantee) in ('anon', 'authenticated')))
     or (t.object_sql like 'sequence %' and pg_get_userbyid(g.grantee) = 'authenticated'
           and g.privilege_type = 'USAGE')
), question_defaults as (
  select jsonb_object_agg(a.attname, pg_get_expr(d.adbin, d.adrelid)) as expressions
  from question_table q
  join pg_attribute a on a.attrelid = q.oid and not a.attisdropped
  left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
  where a.attname in ('author_name', 'status')
), bucket as (
  select (select jsonb_build_object('id', b.id, 'public', b.public, 'file_size_limit', b.file_size_limit,
                                  'allowed_mime_types', b.allowed_mime_types)
          from storage.buckets b where b.id = 'question-pdfs') as settings,
         (select count(*) from storage.objects o where o.bucket_id = 'question-pdfs') as object_count
), recovery as (
  select legacy.total as question_rows, legacy.approved as approved_rows, reviews.total as review_rows,
         pending_reviews.total as stale_or_missing_reviews, bucket.object_count as storage_objects,
         legacy.fingerprint as question_sha256, reviews.fingerprint as public_copy_sha256,
         client_grants.owner_grants_only as grants_supported,
         current_user = 'postgres' and legacy.total = 4 and legacy.approved = 2
           and reviews.total = 2 and pending_reviews.total = 0 and legacy.attachments = 0
           and bucket.object_count = 0 and bucket.settings->>'public' = 'false'
           and client_grants.owner_grants_only as ready,
         jsonb_build_object(
           'version', 1, 'captured_at', statement_timestamp(), 'database', current_database(),
           'question_owner', pg_get_userbyid(q.relowner), 'questions_rls', q.relrowsecurity,
           'questions_force_rls', q.relforcerowsecurity, 'question_defaults', question_defaults.expressions,
           'questions', legacy.rows, 'reviews', reviews.rows, 'question_policies', question_policies.statements,
           'client_grants', client_grants.statements, 'bucket', bucket.settings,
           'storage_policies', (select coalesce(jsonb_agg(to_jsonb(p) order by p.tablename, p.policyname), '[]'::jsonb)
             from pg_policies p where p.schemaname = 'storage' and p.tablename in ('objects', 'buckets'))
         ) as snapshot
  from question_table q
  cross join legacy cross join reviews cross join pending_reviews cross join bucket
  cross join client_grants cross join question_defaults cross join question_policies
)
select question_rows, approved_rows, review_rows, stale_or_missing_reviews, storage_objects,
       question_sha256, public_copy_sha256,
       encode(sha256(convert_to((snapshot - array['captured_at', 'questions', 'reviews'])::text, 'UTF8')), 'hex')
         as metadata_sha256,
       grants_supported, coalesce(ready, false) as ready,
       case when ready then replace(encode(convert_to(snapshot::text, 'UTF8'), 'base64'), chr(10), '') end
         as private_snapshot_base64
from recovery;
