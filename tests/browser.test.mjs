import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createPreviewServer } from '../scripts/preview.mjs';

function devTools(process) {
  let buffer = Buffer.alloc(0);
  let id = 0;
  const pending = new Map();
  const listeners = new Map();

  process.stdio[4].on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    for (let end; (end = buffer.indexOf(0)) !== -1;) {
      const packet = JSON.parse(buffer.subarray(0, end).toString('utf8'));
      buffer = buffer.subarray(end + 1);
      if (packet.id) {
        const request = pending.get(packet.id);
        if (packet.error) request.reject(new Error(packet.error.message));
        else request.resolve(packet.result);
        pending.delete(packet.id);
      } else {
        listeners.get(packet.method)?.(packet.params);
      }
    }
  });
  process.once('exit', () => {
    for (const request of pending.values()) request.reject(new Error('Chromium closed'));
    pending.clear();
  });

  return {
    on(event, listener) { listeners.set(event, listener); },
    send(method, params = {}, sessionId) {
      return new Promise((resolve, reject) => {
        const request = { id: ++id, method, params, sessionId };
        pending.set(id, { resolve, reject });
        process.stdio[3].write(JSON.stringify(request) + '\0', error => {
          if (error) reject(error);
        });
      });
    }
  };
}

const chrome = [
  process.env.CHROME_BIN,
  process.env.ProgramFiles && join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'),
  process.env['ProgramFiles(x86)'] && join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
  '/usr/bin/chromium',
  '/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
].find(path => path && existsSync(path));

test('Chromium exercises HERMES on loopback without live services', { timeout: 45_000 }, async t => {
  assert.ok(chrome, 'Set CHROME_BIN to the Chrome, Chromium, or Edge executable.');
  const temp = await mkdtemp(join(tmpdir(), 'hermes-browser-'));
  const downloads = join(temp, 'downloads');
  const screenshotDir = process.env.HERMES_SCREENSHOTS;
  await mkdir(downloads);
  if (screenshotDir) await mkdir(screenshotDir, { recursive: true });

  const server = createPreviewServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = spawn(chrome, [
    '--headless=new', '--remote-debugging-pipe', '--disable-gpu', '--disable-background-networking',
    '--no-first-run', '--no-default-browser-check', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
    '--user-data-dir=' + join(temp, 'profile'), 'about:blank'
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], windowsHide: true });
  const browserExit = once(browser, 'exit');
  const cdp = devTools(browser);
  try {
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const send = (method, params) => cdp.send(method, params, sessionId);
    const external = [];
    const exceptions = [];
    let completedDownload = false;
    cdp.on('Network.requestWillBeSent', ({ request }) => {
      if (/^https?:/.test(request.url) && new URL(request.url).origin !== origin) external.push(request.url);
    });
    cdp.on('Runtime.exceptionThrown', ({ exceptionDetails }) => exceptions.push(exceptionDetails.text));
    cdp.on('Browser.downloadProgress', event => { if (event.state === 'completed') completedDownload = true; });
    await Promise.all([
      send('Page.enable'), send('Network.enable'), send('Runtime.enable'),
      cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads, eventsEnabled: true })
    ]);
    // Change a synthetic profile from outside the page's normal UI, like a concurrent teacher session.
    const previewApi = await readFile(new URL('../js/preview-api.mjs', import.meta.url), 'utf8');
    const marker = '  const canReadBoard =';
    assert.ok(previewApi.includes(marker));
    const fixtureApi = previewApi.replace(marker, `  addEventListener('hermes-test-profile', event => {
    profiles.get(student.id).status = event.detail;
  });\n${marker}`);
    cdp.on('Fetch.requestPaused', ({ requestId }) => {
      send('Fetch.fulfillRequest', {
        requestId, responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'text/javascript; charset=utf-8' }],
        body: Buffer.from(fixtureApi).toString('base64')
      }).catch(error => exceptions.push(error.message));
    });
    await send('Fetch.enable', { patterns: [{ urlPattern: origin + '/js/preview-api.mjs' }] });

    async function evaluate(expression) {
      const response = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text);
      return response.result.value;
    }
    async function waitFor(expression) {
      for (let tries = 0; tries < 80; tries++) {
        if (await evaluate(expression)) return;
        await delay(75);
      }
      assert.fail('Browser condition did not occur: ' + expression + ' ' + JSON.stringify(await evaluate('({url: location.href, body: document.body.innerText.slice(0, 500)})')) + ' ' + exceptions.join('; '));
    }
    const selector = value => 'document.querySelector(' + JSON.stringify(value) + ')';
    const click = value => evaluate(selector(value) + '.click()');
    const text = value => selector(value) + '.innerText';
    function input(element, value) {
      return evaluate('(() => { const input = ' + selector(element) + '; input.value = ' + JSON.stringify(value) +
        '; input.dispatchEvent(new Event("input", { bubbles: true })); })()');
    }
    function file(name, contents) {
      return evaluate('(() => { const upload = new DataTransfer(); upload.items.add(new File([' + JSON.stringify(contents) +
        '], ' + JSON.stringify(name) + ', { type: "application/pdf" })); ' + selector('#question-pdf') +
        '.files = upload.files; })()');
    }
    async function viewport(width, height) {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      assert.ok(await evaluate('document.documentElement.scrollWidth <= innerWidth'), 'horizontal overflow at ' + width + 'px');
    }
    async function screenshot(name) {
      if (!screenshotDir) return;
      const { data } = await send('Page.captureScreenshot', { format: 'png' });
      await writeFile(join(screenshotDir, name + '.png'), Buffer.from(data, 'base64'));
    }

    await send('Page.navigate', { url: origin + '/' });
    await waitFor('!document.querySelector("#google-login").disabled');
    assert.match(await evaluate('document.title'), /^HERMES/);
    assert.ok(await evaluate('document.querySelector(".login-mark").complete && document.querySelector(".login-mark").naturalWidth === 384'));
    assert.equal((await fetch(origin + '/assets/hermes-icon.png')).status, 200);
    assert.equal((await fetch(origin + '/.git/config')).status, 404);
    const boardClosed = 'document.querySelector("#student-view").hidden && document.querySelector("#board-link").hidden && document.querySelector("#public-list").childElementCount === 0';
    assert.ok(await evaluate(boardClosed));
    assert.equal(await evaluate('document.querySelector("#login-view").hidden'), false);
    assert.ok(await evaluate('!document.querySelector("#preview-banner").hidden'));
    for (const width of [320, 390, 768, 1440]) await viewport(width, 960);
    await screenshot('hermes-login-desktop');
    await viewport(390, 900);
    await screenshot('hermes-login-mobile');
    await click('#google-login');
    await waitFor('!document.querySelector("#profile-form").hidden');
    assert.ok(await evaluate('document.querySelector("#teacher-entry").hidden'));
    assert.ok(await evaluate(boardClosed));
    await viewport(390, 900);
    await screenshot('hermes-student-profile');
    for (const [field, value] of [
      ['school', '테스트 고등학교'], ['name', '샘플 작성자'], ['year', '2026'],
      ['grade', '1'], ['class', '2'], ['number', '17']
    ]) await input('#profile-' + field, value);
    await click('#profile-submit');
    await waitFor(text('#profile-state') + '.includes("승인대기")');
    assert.ok(await evaluate(boardClosed + ' && document.querySelector("#student-ask").hidden'));
    assert.equal(await evaluate(text('#student-title')), '교사 승인 대기 중');
    await screenshot('hermes-student-pending');
    await click('#student-menu summary');
    await click('#student-logout');
    await waitFor('!document.querySelector("#login-view").hidden');
    assert.equal(await evaluate(text('#profile-data')), '');

    async function teacherLogin(wrongPassword = false) {
      await click('#teacher-login');
      await input('#login-email', 'teacher@example.test');
      if (wrongPassword) {
        await input('#login-password', 'incorrect');
        await click('#login-submit');
        await waitFor(text('#login-status') + '.includes("로그인하지 못했습니다")');
      }
      await input('#login-password', 'hermes-preview');
      await click('#login-submit');
      await waitFor('!document.querySelector("#admin-view").hidden');
    }
    async function studentLogin() {
      await click('#google-login');
      await waitFor('document.querySelector("#login-view").hidden');
    }
    async function studentLogout() {
      await click('#student-menu summary');
      await click('#student-logout');
      await waitFor('!document.querySelector("#login-view").hidden && document.querySelector("#mine-list").childElementCount === 0 && ' + boardClosed);
    }
    const first = '#accounts-list article:first-child';
    await teacherLogin(true);
    await click('#manage-students');
    await waitFor(text('#accounts-list') + '.includes("샘플 작성자")');
    await input('#accounts-search', '샘플 작성자');
    await waitFor(text('#accounts-status') + '.includes("검색 결과 1개")');
    await click(first + ' details summary');
    await input(first + ' [name="class_no"]', '3');
    await click(first + ' details button');
    await waitFor(text('#accounts-feedback') + '.includes("학적 정보를 저장했습니다") && ' + text('#accounts-list') + '.includes("3반")');
    await click(first + ' .moderation-actions .button-primary');
    await waitFor(text(first + ' .badge') + ' === "승인완료"');
    await screenshot('hermes-teacher-students');
    await click('#logout-button');
    await waitFor('!document.querySelector("#login-view").hidden && ' + boardClosed);

    await studentLogin();
    await waitFor('!document.querySelector("#student-view").hidden && document.querySelectorAll("#public-list article").length === 3');
    assert.equal(await evaluate(text('#public-list') + '.includes("샘플 필명")'), false);
    assert.equal(await evaluate(text('#public-list') + '.includes("관계대명사")'), false);
    for (const [query, count] of [['빈칸', 1], ['가리키는 표현', 1], ['핵심 주장', 1], ['no matches', 0], ['', 3]]) {
      await input('#public-search', query);
      await waitFor('!document.querySelector("#public-list").hasAttribute("aria-busy") && ' +
        text('#public-status') + '.includes(' + JSON.stringify(count ? count + '개 표시 중' : '일치하는 질문이 없습니다') + ')');
    }
    await evaluate('dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }))');
    assert.equal(await evaluate('document.querySelector("#public-list").childElementCount'), 0);
    await evaluate('dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }))');
    await waitFor('document.querySelectorAll("#public-list article").length === 3');
    await click('#student-menu summary');
    await click('#menu-mine');
    await waitFor(text('#profile-state') + '.includes("승인완료")');
    await click('#student-ask');
    await waitFor('document.activeElement.id === "question-title"');
    await screenshot('hermes-question-mobile');
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await waitFor('!document.querySelector("#question-dialog").open && document.activeElement.id === "student-ask"');
    await click('#student-ask');
    await waitFor('document.querySelector("#question-dialog").open');
    await input('#question-title', '합성 테스트 질문');
    await input('#question-body', '원본 비공개 문구를 보존합니다.');
    await file('bad.pdf', 'not a PDF');
    await click('#question-submit');
    await waitFor(text('#question-status') + '.includes("올바른 PDF")');
    await file('test.pdf', '%PDF-1.4 test content');
    await click('#question-submit');
    await waitFor(text('#question-status') + '.includes("접수했어요")');
    await click('[data-close="question-dialog"]');
    await waitFor(text('#mine-list') + '.includes("승인대기")');
    assert.equal(await evaluate(text('#mine-list') + '.includes("관계대명사")'), false);
    await click('#board-link');
    await click('#public-refresh');
    await waitFor(text('#public-status') + '.includes("3개 표시 중")');
    await click('#ask-button');
    await waitFor('document.querySelector("#question-dialog").open');
    await input('#question-title', '임시 질문 내용');
    await evaluate('dispatchEvent(new CustomEvent("hermes-test-profile", { detail: "restricted" }))');
    await waitFor(boardClosed + ' && !document.querySelector("#question-dialog").open');
    assert.equal(await evaluate('document.querySelector("#question-title").value'), '');
    await waitFor(text('#mine-list') + '.includes("합성 테스트 질문")');
    await evaluate('dispatchEvent(new CustomEvent("hermes-test-profile", { detail: "approved" })); dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }))');
    await waitFor('!document.querySelector("#board-link").hidden');
    await studentLogout();

    await teacherLogin();
    await waitFor(text('[data-status="pending"] span') + ' === "3"');
    for (const width of [320, 390, 768, 1440]) await viewport(width, 960);
    await input('#admin-search', '원본 비공개');
    await waitFor(text('#admin-status') + '.includes("검색 결과 1개")');
    await input('#admin-search', '');
    await waitFor('document.querySelectorAll("#admin-list details").length === 3');
    await click('#manage-students');
    await waitFor(text('#accounts-list') + '.includes("샘플 작성자")');
    await click(first + ' .moderation-actions .button-outline');
    await waitFor(text('#history-name') + '.includes("샘플 작성자") && document.querySelectorAll("#admin-list details").length === 1');
    assert.ok(await evaluate(text('#admin-list') + '.includes("3반 17번")'));
    await click('#admin-list details summary');
    await screenshot('hermes-teacher-desktop');
    await viewport(390, 900);
    await screenshot('hermes-teacher-mobile');

    await click('#admin-list details button.attachment-button');
    for (let tries = 0; !completedDownload && tries < 60; tries++) await delay(50);
    assert.equal(completedDownload, true);
    assert.match(await readFile(join(downloads, 'student-question.pdf'), 'utf8'), /^%PDF-1.4 test content/);
    const answer = '#admin-list form > textarea';
    const consent = '#admin-list .publication-check input';
    const approve = '#admin-list details button[value="approved"]';
    await input(answer, '샘플 답변입니다.');
    await input('#admin-list [id^="public-body-"]', '공개용 질문 문구입니다.');
    await click(approve);
    await waitFor(text('#admin-action-status') + '.includes("개인정보를 확인해 주세요")');
    await click(consent);
    await click(approve);
    await waitFor(text('[data-status="approved"] span') + ' === "1"');
    await click('[data-status="approved"]');
    await waitFor('document.querySelectorAll("#admin-list details").length === 1');
    await click('#admin-list details summary');
    await input(answer, '수정한 샘플 답변입니다.');
    await click(consent);
    await click(approve);
    await waitFor('document.querySelector("#admin-list details").open && document.querySelector("#admin-list form > textarea").value === "수정한 샘플 답변입니다."');
    await click('#board-link');
    await waitFor(text('#public-list') + '.includes("수정한 샘플 답변입니다.")');
    assert.ok(await evaluate(text('#public-list') + '.includes("공개용 질문 문구입니다.")'));
    for (const secret of ['샘플 작성자', '3반 17번', '원본 비공개 문구']) {
      assert.equal(await evaluate(text('#public-list') + '.includes(' + JSON.stringify(secret) + ')'), false);
    }

    await click('#teacher-entry');
    await waitFor('document.querySelectorAll("#admin-list details").length === 1');
    await click('#admin-list details summary');
    await click('#admin-list details button[value="rejected"]');
    await waitFor(text('[data-status="rejected"] span') + ' === "1"');
    await click('#manage-students');
    await waitFor(text('#accounts-list') + '.includes("샘플 작성자")');
    await click(first + ' .moderation-actions .button-danger');
    await waitFor(text(first + ' .badge') + ' === "이용 제한"');
    await click('#logout-button');
    await waitFor('document.querySelector("#admin-view").hidden && document.querySelector("#admin-list").childElementCount === 0');

    await studentLogin();
    await waitFor(text('#profile-state') + '.includes("이용 제한") && ' + text('#mine-list') + '.includes("반려")');
    assert.ok(await evaluate(text('#mine-list') + '.includes("수정한 샘플 답변입니다.")'));
    assert.ok(await evaluate(boardClosed + ' && document.querySelector("#student-ask").hidden'));
    await studentLogout();
    assert.equal(await evaluate(text('#public-list') + '.includes("합성 테스트 질문")'), false);
    assert.deepEqual(exceptions, []);
    assert.deepEqual(external, []);
    t.diagnostic('Guest sign-in at 320/390/768/1440 px, approval gates, board search, logout and page restore, own history and PDF');
    t.diagnostic('No external HTTP requests or uncaught client errors');
  } finally {
    browser.kill();
    await browserExit.catch(() => {});
    server.close();
    const subpath = relative(tmpdir(), temp);
    if (subpath.startsWith('hermes-browser-') && !isAbsolute(subpath)) {
      await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }
});
