import { attachmentName, pageOf, profilePayload, profileStatuses, questionPayload, statuses } from './api.mjs';

const teacher = { id: 'preview-teacher', email: 'teacher@example.test' };
const samplePath = 'preview/sample.pdf';
const seed = [
  ['approved', '교과서 42쪽 · however의 역할', 'however가 두 문장의 관계를 어떻게 바꾸는지 궁금해요.', '앞 문장과 뒤 문장의 내용이 대조된다는 신호예요. however를 기준으로 두 문장의 핵심 주장을 나란히 놓고 읽어 보세요.'],
  ['approved', '모의고사 31번 · 빈칸 앞뒤 단서', '빈칸 바로 다음 문장도 힌트로 볼 수 있나요?', '빈칸 뒤의 예시나 재진술에서 정답의 단서를 찾을 수 있어요. 먼저 글 전체의 방향을 확인해 보세요.'],
  ['approved', '교과서 38쪽 · 대명사 it', '두 번째 문장의 it이 가리키는 표현을 어떻게 찾나요?'],
  ['pending', '교과서 54쪽 · 관계대명사', '첨부한 예문에서 which가 가리키는 부분에 표시했습니다. 설명해 주실 수 있나요?', null, samplePath],
  ['pending', '모의고사 29번 · 어법 판단', '분사와 동명사를 구분하는 기준이 궁금합니다.'],
  ['rejected', '수업 외 일정 문의', '개인 일정에 관한 예시 질문입니다.']
];

function samplePdf() {
  const stream = 'BT /F1 18 Tf 60 750 Td (HERMES preview attachment) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream'
  ];
  let pdf = '%PDF-1.4\n';
  const xref = objects.map((object, index) => {
    const offset = String(pdf.length).padStart(10, '0');
    pdf += (index + 1) + ' 0 obj\n' + object + '\nendobj\n';
    return offset + ' 00000 n \n';
  });
  const start = pdf.length;
  pdf += 'xref\n0 6\n0000000000 65535 f \n' + xref.join('') +
    'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + start + '\n%%EOF\n';
  return new File([pdf], attachmentName, { type: 'application/pdf' });
}

const student = { id: 'preview-student', email: 'student@example.test' };
const classmate = {
  user_id: 'preview-classmate', school: '샘플고등학교', school_year: 2026, grade: 1,
  class_no: 2, student_no: 7, student_name: '샘플 학생', status: 'approved', created_at: '2026-11-01T00:00:00Z'
};

export function createPreviewApi() {
  let user = null;
  let handler = () => {};
  const profiles = new Map([[classmate.user_id, { ...classmate }]]);
  const files = new Map([[samplePath, samplePdf()]]);
  const rows = seed.map(([status, title, body, answer, path], index) => ({
    id: seed.length - index,
    status,
    title,
    body,
    answer: answer || null,
    pdf_path: path || null,
    author_uid: null,
    author_name: '샘플 필명 ' + (index + 1),
    public_title: status === 'approved' ? title : null,
    public_body: status === 'approved' ? body : null,
    public_answer: status === 'approved' ? answer || null : null,
    created_at: new Date(Date.UTC(2026, 10, 26 - index, 1, 30)).toISOString(),
    answered_at: answer ? '2026-11-26T04:40:00Z' : null
  }));
  const contains = (fields, term) => fields.some(field => field?.toLocaleLowerCase().includes(term.toLocaleLowerCase()));

  function requireTeacher() {
    if (user !== teacher) throw new Error('교사 전용 기능입니다.');
  }

  const canReadBoard = () => user === teacher || (user === student && profiles.get(user.id)?.status === 'approved');

  return {
    async canReadBoard() { return canReadBoard(); },
    async list({ status, term = '', offset = 0, teacher: teacherView = false, authorUid, mine = false }) {
      if (teacherView) requireTeacher();
      if (mine && user !== student) throw new Error('학생 로그인이 필요합니다.');
      if (!teacherView && !mine && !canReadBoard()) return pageOf([]);
      const visible = rows.filter(row => {
        if (!teacherView && !mine) {
          return row.status === 'approved' && row.public_title &&
            contains([row.public_title, row.public_body, row.public_answer], term);
        }
        if ((status && row.status !== status) || (mine && row.author_uid !== user.id) ||
            (teacherView && authorUid && row.author_uid !== authorUid)) return false;
        const fields = [row.title, row.body, row.answer];
        if (teacherView) fields.push(row.author_name);
        return contains(fields, term);
      });
      const page = pageOf(visible.slice(offset));
      return {
        hasMore: page.hasMore,
        rows: page.rows.map(row => {
          const { id, status, created_at, answered_at } = row;
          if (teacherView) {
            const profile = profiles.get(row.author_uid);
            return { ...row, student_profile: profile ? { ...profile } : null };
          }
          return {
            id, status, created_at, answered_at,
            title: mine ? row.title : row.public_title,
            body: mine ? row.body : row.public_body,
            answer: mine ? row.answer : row.public_answer,
            ...(mine ? {} : { legacy: !row.author_uid })
          };
        })
      };
    },
    async counts(authorUid) {
      requireTeacher();
      return Object.fromEntries(statuses.map(([status]) => [
        status, rows.filter(row => row.status === status && (!authorUid || row.author_uid === authorUid)).length
      ]));
    },
    async getProfile(uid) {
      if (!user || (user !== teacher && user.id !== uid)) return null;
      const profile = profiles.get(uid);
      return profile ? { ...profile } : null;
    },
    async registerProfile(values) {
      if (user !== student || profiles.has(user.id)) throw new Error('프로필 등록 권한이 없습니다.');
      const profile = { ...profilePayload(values), user_id: user.id, status: 'pending', created_at: new Date().toISOString() };
      profiles.set(user.id, profile);
      return { ...profile };
    },
    async students({ term = '', offset = 0 } = {}) {
      requireTeacher();
      const rows = [...profiles.values()].reverse().filter(row => contains([row.student_name, row.school], term));
      return pageOf(rows.slice(offset).map(row => ({ ...row })));
    },
    async reviewStudent(uid, status) {
      requireTeacher();
      const profile = profiles.get(uid);
      if (!profile || !Object.hasOwn(profileStatuses, status)) throw new Error('학생 상태를 변경할 수 없습니다.');
      profile.status = status;
      return { ...profile };
    },
    async editStudent(uid, values) {
      requireTeacher();
      const profile = profiles.get(uid);
      if (!profile) throw new Error('학생 프로필을 찾을 수 없습니다.');
      const update = profilePayload(values);
      if (Object.keys(update).some(key => profile[key] !== update[key]) && profile.status !== 'restricted') {
        profile.status = 'pending';
      }
      Object.assign(profile, update);
      return { ...profile };
    },
    async submit({ pdf, ...data }) {
      if (user !== student || profiles.get(user.id)?.status !== 'approved') throw new Error('교사 승인을 받은 학생만 제출할 수 있습니다.');
      const payload = await questionPayload({ ...data, pdf });
      if (pdf) {
        payload.pdf_path = 'incoming/' + user.id + '/' + crypto.randomUUID() + '.pdf';
        files.set(payload.pdf_path, pdf);
      }
      rows.unshift({
        ...payload, id: rows.length + 1, status: 'pending', author_uid: user.id,
        author_name: '학생', created_at: new Date().toISOString()
      });
    },
    async moderate(questionId, changes) {
      requireTeacher();
      const row = rows.find(question => question.id === questionId);
      if (!row) throw new Error('질문을 찾을 수 없습니다.');
      Object.assign(row, changes);
    },
    async attachment(path) {
      requireTeacher();
      const file = files.get(path);
      if (!file) throw new Error('첨부파일을 찾을 수 없습니다.');
      const url = URL.createObjectURL(file);
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      return url;
    },
    isTeacherIdentity: candidate => candidate?.id === teacher.id,
    isTeacher: candidate => candidate?.id === teacher.id,
    async getUser() { return user; },
    async signIn(email, password) {
      if (email !== teacher.email || password !== 'hermes-preview') throw new Error('미리보기 계정을 확인해 주세요.');
      user = teacher;
      setTimeout(handler, 0);
      return user;
    },
    async signInWithGoogle() {
      user = student;
      setTimeout(handler, 0);
      return user;
    },
    async signOut() {
      user = null;
      handler('SIGNED_OUT');
    },
    onSessionChange(callback) { handler = callback; }
  };
}
