import { profileStatuses } from './api.mjs';
import { attachQuestionList, byId, message, publicQuestion, renderProfile } from './view.mjs';

export function attachStudentAccount({ api, navigate, ask, logout, onProfileChange }) {
  const pane = byId('student-account');
  const menu = byId('student-menu');
  const studentStatus = byId('student-status');
  const profileState = byId('profile-state');
  const profileForm = byId('profile-form');
  const profileData = byId('profile-data');
  const profileRefresh = byId('profile-refresh');
  const profileSubmit = byId('profile-submit');
  const askButton = byId('student-ask');
  let user = null;
  let profile = null;
  let profileFailed = false;
  let profileTicket = 0;
  const history = attachQuestionList({
    prefix: 'mine',
    loadRows: options => api.list({ ...options, mine: true }),
    renderRow: row => publicQuestion(row, true)
  });

  function display() {
    profileForm.hidden = !user || Boolean(profile);
    profileData.hidden = !profile;
    profileRefresh.hidden = !profile;
    askButton.hidden = profile?.status !== 'approved';
    renderProfile(profileData, profile);
    message(profileState, profile ? {
      pending: '승인대기 · 선생님이 재학 여부를 확인하고 있습니다.',
      approved: '승인완료 · 질문 게시판과 PDF 첨부를 이용할 수 있어요.',
      restricted: '이용 제한 · 나의 질문과 처리 상태를 확인할 수 있습니다. 계정 상태는 담당 선생님에게 문의해 주세요.'
    }[profile.status] || profileStatuses[profile.status] : '학생 프로필을 등록해 주세요.');
    byId('student-title').textContent = {
      pending: '교사 승인 대기 중', restricted: '학생 이용 제한'
    }[profile?.status] || '내 학습 공간';
    onProfileChange(profile);
  }

  async function refreshProfile({ quiet = false } = {}) {
    if (!user) return null;
    const current = ++profileTicket;
    if (!quiet) message(profileState, '프로필을 불러오는 중입니다.');
    try {
      const record = await api.getProfile(user.id);
      if (current !== profileTicket) return null;
      const changed = profileFailed || JSON.stringify(record) !== JSON.stringify(profile);
      if (!record && profile) history.clear();
      if (record && profileFailed && !pane.hidden) history.load();
      profileFailed = false;
      profile = record;
      if (!quiet || changed) display();
      return profile;
    } catch {
      if (current === profileTicket) {
        history.clear();
        profile = null;
        profileFailed = true;
        askButton.hidden = true;
        profileForm.hidden = true;
        profileData.hidden = true;
        profileRefresh.hidden = false;
        renderProfile(profileData, null);
        message(profileState, '프로필을 확인하지 못했어요. 새로고침으로 다시 시도해 주세요.', 'error');
        onProfileChange(null);
      }
      return null;
    }
  }

  function setUser(candidate) {
    if (candidate?.id === user?.id) return false;
    user = candidate;
    profileTicket++;
    profile = null;
    profileFailed = false;
    menu.hidden = !user;
    menu.open = false;
    if (!user) pane.hidden = true;
    profileForm.reset();
    profileForm.hidden = true;
    profileData.hidden = true;
    profileRefresh.hidden = true;
    askButton.hidden = true;
    byId('student-title').textContent = '내 학습 공간';
    renderProfile(profileData, null);
    history.clear();
    byId('mine-search').value = '';
    message(profileState, '');
    message(studentStatus, '');
    return true;
  }

  function open(destination = byId('student-title'), { checkProfile = true } = {}) {
    if (!user) return;
    menu.open = false;
    navigate(pane, destination);
    history.load();
    if (checkProfile) return refreshProfile();
  }

  profileForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (!user || profileSubmit.disabled) return;
    const owner = user.id;
    profileSubmit.disabled = true;
    message(profileState, '프로필을 등록하는 중입니다.');
    try {
      const record = await api.registerProfile(Object.fromEntries(new FormData(profileForm)));
      if (user?.id === owner) {
        profileTicket++;
        profile = record;
        profileFailed = false;
        profileForm.reset();
        display();
        byId('profile-title').focus();
      }
    } catch {
      if (user?.id === owner) {
        message(profileState, '프로필을 등록하지 못했어요. 입력값을 확인하거나 새로고침해 주세요.', 'error');
      }
    } finally {
      profileSubmit.disabled = false;
    }
  });

  profileRefresh.addEventListener('click', () => refreshProfile());
  byId('menu-profile').addEventListener('click', () => open(byId('profile-title')));
  byId('menu-mine').addEventListener('click', () => open(byId('mine-title')));
  askButton.addEventListener('click', () => ask(askButton));
  const logoutButton = byId('student-logout');
  logoutButton.addEventListener('click', () => logout(logoutButton));

  return { setUser, open, refreshProfile, refreshQuestions: history.load, canSubmit: () => profile?.status === 'approved' };
}
