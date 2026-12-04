import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { ADMIN_USER_UID } from '../js/supabase-config.mjs';

const pglite = process.env.HERMES_PGLITE;
const teacher = ADMIN_USER_UID;
const alice = '10000000-0000-0000-0000-000000000001';
const bob = '10000000-0000-0000-0000-000000000002';
const nonGoogle = '10000000-0000-0000-0000-000000000003';
const pdf = 'incoming/' + alice + '/20000000-0000-0000-0000-000000000001.pdf';
const otherPdf = 'incoming/' + bob + '/20000000-0000-0000-0000-000000000002.pdf';
const sessionId = uid => '30000000-0000-0000-0000-' + uid.slice(-12);
const migration = file => readFile(new URL('../supabase/migrations/' + file, import.meta.url), 'utf8');
const operation = file => readFile(new URL('../supabase/operations/' + file, import.meta.url), 'utf8');

async function prepareLegacySchema(db) {
  await db.exec(await readFile(new URL('./fixtures/legacy-schema.sql', import.meta.url), 'utf8'));
  for (const uid of [teacher, alice, bob, nonGoogle]) {
    await db.query('insert into auth.users values ($1)', [uid]);
    await db.query('insert into auth.sessions values ($1,$2)', [sessionId(uid), uid]);
  }
  for (const uid of [alice, bob]) await db.query("insert into auth.identities values ($1,'google')", [uid]);
}

test('PostgreSQL enforces student and teacher permissions using synthetic records', {
  skip: pglite ? false : 'Set HERMES_PGLITE to the PGlite ESM entry file'
}, async () => {
  const { PGlite } = await import(pathToFileURL(pglite));
  const db = new PGlite();
  try {
    await prepareLegacySchema(db);
    await db.exec([
      "insert into storage.buckets values ('question-pdfs', false, 5242880, array['application/pdf']), ('untouched', true, null, null);",
      "insert into storage.objects values ('question-pdfs', 'incoming/old.pdf', null), ('untouched', 'existing.pdf', null);",
      "insert into questions (author_name, title, body, answer, status, pdf_path) values ('Legacy name', 'old title', 'original private text', 'original answer', 'approved', 'incoming/old.pdf'), ('Legacy pending', 'old pending', 'older private', null, 'pending', null);"
    ].join('\n'));
    const stage = await migration('20261202090000_stage_legacy_privacy_review.sql');
    const cutover = await migration('20261202090100_student_access.sql');
    await db.exec(stage);
    await assert.rejects(db.exec(cutover), /privacy review/);
    await db.exec('rollback');
    await db.exec([
      'insert into hermes_legacy_review',
      "select id::text, sha256(convert_to(jsonb_build_array(title, body, answer)::text, 'UTF8')), 'old title', 'reviewed old text', 'reviewed answer'",
      "from questions where status = 'approved';"
    ].join(' '));
    await db.exec("update questions set body = 'changed since review' where id = 1");
    await assert.rejects(db.exec(cutover), /privacy review/);
    await db.exec('rollback');
    await db.exec("update questions set body = 'original private text' where id = 1");
    await db.exec(cutover);

    async function as(role, uid, work, method = uid === teacher ? 'password' : 'oauth', session = uid && sessionId(uid)) {
      await db.exec('set role ' + role);
      await db.query("select set_config('request.jwt.claim.sub', $1, false)", [uid || '']);
      await db.query("select set_config('request.jwt.claims', $1, false)", [JSON.stringify({ amr: [{ method }], session_id: session })]);
      try {
        await work((...args) => db.query(...args));
      } finally {
        await db.exec('reset role');
      }
    }
    const profileSQL = 'insert into student_profiles (school, school_year, grade, class_no, student_no, student_name) values ($1,2026,1,2,3,$2)';
    const questionSQL = 'insert into questions (title, body) values ($1,$2)';
    const objectSQL = 'insert into storage.objects (bucket_id,name,owner_id) values ($1,$2,$3)';
    await as('anon', null, async query => {
      assert.deepEqual((await query('select title, body, answer from hermes_public_questions')).rows, [
        { title: 'old title', body: 'reviewed old text', answer: 'reviewed answer' }
      ]);
    });
    const access = await migration('20261203090000_gate_question_board.sql');
    const audit = await operation('audit-question-board.sql');
    const preservation = outputs => outputs.find(out => out.rows.some(row => row.dataset === 'questions')).rows;
    const baseline = preservation(await db.exec(audit));
    await db.exec('create view public.fixture_extra_view as select id, title from public.questions; grant select on public.fixture_extra_view to authenticated;');
    await assert.rejects(db.exec(access), /API-readable dependent view/);
    await db.exec('rollback; drop view public.fixture_extra_view;');
    // PostgreSQL grants on individual view columns outlive a table-level REVOKE.
    await db.exec('grant select (body) on public.hermes_public_questions to public, anon;');
    await db.exec(access);
    assert.deepEqual(preservation(await db.exec(audit)), baseline);
    const gated = 'select title, body, answer from hermes_public_questions';
    const gate = 'select public.hermes_can_read_board() as allowed';
    const expectedBoard = [{ title: 'old title', body: 'reviewed old text', answer: 'reviewed answer' }];
    await as('anon', null, async query => {
      await assert.rejects(query(gated), /permission denied/);
      await assert.rejects(query(gate), /permission denied/);
      await assert.rejects(query('select author_name from questions'), /permission denied/);
      await assert.rejects(query(questionSQL, ['blocked', 'anon']), /permission denied/);
      await assert.rejects(query(objectSQL, ['question-pdfs', pdf, null]), /row-level security/);
      assert.deepEqual((await query('select name from storage.objects')).rows, [{ name: 'existing.pdf' }]);
    });
    await as('authenticated', teacher, async query => {
      assert.deepEqual((await query(gated)).rows, []);
      assert.equal((await query('select * from student_profiles')).rows.length, 0);
      assert.equal((await query('select * from questions')).rows.length, 0);
      await assert.rejects(query(profileSQL, ['Sample school', 'Teacher OAuth']), /row-level security/);
    }, 'oauth');
    await as('authenticated', nonGoogle, async query => {
      assert.deepEqual((await query(gated)).rows, []);
      assert.deepEqual((await query(gate)).rows, [{ allowed: false }]);
      await assert.rejects(query(profileSQL, ['Sample school', 'Non Google']), /row-level security/);
    });
    await as('authenticated', alice, async query => {
      assert.deepEqual((await query(gated)).rows, []); // Unregistered Google account
      await query(profileSQL, ['Sample school', 'Test A']);
      assert.deepEqual((await query(gated + " where answer ilike '%reviewed%'")).rows, []);
      assert.deepEqual((await query('select user_id, status from student_profiles')).rows, [{ user_id: alice, status: 'pending' }]);
      assert.equal((await query("update student_profiles set status = 'approved' where user_id = $1", [alice])).affectedRows, 0);
      await assert.rejects(query(questionSQL, ['blocked', 'pending']), /row-level security/);
      await assert.rejects(query(objectSQL, ['question-pdfs', pdf, alice]), /row-level security/);
    });
    await as('authenticated', bob, async query => {
      await query(profileSQL, ['Sample school', 'Test B']);
      assert.deepEqual((await query('select user_id from student_profiles')).rows, [{ user_id: bob }]);
      assert.equal((await query('select id from questions')).rows.length, 0);
    });
    await as('authenticated', teacher, async query => {
      assert.deepEqual((await query(gated)).rows, expectedBoard);
      assert.equal((await query('select * from student_profiles')).rows.length, 2);
      assert.equal((await query("update student_profiles set status = 'approved' returning reviewed_by")).rows[0].reviewed_by, teacher);
      const legacy = (await query('select author_uid, body, answer, pdf_path from questions where id = 1')).rows[0];
      assert.deepEqual(legacy, { author_uid: null, body: 'original private text', answer: 'original answer', pdf_path: 'incoming/old.pdf' });
      assert.equal((await query("select name from storage.objects where bucket_id='question-pdfs'")).rows.length, 1);
    });
    let newQuestion;
    await as('authenticated', alice, async query => {
      assert.deepEqual((await query(gate)).rows, [{ allowed: true }]);
      assert.deepEqual((await query(gated + " where answer ilike '%reviewed%'")).rows, expectedBoard);
      await assert.rejects(query('select author_uid from hermes_public_questions'), /does not exist/);
      await assert.rejects(query('insert into questions (title,body,author_uid) values ($1,$2,$3)', ['blocked','wrong author',bob]), /permission denied/);
      await assert.rejects(query(objectSQL, ['question-pdfs', otherPdf, alice]), /row-level security/);
      await query(objectSQL, ['question-pdfs', pdf, alice]);
      assert.equal((await query("select * from storage.objects where bucket_id = 'question-pdfs'")).rows.length, 0);
      await assert.rejects(query('insert into questions (title,body,pdf_path) values ($1,$2,$3)', ['blocked','wrong attachment', otherPdf]), /row-level security/);
      const row = (await query('insert into questions (title,body,pdf_path) values ($1,$2,$3) returning id, author_uid, status',
        ['raw student title', 'private draft content', pdf])).rows[0];
      assert.equal(row.author_uid, alice);
      assert.equal(row.status, 'pending');
      newQuestion = row.id;
      assert.equal((await query("update questions set answer = 'blocked' where id = $1", [newQuestion])).affectedRows, 0);
    });
    await as('authenticated', bob, async query => {
      assert.equal((await query('select * from questions where id = $1', [newQuestion])).rows.length, 0);
      assert.deepEqual((await query('select user_id from student_profiles')).rows, [{ user_id: bob }]);
    });
    await as('authenticated', teacher, async query => {
      assert.equal((await query('select author_uid from questions where id = $1', [newQuestion])).rows[0].author_uid, alice);
      await assert.rejects(query("update questions set status='approved' where id=$1", [newQuestion]), /hermes_approved_public_copy/);
      await assert.rejects(query('update questions set author_uid = $2 where id = $1', [newQuestion, bob]), /permission denied/);
      await query("update questions set status='approved',answer='private answer',public_title='public title',public_body='public body',public_answer='public answer' where id=$1", [newQuestion]);
      assert.equal((await query("select count(*)::int as n from storage.objects where bucket_id='question-pdfs'")).rows[0].n, 2);
      await query("update student_profiles set status='restricted' where user_id=$1", [alice]);
    });
    await as('authenticated', alice, async query => {
      assert.deepEqual((await query(gated)).rows, []);
      assert.deepEqual((await query(gate)).rows, [{ allowed: false }]);
      assert.equal((await query('select answer from questions where id=$1', [newQuestion])).rows[0].answer, 'private answer');
      await assert.rejects(query(questionSQL, ['blocked', 'restricted']), /row-level security/);
      const path = pdf.replace('000001.pdf', '000003.pdf');
      await assert.rejects(query(objectSQL, ['question-pdfs', path, alice]), /row-level security/);
    });
    await as('authenticated', bob, async query => {
      assert.deepEqual((await query('select title,body,answer from hermes_public_questions where id=$1', [newQuestion])).rows,
        [{ title: 'public title', body: 'public body', answer: 'public answer' }]);
    });
    await as('authenticated', teacher, async query => {
      await query("update questions set status='rejected' where id=$1", [newQuestion]);
    });
    await as('authenticated', bob, async query => {
      assert.equal((await query('select id from hermes_public_questions where id=$1', [newQuestion])).rows.length, 0);
    });
    await as('authenticated', bob, async query => {
      assert.deepEqual((await query(gated)).rows, []);
    }, 'oauth', sessionId(alice));
    await as('authenticated', teacher, async query => {
      assert.deepEqual((await query(gated)).rows, []);
    }, 'password', 'invalid');
    await db.query('delete from auth.sessions where user_id in ($1,$2)', [alice, teacher]);
    for (const uid of [alice, teacher]) {
      await as('authenticated', uid, async query => {
        assert.deepEqual((await query(gated)).rows, []);
        assert.deepEqual((await query('select id from questions')).rows, []);
        assert.deepEqual((await query('select user_id from student_profiles')).rows, []);
        assert.deepEqual((await query(gate)).rows, [{ allowed: false }]);
      });
    }
    const beforeRollback = preservation(await db.exec(audit));
    await db.exec(await operation('rollback-question-board.sql'));
    assert.deepEqual(preservation(await db.exec(audit)), beforeRollback);
    await as('anon', null, async query => {
      assert.deepEqual((await query(gated)).rows, expectedBoard);
    });
    assert.deepEqual((await db.query("select public,file_size_limit::int as limit from storage.buckets where id='question-pdfs'")).rows,
      [{ public: false, limit: 5242880 }]);
  } finally {
    await db.close();
  }
});

test('Cutover and rollback preserve the four legacy rows, two public copies, and original permissions', {
  skip: pglite ? false : 'Set HERMES_PGLITE to the PGlite ESM entry file'
}, async () => {
  const { PGlite } = await import(pathToFileURL(pglite));
  const db = new PGlite();
  try {
    await prepareLegacySchema(db);
    await db.exec(`
      insert into storage.buckets values ('question-pdfs', false, 3000000, array['application/pdf']);
      alter table public.questions alter column status set default 'rejected';
      alter table public.questions force row level security;
      create policy fixture_old_anon_read on public.questions as restrictive for select to anon
      using (status = 'approved');
      grant usage on sequence public.questions_id_seq to authenticated with grant option;
      grant select on public.questions to public;
      insert into public.questions (author_name, title, body, answer, status, answered_at) values
        ('Synthetic name 1', 'Title 1', 'Original body 1', 'Original answer', 'approved', '2024-01-01T00:00:00Z'),
        ('Synthetic name 2', 'Title 2', 'Original body 2', null, 'approved', null),
        ('Synthetic name 3', 'Title 3', 'Original body 3', null, 'rejected', null),
        ('Synthetic name 4', 'Title 4', 'Original body 4', null, 'rejected', null);
    `);
    await db.exec(await migration('20261202090000_stage_legacy_privacy_review.sql'));
    await db.exec(`
      insert into public.hermes_legacy_review
      select id::text, sha256(convert_to(jsonb_build_array(title, body, answer)::text, 'UTF8')),
             'Public ' || title, 'Reviewed ' || body, case when answer is not null then 'Reviewed answer' end
      from public.questions where status = 'approved';
    `);

    const capture = await operation('capture-cutover.sql');
    const verify = await operation('verify-cutover.sql');
    const checkStorage = await operation('check-storage-policy-capability.sql');
    await db.exec('create role fixture_storage_operator; grant usage on schema storage to fixture_storage_operator;');
    await db.exec('set role fixture_storage_operator');
    assert.equal((await db.query(checkStorage)).rows[0].storage_policy_ddl_ok, false);
    await db.exec('reset role');
    await db.query('select set_config($1, $2, false)', [
      'supautils.policy_grants', '{"fixture_storage_operator":["storage.objects"]}'
    ]);
    await db.exec('set role fixture_storage_operator');
    const { rows: [delegated] } = await db.query(checkStorage);
    assert.equal(delegated.storage_owner_access, false);
    assert.equal(delegated.delegated_policy_ddl, true);
    assert.equal(delegated.storage_policy_ddl_ok, true);
    await db.exec('reset role');
    const before = (await db.query(capture)).rows[0];
    assert.equal(before.ready, true);
    assert.equal(before.question_rows, 4);
    assert.equal(before.approved_rows, 2);
    assert.equal(before.review_rows, 2);
    assert.equal(before.storage_objects, 0);
    const snapshot = parseSnapshot(before.private_snapshot_base64);

    const operatorSql = await prepareOperatorSql(before);
    await db.exec("update public.questions set title = 'Changed after backup' where id = 3");
    await assert.rejects(db.exec(operatorSql.cutover), /changed after the backup/);
    await db.exec('rollback');
    await db.exec("update public.questions set title = 'Title 3' where id = 3");
    await db.exec(operatorSql.cutover);
    await db.exec("set timezone = 'Asia/Seoul'");
    const after = (await db.query(verify)).rows[0];
    assert.equal(after.question_rows, 4);
    assert.equal(after.approved_rows, 2);
    assert.equal(after.public_rows, 2);
    assert.equal(after.linked_authors, 0);
    assert.equal(after.public_legacy_rows, 2);
    assert.equal(after.question_sha256, before.question_sha256);
    assert.equal(after.public_copy_sha256, before.public_copy_sha256);
    for (const key of ['anon_can_read_view', 'anon_cannot_read_originals', 'anon_cannot_read_profiles',
      'review_table_removed', 'pdf_bucket_ok', 'pdf_storage_policies_ok']) assert.equal(after[key], true, key);
    await db.exec('begin; drop policy hermes_pdf_insert_boundary on storage.objects;');
    assert.equal((await db.query(verify)).rows[0].pdf_storage_policies_ok, false);
    await db.exec('rollback');

    const rollback = operatorSql.rollback;
    await db.exec("update public.questions set public_body = 'New published edit' where id = 1");
    await assert.rejects(db.exec(rollback), /changed after cutover/);
    await db.exec('rollback');
    assert.equal((await db.query('select body from public.hermes_public_questions where id = 1')).rows[0].body,
      'New published edit');
    await db.exec('update public.questions set public_body = $body$Reviewed Original body 1$body$ where id = 1');

    await db.exec('alter policy fixture_old_storage on storage.objects using (false)');
    await assert.rejects(db.exec(rollback), /Existing Storage policies changed/);
    await db.exec('rollback');
    await db.exec('alter policy fixture_old_storage on storage.objects using (true)');

    await db.exec(rollback);
    await db.exec("set timezone = 'UTC'");
    const restored = (await db.query(capture)).rows[0];
    assert.equal(restored.ready, true);
    assert.equal(restored.question_sha256, before.question_sha256);
    assert.equal(restored.public_copy_sha256, before.public_copy_sha256);
    const restoredSnapshot = parseSnapshot(restored.private_snapshot_base64);
    const recoveryPolicies = restoredSnapshot.storage_policies.filter(p => p.policyname.startsWith('hermes_pdf_rollback_'));
    assert.equal(recoveryPolicies.length, 4);
    assert.ok(recoveryPolicies.every(p => p.permissive === 'RESTRICTIVE'));
    restoredSnapshot.storage_policies = restoredSnapshot.storage_policies.filter(p => !recoveryPolicies.includes(p));
    assert.deepEqual(restoredSnapshot, snapshot);
    assert.equal((await db.query("select to_regnamespace('hermes_private') is null as removed")).rows[0].removed, true);
    await db.exec('set role anon');
    assert.deepEqual((await db.query('select id from public.questions order by id')).rows, [{ id: 1 }, { id: 2 }]);
    await assert.rejects(db.query("insert into storage.objects (bucket_id, name) values ('question-pdfs', 'incoming/legacy.pdf')"),
      /row-level security/);
    await db.exec('reset role');

    await db.exec("begin; insert into storage.objects (bucket_id, name) values ('question-pdfs', 'legacy.pdf'); set local role authenticated;");
    await db.query("select set_config('request.jwt.claim.sub', $1, true)", [teacher]);
    await db.exec(`select set_config('request.jwt.claims', '{"amr":[{"method":"oauth"}]}', true);`);
    assert.equal((await db.query("select name from storage.objects where bucket_id = 'question-pdfs'")).rows.length, 0);
    await db.exec(`select set_config('request.jwt.claims', '{"amr":[{"method":"password"}]}', true);`);
    assert.equal((await db.query("select name from storage.objects where bucket_id = 'question-pdfs'")).rows.length, 1);
    assert.equal((await db.query("delete from storage.objects where bucket_id = 'question-pdfs'")).affectedRows, 0);
    await db.exec('rollback');

    const retry = await prepareOperatorSql(restored);
    await db.exec(retry.cutover);
    assert.equal((await db.query(verify)).rows[0].pdf_storage_policies_ok, true);
    await db.exec(retry.rollback);
    assert.equal((await db.query(capture)).rows[0].metadata_sha256, restored.metadata_sha256);
  } finally {
    await db.close();
  }
});

function parseSnapshot(base64) {
  const snapshot = JSON.parse(Buffer.from(base64, 'base64').toString('utf8'));
  delete snapshot.captured_at;
  return snapshot;
}

async function prepareOperatorSql(capture) {
  const directory = await mkdtemp(join(tmpdir(), 'hermes-synthetic-backup-'));
  const csvPath = join(directory, 'capture.csv');
  const cutoverPath = join(directory, 'cutover-private.sql');
  const rollbackPath = join(directory, 'rollback-private.sql');
  try {
    await writeFile(csvPath, `${Object.keys(capture).join(',')}\n${Object.values(capture).join(',')}\n`, 'utf8');
    const script = fileURLToPath(new URL('../scripts/prepare-cutover.mjs', import.meta.url));
    execFileSync(process.execPath, [script, csvPath], { windowsHide: true });
    return { cutover: await readFile(cutoverPath, 'utf8'), rollback: await readFile(rollbackPath, 'utf8') };
  } finally {
    for (const path of [csvPath, cutoverPath, rollbackPath]) await rm(path, { force: true });
    await rmdir(directory);
  }
}
