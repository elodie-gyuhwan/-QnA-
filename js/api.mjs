const PAGE_SIZE = 12;
const TABLE = 'questions';
const PUBLIC_BOARD = 'hermes_public_questions';
const PROFILES = 'student_profiles';
const PDF_BUCKET = 'question-pdfs';
const PDF_MAX_BYTES = 5 * 1024 * 1024;
const PUBLIC_FIELDS = 'id,title,body,answer,created_at,answered_at,status';
const PROFILE_FIELDS = 'user_id,school,school_year,grade,class_no,student_no,student_name,status,created_at';
const TEACHER_FIELDS = PUBLIC_FIELDS + ',author_name,author_uid,pdf_path,public_title,public_body,public_answer,' +
  'student_profile:student_profiles!questions_author_uid_fkey(' + PROFILE_FIELDS + ')';
const SEARCH_FIELDS = ['title', 'body', 'answer'];
const SDK_URL = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2';

export const statuses = [
  ['pending', '승인대기'],
  ['approved', '승인완료'],
  ['rejected', '반려']
];

export const profileStatuses = {
  pending: '승인대기', approved: '승인완료', restricted: '이용 제한'
};

export const attachmentName = 'student-question.pdf';

export function isLocalPreview(hostname) {
  return ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
}

export function pageOf(rows) {
  return { rows: rows.slice(0, PAGE_SIZE), hasMore: rows.length > PAGE_SIZE };
}

export function profilePayload(values) {
  const payload = {
    school: values.school.trim(),
    school_year: Number(values.school_year),
    grade: Number(values.grade),
    class_no: Number(values.class_no),
    student_no: Number(values.student_no),
    student_name: values.student_name.trim()
  };
  const within = (value, minimum, maximum) => Number.isInteger(value) && value >= minimum && value <= maximum;
  if (!payload.school || payload.school.length > 100 || !payload.student_name || payload.student_name.length > 50 ||
      !within(payload.school_year, 2000, 2100) || !within(payload.grade, 1, 12) ||
      !within(payload.class_no, 1, 99) || !within(payload.student_no, 1, 99)) {
    throw new Error('학교와 이름을 입력하고 학년도, 학년, 반, 번호를 확인해 주세요.');
  }
  return payload;
}

export async function questionPayload({ title, body, pdf }) {
  const payload = { title: title.trim(), body: body.trim() };
  if (!payload.title || !payload.body || payload.title.length > 150 || payload.body.length > 5000) {
    throw new Error('제목은 150자, 질문 내용은 5,000자 이내로 작성해 주세요.');
  }
  if (!pdf) return payload;
  if (!pdf.size || pdf.size > PDF_MAX_BYTES) {
    throw new Error('PDF는 내용이 있는 5MB 이하의 파일이어야 해요.');
  }
  if (!pdf.name.toLowerCase().endsWith('.pdf') || await pdf.slice(0, 5).text() !== '%PDF-') {
    throw new Error('올바른 PDF 파일을 선택해 주세요.');
  }
  return payload;
}

export function moderationChanges(status, review, question) {
  if (!statuses.some(([value]) => value === status)) throw new Error('지원하지 않는 질문 상태입니다.');
  const answer = review.answer.trim() || null;
  if (answer?.length > 5000) throw new Error('답변은 5,000자 이내로 작성해 주세요.');
  const changes = {
    status,
    answer,
    answered_at: answer && ((answer === question.answer && question.answered_at) || new Date().toISOString())
  };

  if (status === 'approved') {
    const publicTitle = review.publicTitle.trim();
    const publicBody = review.publicBody.trim();
    const publicAnswer = review.publicAnswer.trim() || null;
    if (!review.confirmed) throw new Error('공개할 제목, 질문, 답변의 개인정보를 확인해 주세요.');
    if (!publicTitle || publicTitle.length > 150 || !publicBody || publicBody.length > 5000 ||
        publicAnswer?.length > 5000) throw new Error('공개 제목과 본문을 입력하고 글자 수를 확인해 주세요.');
    Object.assign(changes, { public_title: publicTitle, public_body: publicBody, public_answer: publicAnswer });
  }
  return changes;
}

async function checked(request) {
  const result = await request;
  if (result.error) throw result.error;
  return result;
}

function search(query, term, fields) {
  if (!term) return query;
  const regexMeta = new Set('.*+?^' + '$' + '{}()|[]\\');
  const regex = Array.from(term, character => regexMeta.has(character) ? '\\' + character : character).join('');
  const pattern = '"' + regex.replace(/["\\]/g, '\\$&') + '"';
  return query.or(fields.map(field => field + '.imatch.' + pattern).join(','));
}

export function createSupabaseApi(client, teacherUid) {
  const isTeacherIdentity = user => user?.id === teacherUid;

  async function getUser() {
    const { data } = await client.auth.getUser();
    const user = data?.user || null;
    if (!isTeacherIdentity(user)) return user;
    const { data: verified } = await client.auth.getClaims();
    const claims = verified?.claims;
    const teacherPassword = claims?.sub === user.id && Array.isArray(claims.amr) &&
      claims.amr.some(entry => entry.method === 'password');
    return { ...user, teacherPassword };
  }

  async function getProfile(uid) {
    const { data } = await checked(client.from(PROFILES).select(PROFILE_FIELDS).eq('user_id', uid)
      .abortSignal(AbortSignal.timeout(5000)).maybeSingle());
    return data || null;
  }

  async function list({ status, term = '', offset = 0, teacher = false, authorUid = null, mine = false }) {
    let query = client.from(teacher || mine ? TABLE : PUBLIC_BOARD).select(teacher ? TEACHER_FIELDS : (mine ? PUBLIC_FIELDS : PUBLIC_FIELDS + ',legacy'));
    if (!teacher && !mine) query = query.eq('status', 'approved');
    if ((teacher || mine) && status) query = query.eq('status', status);
    if (teacher && authorUid) query = query.eq('author_uid', authorUid);
    if (mine) {
      const user = await getUser();
      if (!user) throw new Error('학생 로그인이 필요합니다.');
      query = query.eq('author_uid', user.id);
    }
    query = search(query, term, teacher ? [...SEARCH_FIELDS, 'author_name'] : SEARCH_FIELDS);
    const { data } = await checked(query.order('created_at', { ascending: false })
      .order('id', { ascending: false }).range(offset, offset + PAGE_SIZE));
    return pageOf(data ?? []);
  }

  return {
    list,
    getProfile,
    async canReadBoard() {
      const { data } = await checked(client.rpc('hermes_can_read_board', {}, { get: true })
        .abortSignal(AbortSignal.timeout(5000)));
      return data === true;
    },
    async registerProfile(values) {
      const { data } = await checked(client.from(PROFILES).insert(profilePayload(values)).select(PROFILE_FIELDS).single());
      return data;
    },
    async students({ term = '', offset = 0 } = {}) {
      const query = search(client.from(PROFILES).select(PROFILE_FIELDS), term, ['student_name', 'school']);
      const { data } = await checked(query.order('created_at', { ascending: false })
        .order('user_id', { ascending: false }).range(offset, offset + PAGE_SIZE));
      return pageOf(data ?? []);
    },
    async reviewStudent(uid, status) {
      if (!Object.hasOwn(profileStatuses, status)) throw new Error('지원하지 않는 학생 상태입니다.');
      const { data } = await checked(client.from(PROFILES).update({ status }).eq('user_id', uid).select(PROFILE_FIELDS).maybeSingle());
      if (!data) throw new Error('학생 상태를 변경할 권한이 없습니다.');
      return data;
    },
    async editStudent(uid, values) {
      const { data } = await checked(client.from(PROFILES).update(profilePayload(values)).eq('user_id', uid)
        .select(PROFILE_FIELDS).maybeSingle());
      if (!data) throw new Error('학생 프로필을 변경할 권한이 없습니다.');
      return data;
    },
    async counts(authorUid = null) {
      const counts = await Promise.all(statuses.map(async ([status]) => {
        let query = client.from(TABLE).select('id', { count: 'exact', head: true }).eq('status', status);
        if (authorUid) query = query.eq('author_uid', authorUid);
        const result = await checked(query);
        return [status, result.count];
      }));
      return Object.fromEntries(counts);
    },
    async submit({ title, body, pdf }) {
      const user = await getUser();
      if (!user || (await getProfile(user.id))?.status !== 'approved') {
        throw new Error('교사 승인을 받은 학생 계정으로 로그인해 주세요.');
      }
      const payload = await questionPayload({ title, body, pdf });
      if (pdf) {
        const path = 'incoming/' + user.id + '/' + crypto.randomUUID() + '.pdf';
        try {
          await checked(client.storage.from(PDF_BUCKET).upload(path, pdf, { contentType: 'application/pdf', upsert: false }));
        } catch {
          throw new Error('PDF를 올리지 못했어요. 현재 계정 상태와 파일을 확인해 주세요.');
        }
        payload.pdf_path = path;
      }
      try {
        await checked(client.from(TABLE).insert(payload));
      } catch {
        throw new Error(payload.pdf_path
          ? 'PDF가 업로드됐지만 질문을 저장하지 못했어요. 담당 교사에게 알려 주세요.'
          : '질문을 저장하지 못했어요. 계정 상태를 확인한 뒤 다시 시도해 주세요.');
      }
    },
    async moderate(questionId, changes) {
      const { data } = await checked(client.from(TABLE).update(changes).eq('id', questionId).select('id').maybeSingle());
      if (!data) throw new Error('질문이 없거나 수정 권한이 변경됐습니다.');
    },
    async attachment(path) {
      const { data } = await checked(client.storage.from(PDF_BUCKET).createSignedUrl(path, 60, { download: attachmentName }));
      return data.signedUrl;
    },
    isTeacherIdentity,
    isTeacher: user => isTeacherIdentity(user) && user.teacherPassword === true,
    getUser,
    async signIn(email, password) {
      const { data } = await checked(client.auth.signInWithPassword({ email, password }));
      return data.user ? { ...data.user, teacherPassword: isTeacherIdentity(data.user) } : null;
    },
    async signInWithGoogle(redirectTo) {
      await checked(client.auth.signInWithOAuth({ provider: 'google', options: { redirectTo } }));
    },
    async signOut() {
      await checked(client.auth.signOut());
    },
    onSessionChange(handler) {
      client.auth.onAuthStateChange(event => {
        if (event === 'SIGNED_OUT') handler(event);
        else setTimeout(handler, 0, event);
      });
    }
  };
}

export async function openApi(hostname) {
  if (isLocalPreview(hostname)) {
    const { createPreviewApi } = await import('./preview-api.mjs');
    return createPreviewApi();
  }

  const { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, ADMIN_USER_UID } = await import('./supabase-config.mjs');
  await new Promise((resolve, reject) => {
    const sdk = document.createElement('script');
    sdk.src = SDK_URL;
    sdk.onload = resolve;
    sdk.onerror = reject;
    document.head.append(sdk);
  });
  const client = window.supabase.createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
    auth: { flowType: 'pkce', persistSession: true, detectSessionInUrl: true },
    global: { fetch: (input, init) => fetch(input, { ...init, cache: 'no-store' }) }
  });
  return createSupabaseApi(client, ADMIN_USER_UID);
}
