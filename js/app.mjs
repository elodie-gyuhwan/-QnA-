import { isLocalPreview, moderationChanges, openApi, statuses } from './api.mjs';
import { accountRow, attachQuestionList, byId, message, publicQuestion, startDownload, teacherQuestion } from './view.mjs';
import { attachStudentAccount } from './student.mjs';

const preview = isLocalPreview(location.hostname);
const panes = ['login-view', 'student-view', 'student-account', 'admin-view'].map(byId);
const askButton = byId('ask-button');
const askDialog = byId('question-dialog');
const teacherButton = byId('teacher-entry');
const teacherLogin = byId('teacher-login');
const retrySignout = byId('retry-signout');
const googleButton = byId('google-login');
const boardLink = byId('board-link');
const loginDialog = byId('login-dialog');
const loginForm = byId('login-form');
const loginStatus = byId('login-status');
const sessionStatus = byId('session-status');
const actionStatus = byId('admin-action-status');
const accountNotice = byId('account-notice');
const tabs = [...document.querySelectorAll('[data-status]')];
const oauthFlag = 'hermes-student-oauth';

function navigate(pane, destination) {
  for (const view of panes) view.hidden = view !== pane;
  if (destination) {
    destination.focus({ preventScroll: true });
    destination.scrollIntoView({ block: 'start' });
  }
}

function oauthReturn(value) {
  try {
    if (value === true) return sessionStorage.setItem(oauthFlag, '1');
    const awaiting = sessionStorage.getItem(oauthFlag);
    sessionStorage.removeItem(oauthFlag);
    return awaiting === '1';
  } catch {
    return false;
  }
}

async function start() {
  byId('preview-banner').hidden = !preview;
  byId('preview-login').hidden = !preview;
  message(accountNotice, '로그인 상태를 확인하는 중입니다.');
  const hasOAuthError = new URLSearchParams(location.search).has('error') || new URLSearchParams(location.hash.slice(1)).has('error');

  let api;
  try {
    api = await openApi(location.hostname);
  } catch {
    message(accountNotice, 'HERMES에 연결하지 못했습니다. 인터넷 연결을 확인하고 페이지를 다시 열어 주세요.', 'error');
    return;
  }
  message(accountNotice, '');
  if (hasOAuthError) {
    oauthReturn(false);
    message(accountNotice, 'Google 로그인을 완료하지 못했습니다. 다시 시도해 주세요.', 'error');
  }

  let user = null;
  let teacher = false;
  let boardAllowed = false;
  let signoutPending = false;
  let accessCheck;
  let status = 'pending';
  let authorFilter = null;
  let countsTicket = 0;
  let sessionTicket = 0;
  let askTrigger = askButton;
  const publicBoard = attachQuestionList({
    prefix: 'public',
    async loadRows(options) {
      if (!boardAllowed || document.hidden) throw new Error('게시판 이용 승인이 필요합니다.');
      return api.list(options);
    },
    renderRow: publicQuestion
  });
  const teacherBoard = attachQuestionList({
    prefix: 'admin',
    loadRows: options => api.list({ ...options, teacher: true, status, authorUid: authorFilter?.user_id }),
    renderRow: (row, openId) => teacherQuestion(row, { save, download, openId }),
    refresh: refreshTeacher
  });
  const accountsBoard = attachQuestionList({
    prefix: 'accounts', itemLabel: '학생',
    loadRows: options => api.students(options),
    renderRow: row => accountRow(row, { review: reviewStudent, history: showHistory, edit: editStudent })
  });
  const studentAccount = attachStudentAccount({
    api, navigate, ask: openQuestion, logout,
    onProfileChange: profile => setBoardAccess(profile?.status === 'approved')
  });

  function clearQuestion() {
    byId('question-form').reset();
    message(byId('question-status'), '');
    if (askDialog.open) askDialog.close();
  }

  function setBoardAccess(allowed) {
    boardAllowed = allowed;
    boardLink.hidden = !allowed;
    askButton.hidden = teacher || !allowed;
    if (allowed) return;
    publicBoard.clear();
    byId('public-search').value = '';
    clearQuestion();
    if (user && !api.isTeacherIdentity(user) && !byId('student-view').hidden) {
      studentAccount.open(byId('student-title'), { checkProfile: false });
    }
  }

  function showPublic(destination) {
    if (!boardAllowed) return;
    navigate(byId('student-view'), destination);
    byId('student-menu').open = false;
    publicBoard.load();
  }

  function setTabCounts(counts) {
    for (const tab of tabs) {
      const count = counts[tab.dataset.status];
      const label = tab.querySelector('span');
      label.textContent = count ?? '–';
      label.setAttribute('aria-label', count == null ? '건수 확인 전' : count + '개');
    }
  }

  async function refreshCounts() {
    const current = ++countsTicket;
    setTabCounts({});
    try {
      const counts = await api.counts(authorFilter?.user_id);
      if (current === countsTicket && teacher) setTabCounts(counts);
    } catch {
      if (current === countsTicket && teacher) {
        message(sessionStatus, '상태별 건수를 불러오지 못했습니다. 새로고침으로 다시 시도해 주세요.', 'error');
      }
    }
  }

  async function refreshTeacher() {
    if (!teacher) return;
    message(sessionStatus, '');
    await Promise.all([teacherBoard.load(), refreshCounts()]);
  }

  function toggleAdmin(accounts) {
    byId('admin-questions-pane').hidden = accounts;
    byId('accounts-pane').hidden = !accounts;
    byId('manage-questions').setAttribute('aria-pressed', String(!accounts));
    byId('manage-students').setAttribute('aria-pressed', String(accounts));
  }

  function openTeacher() {
    if (!teacher) return;
    navigate(byId('admin-view'), byId('admin-title'));
    if (byId('accounts-pane').hidden) refreshTeacher();
    else accountsBoard.load();
  }

  function setAuthor(profile) {
    authorFilter = profile;
    byId('history-filter').hidden = !profile;
    byId('history-name').textContent = profile ? profile.student_name + ' 학생의 질문 이력' : '';
  }

  function showHistory(profile) {
    if (!teacher) return;
    setAuthor(profile);
    byId('admin-search').value = '';
    activateTab('pending');
    toggleAdmin(false);
    refreshTeacher();
    byId('history-clear').focus();
  }

  async function reviewStudent(profile, nextStatus, button) {
    if (!teacher) return;
    const feedback = byId('accounts-feedback');
    const row = button.closest('article');
    const controls = [...row.querySelectorAll('button')];
    controls.forEach(control => { control.disabled = true; });
    try {
      await api.reviewStudent(profile.user_id, nextStatus);
      if (teacher) {
        message(feedback, nextStatus === 'approved' ? '학생 이용을 승인했습니다.' : '학생의 게시판 열람과 새 질문 등록을 제한했습니다.', 'success');
        await accountsBoard.load();
        byId('accounts-title').focus();
      }
    } catch {
      if (teacher) message(feedback, '학생 상태를 변경하지 못했습니다. 다시 시도해 주세요.', 'error');
    } finally {
      controls.forEach(control => { control.disabled = false; });
    }
  }

  async function editStudent(profile, values, button) {
    if (!teacher || button.disabled) return;
    const feedback = byId('accounts-feedback');
    button.disabled = true;
    try {
      const updated = await api.editStudent(profile.user_id, values);
      if (teacher) {
        message(feedback, updated.status === 'pending' ? '학적 정보를 저장했습니다. 재학 여부를 확인하고 이용을 승인해 주세요.' : '학적 정보를 저장했습니다.', 'success');
        await accountsBoard.load();
        byId('accounts-title').focus();
      }
    } catch {
      if (teacher) message(feedback, '학적 정보를 저장하지 못했습니다. 입력값을 확인해 주세요.', 'error');
    } finally {
      button.disabled = false;
    }
  }

  function applyIdentity(candidate) {
    const wasTeacher = teacher;
    const previous = user?.id;
    user = candidate;
    teacher = api.isTeacher(user);
    const teacherIdentity = api.isTeacherIdentity(user);
    teacherButton.hidden = !teacher;
    const isNewStudent = studentAccount.setUser(user && !teacherIdentity ? user : null);

    if (previous !== user?.id || wasTeacher !== teacher) setBoardAccess(teacher);
    if (wasTeacher && !teacher) {
      countsTicket++;
      teacherBoard.clear();
      accountsBoard.clear();
      byId('admin-search').value = '';
      byId('accounts-search').value = '';
      message(actionStatus, '');
      message(sessionStatus, '');
      message(byId('accounts-feedback'), '');
      setAuthor(null);
      setTabCounts({});
      activateTab('pending');
      toggleAdmin(false);
    }
    if (!user || (teacherIdentity && !teacher)) navigate(byId('login-view'));
    if (teacherIdentity && !teacher) {
      oauthReturn(false);
      message(accountNotice, '교사 계정은 교사 로그인에서 이메일과 비밀번호를 입력해 주세요.');
    }
    if (teacher && !wasTeacher) showPublic();
    if (isNewStudent && user && !teacherIdentity) {
      const owner = user.id;
      const destination = oauthReturn(false) ? byId('profile-title') : byId('student-title');
      studentAccount.open(destination).then(profile => {
        if (user?.id === owner && profile?.status === 'approved' && boardAllowed) showPublic(byId('hero-title'));
      });
    }
  }

  async function refreshSession() {
    if (signoutPending) return;
    const current = ++sessionTicket;
    try {
      const candidate = await api.getUser();
      if (api.isTeacher(candidate) && !await api.canReadBoard()) {
        if (current === sessionTicket) applyIdentity(null);
        return;
      }
      if (current === sessionTicket) applyIdentity(candidate);
    } catch {
      if (current === sessionTicket) applyIdentity(null);
    }
  }

  async function refreshAccess() {
    if (!user || document.hidden || accessCheck) return accessCheck;
    const owner = user.id;
    const current = sessionTicket;
    accessCheck = (async () => {
      if (teacher) {
        const allowed = await api.canReadBoard().catch(() => false);
        if (!allowed && user?.id === owner && sessionTicket === current) applyIdentity(null);
      } else if (!api.isTeacherIdentity(user)) {
        const profile = await studentAccount.refreshProfile({ quiet: true });
        if (!profile && user?.id === owner && sessionTicket === current) await refreshSession();
      }
    })();
    try {
      await accessCheck;
    } finally {
      accessCheck = null;
    }
  }

  async function startGoogle() {
    if ((user && !api.isTeacherIdentity(user)) || googleButton.disabled || signoutPending) return;
    googleButton.disabled = true;
    message(accountNotice, 'Google 로그인으로 이동합니다.');
    oauthReturn(true);
    try {
      const page = new URL(location.pathname, location.origin);
      page.pathname = page.pathname.replace(/\/index\.html$/, '/');
      const demoUser = await api.signInWithGoogle(page.href);
      if (demoUser) {
        sessionTicket++;
        applyIdentity(demoUser);
        message(accountNotice, '');
      }
    } catch {
      oauthReturn(false);
      message(accountNotice, 'Google 로그인을 시작하지 못했습니다. 다시 시도해 주세요.', 'error');
    } finally {
      googleButton.disabled = false;
    }
  }

  async function openQuestion(trigger) {
    if (!user) {
      message(accountNotice, '질문과 PDF를 등록하려면 Google로 로그인한 뒤 교사 승인을 받아 주세요.');
      googleButton.focus();
      return;
    }
    if (api.isTeacherIdentity(user)) return;
    const owner = user.id;
    const latest = await studentAccount.refreshProfile();
    if (user?.id !== owner) return;
    if (latest?.status !== 'approved') {
      studentAccount.open(byId('profile-title'));
      return;
    }
    askTrigger = trigger;
    if (!askDialog.open) askDialog.showModal();
  }

  async function logout(button) {
    signoutPending = true;
    sessionTicket++;
    applyIdentity(null);
    button.disabled = true;
    googleButton.disabled = true;
    teacherLogin.disabled = true;
    message(accountNotice, '로그아웃하는 중입니다.');
    try {
      await api.signOut();
      signoutPending = false;
      retrySignout.hidden = true;
      googleButton.disabled = false;
      teacherLogin.disabled = false;
      message(accountNotice, '');
      (button.id === 'logout-button' ? teacherLogin : googleButton).focus();
    } catch {
      retrySignout.hidden = false;
      message(accountNotice, '서버에서 로그아웃을 완료하지 못했습니다. 연결을 확인한 뒤 다시 시도해 주세요.', 'error');
      retrySignout.focus();
    } finally {
      button.disabled = false;
    }
  }

  function activateTab(value) {
    status = value;
    for (const tab of tabs) tab.setAttribute('aria-pressed', String(tab.dataset.status === status));
  }

  async function save(question, nextStatus, review, controls) {
    if (!teacher) return;
    let changes;
    try {
      changes = moderationChanges(nextStatus, review, question);
    } catch (error) {
      message(actionStatus, error.message, 'error');
      return;
    }
    const buttons = [...controls.querySelectorAll('button')];
    buttons.forEach(button => { button.disabled = true; });
    try {
      await api.moderate(question.id, changes);
      if (!teacher) return;
      const label = statuses.find(([value]) => value === nextStatus)[1];
      message(actionStatus, '저장했습니다. 현재 상태는 ' + label + '입니다.', 'success');
      if (controls.isConnected && (nextStatus === status || question.status === status)) {
        const stay = nextStatus === status;
        await teacherBoard.load({ openId: stay ? question.id : undefined });
        const reopened = [...byId('admin-list').children].find(row => row.dataset.questionId === String(question.id));
        if (!byId('admin-questions-pane').hidden && !byId('admin-view').hidden) {
          (reopened?.querySelector('summary') || tabs.find(tab => tab.dataset.status === status)).focus();
        }
      }
      await refreshCounts();
    } catch {
      if (teacher) message(actionStatus, '저장하지 못했습니다. 질문 상태와 권한을 확인한 뒤 다시 시도해 주세요.', 'error');
    } finally {
      buttons.forEach(button => { button.disabled = false; });
    }
  }

  async function download(path, button) {
    if (!teacher) return;
    button.disabled = true;
    message(actionStatus, '');
    try {
      const url = await api.attachment(path);
      if (teacher) startDownload(url);
    } catch {
      if (teacher) message(actionStatus, 'PDF를 열 수 없습니다. 잠시 후 다시 시도해 주세요.', 'error');
    } finally {
      button.disabled = false;
    }
  }

  for (const tab of tabs) {
    tab.addEventListener('click', () => {
      if (!teacher || status === tab.dataset.status) return;
      activateTab(tab.dataset.status);
      message(actionStatus, '');
      teacherBoard.load();
    });
  }
  byId('manage-questions').addEventListener('click', () => {
    if (!teacher) return;
    toggleAdmin(false);
    refreshTeacher();
  });
  byId('manage-students').addEventListener('click', () => {
    if (!teacher) return;
    toggleAdmin(true);
    accountsBoard.load();
    byId('accounts-title').focus();
  });
  byId('history-clear').addEventListener('click', () => {
    setAuthor(null);
    refreshTeacher();
    byId('manage-questions').focus();
  });

  for (const close of document.querySelectorAll('[data-close]')) {
    close.addEventListener('click', () => byId(close.dataset.close).close());
  }
  byId('home-link').addEventListener('click', event => {
    event.preventDefault();
    if (boardAllowed) showPublic(byId('hero-title'));
    else if (user && !api.isTeacherIdentity(user)) studentAccount.open();
    else navigate(byId('login-view'), byId('access-title'));
  });
  byId('board-link').addEventListener('click', event => {
    event.preventDefault();
    showPublic(byId('public-title'));
  });
  askDialog.addEventListener('close', () => { if (user && !teacher) askTrigger.focus(); });
  loginDialog.addEventListener('close', () => { if (!teacher) teacherLogin.focus(); });
  askButton.addEventListener('click', () => openQuestion(askButton));
  googleButton.addEventListener('click', startGoogle);
  teacherButton.addEventListener('click', openTeacher);
  teacherLogin.addEventListener('click', () => {
    if ((!user || api.isTeacherIdentity(user)) && !signoutPending) {
      message(loginStatus, '');
      loginDialog.showModal();
    }
  });

  const questionForm = byId('question-form');
  const questionSubmit = byId('question-submit');
  const questionStatus = byId('question-status');
  questionForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (questionSubmit.disabled || !user || teacher || !studentAccount.canSubmit()) return;
    const owner = user.id;
    questionSubmit.disabled = true;
    message(questionStatus, '질문을 제출하는 중입니다.');
    try {
      await api.submit({
        title: byId('question-title').value,
        body: byId('question-body').value,
        pdf: byId('question-pdf').files[0]
      });
      if (user?.id === owner) {
        questionForm.reset();
        message(questionStatus, '질문을 접수했어요. 선생님이 승인하면 공개됩니다.', 'success');
        studentAccount.refreshQuestions();
      }
    } catch (error) {
      if (user?.id === owner) message(questionStatus, error.message || '질문을 제출하지 못했어요.', 'error');
    } finally {
      questionSubmit.disabled = false;
    }
  });
  questionForm.addEventListener('input', () => {
    if (!questionSubmit.disabled) message(questionStatus, '');
  });

  const loginSubmit = byId('login-submit');
  loginForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (loginSubmit.disabled || (user && !api.isTeacherIdentity(user))) return;
    loginSubmit.disabled = true;
    message(loginStatus, '로그인하는 중입니다.');
    const password = byId('login-password');
    try {
      const candidate = await api.signIn(byId('login-email').value.trim(), password.value);
      if (!api.isTeacher(candidate) || !await api.canReadBoard()) {
        await api.signOut();
        applyIdentity(null);
        message(loginStatus, '이 계정에는 질문 관리 권한이 없습니다.', 'error');
        return;
      }
      sessionTicket++;
      applyIdentity(candidate);
      message(accountNotice, '');
      loginForm.reset();
      if (loginDialog.open) {
        loginDialog.close();
        openTeacher();
      }
    } catch {
      message(loginStatus, '로그인하지 못했습니다. 이메일과 비밀번호를 확인해 주세요.', 'error');
    } finally {
      password.value = '';
      loginSubmit.disabled = false;
    }
  });

  const teacherLogout = byId('logout-button');
  teacherLogout.addEventListener('click', () => logout(teacherLogout));
  retrySignout.addEventListener('click', () => logout(retrySignout));
  api.onSessionChange(event => {
    if (event === 'SIGNED_OUT') {
      sessionTicket++;
      applyIdentity(null);
    } else {
      refreshSession();
    }
  });
  function clearBoardOnLeave() {
    publicBoard.clear();
    byId('admin-view').inert = true;
  }
  async function resumeBoard() {
    if (document.hidden) return;
    await refreshAccess();
    if (document.hidden) return;
    byId('admin-view').inert = false;
    if (boardAllowed && !byId('student-view').hidden) publicBoard.load();
  }
  document.addEventListener('visibilitychange', () => document.hidden ? clearBoardOnLeave() : resumeBoard());
  window.addEventListener('pagehide', clearBoardOnLeave);
  window.addEventListener('pageshow', event => { if (event.persisted) resumeBoard(); });
  setInterval(refreshAccess, 5000);
  await refreshSession();
  googleButton.disabled = false;
  teacherLogin.disabled = false;
}

start();
