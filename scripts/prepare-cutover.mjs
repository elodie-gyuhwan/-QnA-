import { readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const sqlRoot = new URL('../supabase/', import.meta.url);

// The capture only exports ASCII identifiers, booleans, integers, hex and unwrapped base64.
function captureFields(line) {
  const fields = line.split(',').map(field => field.replace(/^"([^"\r\n]*)"$/, '$1'));
  if (fields.some(field => !/^[A-Za-z0-9_+/=]+$/.test(field))) throw new Error('Invalid field in the capture CSV.');
  return fields;
}

async function prepare(path) {
  if (!path) throw new Error('Pass the path to the capture CSV.');
  const capturePath = await realpath(path);
  const repository = await realpath(fileURLToPath(new URL('../', import.meta.url)));
  const fromRepository = relative(repository, capturePath);
  if (fromRepository !== '..' && !fromRepository.startsWith('..' + sep) && !isAbsolute(fromRepository)) {
    throw new Error('Keep the backup CSV outside the Git repository.');
  }

  const [header, row, ...extra] = (await readFile(capturePath, 'utf8')).trim().split(/\r?\n/);
  if (!row || extra.length) throw new Error('The capture CSV must contain one ready row.');
  const fields = captureFields(header);
  const values = captureFields(row);
  const capture = Object.fromEntries(fields.map((field, i) => [field, values[i]]));
  if (fields.length !== values.length || !/^(true|t)$/i.test(capture.ready)) {
    throw new Error('The capture CSV must contain one ready row.');
  }
  for (const field of ['question_sha256', 'public_copy_sha256', 'metadata_sha256']) {
    if (!/^[0-9a-f]{64}$/.test(capture[field])) throw new Error(`Invalid capture field: ${field}`);
  }
  const snapshotBase64 = capture.private_snapshot_base64;
  let snapshot;
  try {
    const contents = Buffer.from(snapshotBase64, 'base64');
    if (contents.toString('base64') !== snapshotBase64) throw new Error();
    snapshot = JSON.parse(contents.toString('utf8'));
  } catch {
    throw new Error('The private snapshot payload is missing or incomplete.');
  }
  if (snapshot?.version !== 1 || snapshot.questions?.length !== 4 || snapshot.reviews?.length !== 2) {
    throw new Error('The private snapshot does not match the expected 4 questions and 2 public copies.');
  }

  const [captureSql, verifySql, storageCapabilitySql, migration, rollback] = await Promise.all([
    'operations/capture-cutover.sql', 'operations/verify-cutover.sql', 'operations/check-storage-policy-capability.sql',
    'migrations/20261202090100_student_access.sql', 'operations/rollback-student-access.sql'
  ].map(file => readFile(new URL(file, sqlRoot), 'utf8')));
  const reviewLock = 'lock table public.hermes_legacy_review in share mode;';
  const lockTimeout = "set local lock_timeout = '5s';";
  const queryBody = sql => sql.trim().replace(/;$/, '');
  if (!migration.includes(reviewLock) || !migration.trimEnd().endsWith('commit;') || !rollback.includes(lockTimeout)) {
    throw new Error('The SQL templates changed. Review the transaction boundaries before preparing them again.');
  }

  const storageGuard = `do $release_storage$
begin
  if not exists (
    select 1 from (
${queryBody(storageCapabilitySql)}
    ) capability
    where capability.sql_role = 'postgres' and capability.storage_policy_ddl_ok
      and capability.storage_rls_enabled and capability.storage_table_access_ok
  ) then
    raise exception 'Storage policy management, RLS, or table permissions are not ready';
  end if;
end
$release_storage$;`;

  const before = `${reviewLock}
lock table storage.buckets, storage.objects in share row exclusive mode;
do $release_before$
begin
  if not exists (
    select 1 from (
${queryBody(captureSql)}
    ) captured
    where captured.ready and captured.question_sha256 = '${capture.question_sha256}'
      and captured.public_copy_sha256 = '${capture.public_copy_sha256}'
      and captured.metadata_sha256 = '${capture.metadata_sha256}'
  ) then
    raise exception 'The database changed after the backup; capture and verify it again before cutover';
  end if;
end
$release_before$;`;

  const after = `do $release_after$
begin
  if not exists (
    select 1 from (
${queryBody(verifySql)}
    ) verified
    where verified.question_rows = 4 and verified.approved_rows = 2
      and verified.public_rows = 2 and verified.linked_authors = 0 and verified.public_legacy_rows = 2
      and verified.question_sha256 = '${capture.question_sha256}'
      and verified.public_copy_sha256 = '${capture.public_copy_sha256}'
      and verified.anon_can_read_view and verified.anon_cannot_read_originals
      and verified.anon_cannot_read_profiles and verified.review_table_removed
      and verified.pdf_bucket_ok and verified.pdf_storage_policies_ok
  ) then
    raise exception 'The cutover did not preserve the expected rows or permissions';
  end if;
end
$release_after$;
commit;`;

  const cutoverSql = migration.replace('begin;', () => `begin;\n${lockTimeout}\n${storageGuard}`)
    .replace(reviewLock, () => before).replace(/commit;\s*$/, () => after + '\n');
  const rollbackSql = rollback.replace(lockTimeout, () => `${lockTimeout}\n${storageGuard}`)
    .replace('REPLACE_WITH_PRIVATE_SNAPSHOT_BASE64', snapshotBase64);
  const directory = dirname(capturePath);
  const createNew = { encoding: 'utf8', flag: 'wx', mode: 0o600 };
  await writeFile(join(directory, 'cutover-private.sql'), cutoverSql, createNew);
  await writeFile(join(directory, 'rollback-private.sql'), rollbackSql, createNew);
  console.log('Private cutover and rollback SQL files were saved next to the backup CSV.');
}

prepare(process.argv[2]).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
