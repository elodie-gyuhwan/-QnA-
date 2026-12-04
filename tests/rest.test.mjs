import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ADMIN_USER_UID as teacher } from '../js/supabase-config.mjs';

const { HERMES_PG_BIN: postgres, HERMES_POSTGREST: postgrest } = process.env;
const student = '10000000-0000-0000-0000-000000000001';
const other = '10000000-0000-0000-0000-000000000002';
const nonGoogle = '10000000-0000-0000-0000-000000000003';
const sessionId = uid => '30000000-0000-0000-0000-' + uid.slice(-12);
const binary = name => join(postgres, name + (process.platform === 'win32' ? '.exe' : ''));
const local = '127.0.0.1';

async function unusedPort() {
  const server = createServer().listen(0, local);
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

async function ready(process, probe) {
  let diagnostics = '';
  process.stdout.on('data', chunk => { diagnostics += chunk.toString(); });
  process.stderr.on('data', chunk => { diagnostics += chunk.toString(); });
  for (let attempt = 0; attempt < 100; attempt++) {
    if (process.exitCode !== null) throw new Error(`Test service stopped with exit ${process.exitCode}: ${diagnostics}`);
    if (await probe()) return;
    await delay(100);
  }
  throw new Error('Test service did not start: ' + diagnostics);
}

test('PostgREST enforces the board over direct HTTP requests', {
  skip: postgres && postgrest ? false : 'Set HERMES_PG_BIN and HERMES_POSTGREST to local portable binaries',
  timeout: 90_000
}, async () => {
  const temporaryRoot = resolve(process.env.HERMES_REST_TEMP || tmpdir());
  const temporary = await mkdtemp(join(temporaryRoot, 'hermes-rest-'));
  const data = join(temporary, 'data');
  const passwordFile = join(temporary, 'password.txt');
  const config = join(temporary, 'postgrest.conf');
  const dbPassword = randomBytes(24).toString('hex');
  const httpPassword = randomBytes(24).toString('hex');
  const jwtSecret = randomBytes(32).toString('hex');
  const dbPort = await unusedPort();
  const port = await unusedPort();
  const origin = `http://${local}:${port}`;
  const psqlArgs = ['-X', '-h', local, '-p', String(dbPort), '-U', 'postgres', '-d', 'postgres'];
  const sql = input => execFileSync(binary('psql'), [...psqlArgs, '-qAt', '-v', 'ON_ERROR_STOP=1'], {
    input, env: { ...process.env, PGPASSWORD: dbPassword }, windowsHide: true, encoding: 'utf8'
  }).trim();
  const read = file => readFile(new URL(file, import.meta.url), 'utf8');
  const processes = [];
  try {
    await writeFile(passwordFile, dbPassword + '\n');
    execFileSync(binary('initdb'), ['-D', data, '-U', 'postgres', '--no-locale', '-E', 'UTF8',
      '-A', 'scram-sha-256', '--pwfile', passwordFile], { windowsHide: true });
    const db = spawn(binary('postgres'), ['-D', data, '-h', local, '-p', String(dbPort)], { windowsHide: true });
    processes.push(db);
    await ready(db, async () => {
      try { return sql('select 1;') === '1'; } catch { return false; }
    });

    sql(await read('./fixtures/legacy-schema.sql'));
    for (const uid of [teacher, student, other, nonGoogle]) {
      sql(`insert into auth.users values ('${uid}'); insert into auth.sessions values ('${sessionId(uid)}', '${uid}');`);
    }
    sql(`insert into auth.identities values ('${student}', 'google'), ('${other}', 'google');
      insert into storage.buckets values ('question-pdfs', false, 5242880, array['application/pdf']);
      insert into public.questions (author_name,title,body,answer,status)
        values ('Synthetic author', 'Private title', 'Private body', 'Private answer', 'approved');
      create role hermes_http noinherit login password '${httpPassword}';
      grant anon, authenticated to hermes_http;`);
    sql(await read('../supabase/migrations/20261202090000_stage_legacy_privacy_review.sql'));
    sql(`insert into public.hermes_legacy_review
      select id::text, sha256(convert_to(jsonb_build_array(title,body,answer)::text,'UTF8')),
        'Reviewed title', 'Reviewed body', 'Reviewed answer' from public.questions;`);
    sql(await read('../supabase/migrations/20261202090100_student_access.sql'));
    sql(await read('../supabase/migrations/20261203090000_gate_question_board.sql'));
    sql(`insert into public.student_profiles (user_id,school,school_year,grade,class_no,student_no,student_name,status)
        values ('${student}','Synthetic school',2026,1,2,3,'Student A','approved'),
               ('${other}','Synthetic school',2026,1,2,4,'Student B','pending');
      insert into public.questions (author_uid, title, body, answer, status)
        values ('${student}', 'Own question', 'Own body', 'Own answer', 'pending');`);
    await writeFile(config, `db-uri = "postgresql://hermes_http:${httpPassword}@${local}:${dbPort}/postgres"
db-schemas = "public"
db-anon-role = "anon"
jwt-secret = "${jwtSecret}"
server-host = "${local}"
server-port = ${port}
`);
    const runEnv = { ...process.env };
    const pathVariable = Object.keys(runEnv).find(key => key.toLowerCase() === 'path') || 'PATH';
    runEnv[pathVariable] = postgres + delimiter + (runEnv[pathVariable] || '');
    const rest = spawn(postgrest, [config], { env: runEnv, windowsHide: true });
    processes.push(rest);
    await ready(rest, async () => {
      try { return (await fetch(origin)).ok; } catch { return false; }
    });

    function token(uid, method = 'oauth') {
      const encode = part => Buffer.from(JSON.stringify(part)).toString('base64url');
      const claims = {
        sub: uid, role: 'authenticated', amr: [{ method }], session_id: sessionId(uid),
        exp: Math.floor(Date.now() / 1000) + 600
      };
      const unsigned = encode({ alg: 'HS256', typ: 'JWT' }) + '.' + encode(claims);
      return unsigned + '.' + createHmac('sha256', jwtSecret).update(unsigned).digest('base64url');
    }
    const approved = token(student);
    const staff = token(teacher, 'password');
    async function get(path, auth, status = 200) {
      const result = await fetch(origin + path, { headers: auth ? { Authorization: 'Bearer ' + auth } : {} });
      const body = await result.json();
      assert.equal(result.status, status, `${path}: ${body.code || ''}`);
      return body;
    }
    const board = '/hermes_public_questions?select=title,body,answer&answer=ilike.*reviewed*';
    const own = '/questions?select=title,answer&order=id';
    const gate = '/rpc/hermes_can_read_board';
    const reviewed = [{ title: 'Reviewed title', body: 'Reviewed body', answer: 'Reviewed answer' }];
    await get(board, null, 401);
    await get(own, null, 401);
    await get(gate, null, 401);
    for (const bearer of [token(other), token(nonGoogle), token(teacher)]) {
      assert.deepEqual(await get(board, bearer), []);
      assert.equal(await get(gate, bearer), false);
    }
    for (const bearer of [approved, staff]) {
      assert.deepEqual(await get(board, bearer), reviewed);
      assert.equal(await get(gate, bearer), true);
    }
    await get('/hermes_public_questions?select=author_uid,pdf_path', approved, 400);
    assert.deepEqual(await get(own, approved), [{ title: 'Own question', answer: 'Own answer' }]);
    assert.equal((await get(own, staff)).length, 2);
    sql(`update public.student_profiles set status = 'restricted' where user_id = '${student}';`);
    assert.deepEqual(await get(board, approved), []);
    assert.deepEqual(await get(own, approved), [{ title: 'Own question', answer: 'Own answer' }]);
    sql(`delete from auth.sessions where user_id in ('${student}', '${teacher}');`);
    for (const bearer of [approved, staff]) {
      assert.deepEqual(await get(board, bearer), []);
      assert.deepEqual(await get(own, bearer), []);
      assert.equal(await get(gate, bearer), false);
    }
  } finally {
    for (const process of processes.reverse()) {
      if (process.exitCode === null && process.signalCode === null) {
        const stopped = once(process, 'exit');
        process.kill();
        await stopped;
      }
    }
    const [resolvedRoot, resolvedTarget] = await Promise.all([realpath(temporaryRoot), realpath(temporary)]);
    if (dirname(resolvedTarget) === resolvedRoot && basename(resolvedTarget).startsWith('hermes-rest-')) {
      await rm(resolvedTarget, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }
});
