import { attachmentName, profileStatuses, statuses } from './api.mjs';

export const byId = id => document.getElementById(id);

export function message(element, text, kind = '') {
  element.textContent = text;
  element.classList.toggle('is-error', kind === 'error');
  element.classList.toggle('is-success', kind === 'success');
}

function element(tag, className, text) {
  const result = document.createElement(tag);
  if (className) result.className = className;
  if (text !== undefined) result.textContent = text;
  return result;
}

const koreanDate = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit'
});

function date(value) {
  const parsed = new Date(value);
  if (!value || Number.isNaN(parsed.getTime())) return null;
  const rendered = element('time', '', koreanDate.format(parsed));
  rendered.dateTime = value;
  return rendered;
}

export function publicQuestion(question, privateView = false) {
  const article = element('article', 'question');
  const heading = element('div', 'question-heading');
  heading.append(element('h3', '', question.title));
  const label = privateView ? statuses.find(([value]) => value === question.status)?.[1] : (question.answer ? '답변완료' : '답변대기');
  const badge = element('span', 'badge', label || '상태 미표시');
  badge.dataset.tone = privateView ? question.status : (question.answer ? 'approved' : 'pending');
  heading.append(badge);
  article.append(heading);

  const posted = date(question.created_at);
  if (posted) {
    const meta = element('p', 'question-meta');
    meta.append(posted);
    if (question.legacy) meta.append(' · 과거 기록');
    article.append(meta);
  }
  article.append(element('p', 'question-body', question.body));

  if (question.answer) {
    const answer = element('div', 'question-answer');
    answer.append(element('strong', '', '교사 답변'), element('p', '', question.answer));
    article.append(answer);
  }
  return article;
}

function action(label, variant, type = 'button') {
  const button = element('button', 'button button-' + variant, label);
  button.type = type;
  return button;
}

export function teacherQuestion(question, { save, download, openId }) {
  const details = element('details', 'question admin-question');
  details.dataset.questionId = String(question.id);
  details.setAttribute('name', 'teacher-question');
  details.open = question.id === openId;

  const summary = element('summary');
  const heading = element('span');
  heading.append(element('span', 'question-title', question.title));
  const profile = question.student_profile;
  const author = profile ? profile.student_name + ' · ' + profileDescription(profile) : '과거 기록 · ' + (question.author_name || '작성자 미표시');
  const meta = element('span', 'question-meta', author + ' · ');
  const posted = date(question.created_at);
  meta.append(posted || document.createTextNode('등록일 미표시'));
  if (question.pdf_path) meta.append(' · PDF 첨부');
  if (question.answer) meta.append(' · 답변 작성');
  heading.append(meta);
  summary.append(heading);
  details.append(summary);

  const content = element('div', 'admin-details');
  content.append(element('p', 'question-body', question.body));
  if (question.pdf_path) {
    const pdf = action('첨부 PDF 다운로드', 'outline');
    pdf.classList.add('attachment-button');
    pdf.addEventListener('click', () => download(question.pdf_path, pdf));
    content.append(pdf);
  }

  const form = element('form', 'answer-form');
  const textarea = element('textarea');
  textarea.id = 'answer-' + question.id;
  textarea.rows = 4;
  textarea.maxLength = 5000;
  textarea.value = question.answer || '';
  const label = element('label', '', '교사 답변 (선택)');
  label.htmlFor = textarea.id;
  form.append(label, textarea);

  const review = element('fieldset', 'publication-review');
  review.append(element('legend', '', '공개 내용 검토'));
  const hasPublicCopy = question.public_title != null;
  const publicTitle = textField(review, 'public-title-' + question.id, '공개 제목',
    hasPublicCopy ? question.public_title : question.title, false, 150);
  const publicBody = textField(review, 'public-body-' + question.id, '공개 질문',
    hasPublicCopy ? question.public_body : question.body, true, 5000);
  const publicAnswer = textField(review, 'public-answer-' + question.id, '공개 답변 (선택)',
    hasPublicCopy ? question.public_answer : question.answer, true, 5000);
  review.append(element('p', 'field-help', '공개용 문구에서 개인정보를 삭제할 수 있습니다. 원본 질문은 교사와 작성자에게만 보입니다.'));
  const check = element('label', 'publication-check');
  const confirmed = element('input');
  confirmed.type = 'checkbox';
  check.append(confirmed, document.createTextNode('공개 내용에 학번, 실명, 연락처 등 개인정보가 없음을 확인했습니다.'));
  review.append(check);
  form.append(review);
  let publicAnswerEdited = false;
  publicAnswer.addEventListener('input', () => { publicAnswerEdited = true; });
  textarea.addEventListener('input', () => {
    if (!publicAnswerEdited && (!hasPublicCopy || question.public_answer === question.answer)) {
      publicAnswer.value = textarea.value;
    }
    confirmed.checked = false;
  });
  for (const field of [publicTitle, publicBody, publicAnswer]) {
    field.addEventListener('input', () => { confirmed.checked = false; });
  }

  const controls = element('div', 'moderation-actions');
  const approve = action(question.status === 'approved' ? '답변 저장' : '승인 / 답변 저장', 'primary', 'submit');
  approve.value = 'approved';
  const reject = action('반려', 'danger', 'submit');
  reject.value = 'rejected';
  const reopen = action('승인대기로 변경', 'outline', 'submit');
  reopen.value = 'pending';
  controls.append(approve);
  if (question.status !== 'rejected') controls.append(reject);
  if (question.status !== 'pending') controls.append(reopen);
  form.append(controls);
  form.addEventListener('submit', event => {
    event.preventDefault();
    save(question, event.submitter?.value || 'approved', {
      answer: textarea.value,
      publicTitle: publicTitle.value,
      publicBody: publicBody.value,
      publicAnswer: publicAnswer.value,
      confirmed: confirmed.checked
    }, controls);
  });
  content.append(form);
  details.append(content);
  return details;
}

export function startDownload(url) {
  const link = element('a');
  link.href = url;
  link.download = attachmentName;
  link.rel = 'noopener noreferrer';
  document.body.append(link);
  link.click();
  link.remove();
}

export function attachQuestionList({ prefix, loadRows, renderRow, refresh, itemLabel = '질문' }) {
  const search = byId(prefix + '-search');
  const list = byId(prefix + '-list');
  const status = byId(prefix + '-status');
  const more = byId(prefix + '-more');
  let timer;
  let ticket = 0;
  let offset = 0;

  function clear() {
    clearTimeout(timer);
    ticket++;
    offset = 0;
    list.replaceChildren();
    list.removeAttribute('aria-busy');
    more.hidden = true;
    more.disabled = false;
    message(status, '');
  }

  async function load({ append = false, openId } = {}) {
    clearTimeout(timer);
    const current = ++ticket;
    const term = search.value.trim();
    if (!append) {
      offset = 0;
      list.replaceChildren();
      more.hidden = true;
    }
    more.disabled = true;
    list.setAttribute('aria-busy', 'true');
    message(status, itemLabel + '을 불러오는 중입니다.');
    try {
      const { rows, hasMore } = await loadRows({ term, offset });
      if (current !== ticket) return;
      const rendered = rows.map(question => renderRow(question, openId));
      list.append(...rendered);
      offset += rows.length;
      more.hidden = !hasMore;
      message(status, offset
        ? ((term ? '검색 결과 ' : itemLabel + ' ') + offset + '개 표시 중')
        : (term ? '검색어와 일치하는 ' + itemLabel + '이 없습니다.' : '이 목록에 표시할 ' + itemLabel + '이 없습니다.'));
      if (append && !hasMore && document.activeElement === more && rendered.length) {
        rendered[0].tabIndex = -1;
        rendered[0].focus();
      }
    } catch {
      if (current === ticket) message(status, itemLabel + '을 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.', 'error');
    } finally {
      if (current === ticket) {
        list.removeAttribute('aria-busy');
        more.disabled = false;
      }
    }
  }

  search.addEventListener('input', () => {
    const wasLoading = list.hasAttribute('aria-busy');
    clear();
    if (wasLoading || search.value.trim()) message(status, itemLabel + '을 검색하는 중입니다.');
    timer = setTimeout(load, 260);
  });
  byId(prefix + '-refresh').addEventListener('click', () => refresh ? refresh() : load());
  more.addEventListener('click', () => load({ append: true }));
  return { load, clear };
}

function textField(form, id, labelText, value, multiline, limit) {
  const input = element(multiline ? 'textarea' : 'input');
  input.id = id;
  input.maxLength = limit;
  input.value = value || '';
  if (multiline) input.rows = 3;
  const label = element('label', '', labelText);
  label.htmlFor = id;
  form.append(label, input);
  return input;
}

export function profileDescription(profile) {
  return profile.school + ' · ' + profile.school_year + '학년도 · ' +
    profile.grade + '학년 ' + profile.class_no + '반 ' + profile.student_no + '번';
}

export function renderProfile(elementNode, profile) {
  elementNode.replaceChildren();
  if (!profile) return;
  const fields = [
    ['학교', profile.school], ['학년도', profile.school_year], ['학년', profile.grade],
    ['반', profile.class_no], ['번호', profile.student_no], ['이름', profile.student_name]
  ];
  for (const [label, value] of fields) {
    const row = element('div');
    row.append(element('dt', '', label), element('dd', '', value));
    elementNode.append(row);
  }
}

export function accountRow(profile, { review, history, edit }) {
  const article = element('article', 'question');
  const heading = element('div', 'question-heading');
  heading.append(element('h3', '', profile.student_name));
  const badge = element('span', 'badge', profileStatuses[profile.status]);
  badge.dataset.tone = profile.status === 'restricted' ? 'rejected' : profile.status;
  heading.append(badge);
  article.append(heading, element('p', 'question-meta', profileDescription(profile)));
  const controls = element('div', 'moderation-actions');
  const show = action('질문 이력', 'outline');
  show.addEventListener('click', () => history(profile));
  controls.append(show);
  if (profile.status !== 'approved') {
    const approve = action('이용 승인', 'primary');
    approve.addEventListener('click', () => review(profile, 'approved', approve));
    controls.append(approve);
  }
  if (profile.status !== 'restricted') {
    const restrict = action('이용 제한', 'danger');
    restrict.addEventListener('click', () => review(profile, 'restricted', restrict));
    controls.append(restrict);
  }
  article.append(controls, studentEditor(profile, edit));
  return article;
}

function studentEditor(profile, edit) {
  const details = element('details', 'profile-editor');
  details.append(element('summary', '', '학적 정보 수정'));
  const form = element('form', 'answer-form');
  const metadata = [
    ['school', '학교', 100], ['student_name', '이름', 50],
    ['school_year', '학년도', 2000, 2100], ['grade', '학년', 1, 12],
    ['class_no', '반', 1, 99], ['student_no', '번호', 1, 99]
  ];
  for (const [name, label, minimum, maximum] of metadata) {
    const holder = element('div', 'form-field');
    const field = textField(holder, 'student-' + profile.user_id + '-' + name, label, profile[name], false, minimum);
    field.name = name;
    field.required = true;
    if (maximum) {
      field.type = 'number';
      field.min = minimum;
      field.max = maximum;
    }
    form.append(holder);
  }
  form.append(element('p', 'field-help', '학적 정보가 바뀌면 재승인이 필요합니다. 이용 제한 계정은 제한 상태를 유지합니다.'));
  const button = action('학적 정보 저장', 'primary', 'submit');
  form.append(button);
  form.addEventListener('submit', event => {
    event.preventDefault();
    edit(profile, Object.fromEntries(new FormData(form)), button);
  });
  details.append(form);
  return details;
}
