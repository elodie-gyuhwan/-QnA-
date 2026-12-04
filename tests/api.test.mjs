import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSupabaseApi, isLocalPreview, moderationChanges, openApi, profilePayload, questionPayload } from '../js/api.mjs';

const student = { id: '10000000-0000-0000-0000-000000000001' };
const profile = { school: ' Sample School ', school_year: '2026', grade: '1', class_no: '2', student_no: '3', student_name: ' Sample Student ' };
const question = { title: ' Title ', body: ' Body ' };
const pdf = new File(['%PDF-1.4'], 'question.PDF', { type: 'application/pdf' });

function stub() {
  const calls = [];
  const state = { user: student, profileStatus: 'approved', method: 'password', saved: true };
  const record = (...args) => { calls.push(args); };
  const client = {
    from(table) {
      record('from', table);
      let head = false;
      let mode = 'select';
      const query = {
        select(fields, options) { record('select', fields, options); head = options?.head; return query; },
        eq(field, value) { record('eq', field, value); return query; },
        abortSignal(signal) { assert.ok(signal instanceof AbortSignal); return query; },
        order(field, direction) { record('order', field, direction); return query; },
        or(filter) { record('or', filter); return query; },
        range(start, end) { record('range', start, end); return query; },
        insert(payload) { record('insert', payload); mode = 'insert'; return query; },
        update(payload) { record('update', payload); mode = 'update'; return query; },
        async maybeSingle() {
          if (table === 'student_profiles') return { data: state.saved ? { status: state.profileStatus } : null };
          return { data: state.saved ? { id: 12 } : null };
        },
        async single() { return { data: { status: 'pending' } }; },
        then(resolve, reject) {
          const result = head ? { count: 3 } : mode === 'insert' ? { error: state.insertError } :
            { data: Array.from({ length: 13 }, (_, id) => ({ id, title: 'Sample' })) };
          return Promise.resolve(result).then(resolve, reject);
        }
      };
      return query;
    },
    rpc(name, args, options) {
      record('rpc', name, args, options);
      return { async abortSignal(signal) {
        assert.ok(signal instanceof AbortSignal);
        return { data: state.boardAllowed };
      } };
    },
    storage: {
      from(bucket) {
        record('bucket', bucket);
        return {
          async upload(path, file, options) {
            record('upload', path, file, options);
            return { error: state.uploadError };
          },
          async createSignedUrl(path, seconds, options) {
            record('signed', path, seconds, options);
            return { data: { signedUrl: 'https://example.test/download' } };
          }
        };
      }
    },
    auth: {
      async getUser() { return { data: { user: state.user } }; },
      async getClaims() {
        return { data: { claims: { sub: state.user?.id, amr: [{ method: state.method }] } } };
      },
      async signInWithPassword(credentials) {
        record('sign-in', credentials);
        return { data: { user: { id: 'teacher' } } };
      },
      async signInWithOAuth(credentials) { record('oauth', credentials); return {}; },
      async signOut() { record('sign-out'); return {}; }
    }
  };
  return { api: createSupabaseApi(client, 'teacher'), calls, state };
}

test('the board access indicator uses the server decision', async () => {
  const { api, calls, state } = stub();
  state.boardAllowed = true;
  assert.equal(await api.canReadBoard(), true);
  state.boardAllowed = false;
  assert.equal(await api.canReadBoard(), false);
  assert.deepEqual(calls[0], ['rpc', 'hermes_can_read_board', {}, { get: true }]);
});

test('board search selects approved publication copies without private columns', async () => {
  const { api, calls } = stub();
  const result = await api.list({ status: 'pending', term: 'a, ("b")*', offset: 12 });
  assert.equal(result.rows.length, 12);
  assert.equal(result.hasMore, true);
  assert.deepEqual(calls[0], ['from', 'hermes_public_questions']);
  assert.deepEqual(calls[1], ['select', 'id,title,body,answer,created_at,answered_at,status,legacy', undefined]);
  assert.deepEqual(calls[2], ['eq', 'status', 'approved']);
  const escaped = '.imatch.' + JSON.stringify('a, \\("b"\\)\\*');
  assert.deepEqual(calls[3], ['or', ['title', 'body', 'answer'].map(field => field + escaped).join(',')]);
  assert.deepEqual(calls.at(-1), ['range', 12, 24]);
});

test('private history uses the verified user; teacher lists can filter by student', async () => {
  const { api, calls, state } = stub();
  await api.list({ mine: true, authorUid: 'ignored', status: 'pending' });
  assert.deepEqual(calls[0], ['from', 'questions']);
  assert.ok(calls.some(call => call[0] === 'eq' && call[1] === 'author_uid' && call[2] === student.id));
  assert.doesNotMatch(calls[1][1], /author_name|pdf_path|student_profile/);
  calls.length = 0;
  await api.list({ teacher: true, status: 'approved', authorUid: student.id });
  assert.match(calls[1][1], /student_profile:student_profiles!questions_author_uid_fkey/);
  assert.ok(calls.some(call => call[1] === 'author_uid' && call[2] === student.id));
  assert.deepEqual(await api.counts(student.id), { pending: 3, approved: 3, rejected: 3 });
  state.user = null;
  await assert.rejects(api.list({ mine: true }), /로그인이 필요/);
});

test('withholds approval until the public copy is confirmed and preserves private edits', async () => {
  const { api, calls, state } = stub();
  const original = { answer: '기존 답변', answered_at: '2026-10-01T00:00:00.000Z' };
  const review = { answer: original.answer, publicTitle: '공개 제목', publicBody: '공개 본문', publicAnswer: '공개 답변' };
  assert.throws(() => moderationChanges('approved', review, original), /개인정보/);
  const approved = moderationChanges('approved', { ...review, confirmed: true }, original);
  assert.deepEqual(approved, {
    ...original, status: 'approved', public_title: '공개 제목', public_body: '공개 본문', public_answer: '공개 답변'
  });
  await api.moderate(12, approved);
  assert.ok(calls.some(call => call[0] === 'eq' && call[1] === 'id' && call[2] === 12));
  for (const status of ['pending', 'rejected']) assert.deepEqual(moderationChanges(status, review, original), { ...original, status });
  state.saved = false;
  await assert.rejects(api.moderate(12, approved), /수정 권한/);
});

test('question submits require approved auth; upload owner path and row defaults contain no caller UID', async () => {
  const { api, calls, state } = stub();
  state.user = null;
  await assert.rejects(api.submit({ ...question, pdf }), /교사 승인을 받은 학생/);
  assert.equal(calls.length, 0);
  state.user = student;
  for (const status of ['pending', 'restricted']) {
    state.profileStatus = status;
    await assert.rejects(api.submit({ ...question, pdf }), /교사 승인을 받은 학생/);
  }
  assert.equal(calls.some(call => call[0] === 'upload' || call[0] === 'insert'), false);
  state.profileStatus = 'approved';
  await api.submit(question);
  assert.deepEqual(calls.at(-1), ['insert', { title: 'Title', body: 'Body' }]);
  await api.submit({ ...question, pdf });
  const upload = calls.find(call => call[0] === 'upload');
  assert.ok(upload[1].startsWith('incoming/' + student.id + '/'));
  assert.match(upload[1], /\/[\da-f-]{36}\.pdf$/);
  assert.deepEqual(upload[3], { contentType: 'application/pdf', upsert: false });
  assert.deepEqual(calls.at(-1), ['insert', { title: 'Title', body: 'Body', pdf_path: upload[1] }]);
  assert.equal(await api.attachment(upload[1]), 'https://example.test/download');
  assert.deepEqual(calls.at(-1), ['signed', upload[1], 60, { download: 'student-question.pdf' }]);
  for (const file of [
    new File(['%PDF-'], 'wrong.txt'), new File(['not a PDF'], 'wrong.pdf'),
    new File([], 'empty.pdf'), new File([new Uint8Array(5 * 1024 * 1024 + 1)], 'too-big.pdf')
  ]) await assert.rejects(questionPayload({ ...question, pdf: file }), /PDF/);
  state.uploadError = new Error('upload failed');
  await assert.rejects(api.submit({ ...question, pdf }), /올리지 못했어요/);
  assert.equal(calls.at(-1)[0], 'upload');
  state.uploadError = null;
  state.insertError = new Error('insert failed');
  await assert.rejects(api.submit({ ...question, pdf }), /PDF가 업로드됐지만/);
});

test('Google OAuth and the legacy teacher password use distinct auth calls', async () => {
  const { api, calls, state } = stub();
  const redirectTo = 'https://school.example.test/hermes/';
  await api.signInWithGoogle(redirectTo);
  assert.deepEqual(calls.at(-1), ['oauth', { provider: 'google', options: { redirectTo } }]);
  const teacher = await api.signIn('teacher@example.test', 'sample');
  assert.equal(api.isTeacher(teacher), true);
  assert.equal(api.isTeacher(student), false);
  assert.deepEqual(calls.at(-1), ['sign-in', { email: 'teacher@example.test', password: 'sample' }]);
  state.user = { id: 'teacher' };
  assert.equal(api.isTeacher(await api.getUser()), true);
  state.method = 'oauth';
  assert.equal(api.isTeacher(await api.getUser()), false);
  await api.signOut();
  assert.deepEqual(calls.at(-1), ['sign-out']);
});

test('profile registration allowlists the six fields; mock preview reproduces role separation', async () => {
  const { api, calls } = stub();
  await api.registerProfile({ ...profile, status: 'approved', user_id: 'ignored', role: 'teacher' });
  assert.deepEqual(calls.find(call => call[0] === 'insert'), ['insert', {
    school: 'Sample School', school_year: 2026, grade: 1, class_no: 2, student_no: 3, student_name: 'Sample Student'
  }]);
  assert.throws(() => profilePayload({ ...profile, class_no: '0' }), /학년도/);
  assert.equal(isLocalPreview('127.0.0.1'), true);
  assert.equal(isLocalPreview('elodie-gyuhwan.github.io'), false);
  const demo = await openApi('127.0.0.1');
  await assert.rejects(demo.students(), /교사 전용/);
  const publicList = await demo.list({});
  assert.ok(publicList.rows.every(row => row.status === 'approved' && row.legacy && !('author_name' in row) && !('pdf_path' in row)));
  const account = await demo.signInWithGoogle();
  await demo.registerProfile(profile);
  assert.equal((await demo.getProfile(account.id)).status, 'pending');
  assert.equal(await demo.getProfile('preview-classmate'), null);
  await assert.rejects(demo.reviewStudent(account.id, 'approved'), /교사 전용/);
});
