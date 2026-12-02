import { profileStatuses } from './api.mjs';
import { attachQuestionList, byId, message, publicQuestion, renderProfile } from './view.mjs';

export function attachStudentAccount({ api, navigate, ask, logout }) {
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
    askButton.disabled = profile?.status !== 'approved';
    renderProfile(profileData, profile);
    message(profileState, profile ? {
      pending: '승인대기 · 선생님이 재학 여부를 확인하고 있습니다.',
      approved: '승인완료 · 질문 등록과 PDF 첨부를 이용할 수 있어요.',
      restricted: '이용 제한 · 기존 질문은 볼 수 있으며, 새 질문은 선생님에게 문의해 주세요.'
    }[profile.status] || profileStatuses[profile.status] : '학생 프로필을 등록해 주세요.');
  }

  async function refreshProfile() {
    if (!user) return null;
    const current = ++profileTicket;
    message(profileState, '프로필을 불러오는 중입니다.');
    try {
      const record = await api.getProfile(user.id);
      if (current !== profileTicket) return null;
      profile = record;
      display();
      return profile;
    } catch {
      if (current === profileTicket) {
        profile = null;
        askButton.disabled = true;
        profileForm.hidden = true;
        profileData.hidden = true;
        profileRefresh.hidden = false;
        renderProfile(profileData, null);
        message(profileState, '프로필을 확인하지 못했어요. 새로고침으로 다시 시도해 주세요.', 'error');
      }
      return null;
    }
  }

  function setUser(candidate) {
    if (candidate?.id === user?.id) return false;
    user = candidate;
    profileTicket++;
    profile = null;
    menu.hidden = !user;
    menu.open = false;
    if (!user) pane.hidden = true;
    profileForm.reset();
    profileForm.hidden = true;
    profileData.hidden = true;
    profileRefresh.hidden = true;
    askButton.disabled = true;
    renderProfile(profileData, null);
    history.clear();
    byId('mine-search').value = '';
    message(profileState, '');
    message(studentStatus, '');
    return true;
  }

  function open(destination = byId('student-title')) {
    if (!user) return;
    menu.open = false;
    navigate(pane, destination);
    refreshProfile();
    history.load();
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

  profileRefresh.addEventListener('click', refreshProfile);
  byId('menu-profile').addEventListener('click', () => open(byId('profile-title')));
  byId('menu-mine').addEventListener('click', () => open(byId('mine-title')));
  askButton.addEventListener('click', () => ask(askButton));
  const logoutButton = byId('student-logout');
  logoutButton.addEventListener('click', () => logout(logoutButton, studentStatus));

  return { setUser, open, refreshProfile, refreshQuestions: history.load, canSubmit: () => profile?.status === 'approved' };
}
