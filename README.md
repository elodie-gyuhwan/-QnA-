# HERMES

**Student–Teacher Q&A System**

*Beyond Questions, Towards Understanding.*

안성고등학교 공통영어 질의응답 게시판입니다. 학생은 Google로 로그인해 학적 정보를 등록하고 교사 승인을 받으면 게시판을 열람·검색하고 질문과 PDF를 제출할 수 있습니다. 등록한 질문과 처리 상태는 학생 메뉴에서 확인합니다. 교사는 기존 관리자 계정으로 로그인합니다.

## 로컬 미리보기

저장소 폴더에서 Node.js 22 이상으로 실행한 뒤 [HERMES 미리보기](http://127.0.0.1:4173/)를 엽니다. 다른 포트를 쓰려면 마지막 인수로 지정합니다.

```powershell
node scripts/preview.mjs
```

1. `Google로 로그인`을 누르면 샘플 학생으로 접속합니다. 실제 Google 로그인과 운영 Supabase는 호출하지 않습니다.
2. 샘플 학적 정보를 등록하고 학생 메뉴에서 로그아웃합니다.
3. 교사 이메일 `teacher@example.test`와 비밀번호 `hermes-preview`로 로그인한 뒤 **학생 계정**에서 샘플 학생을 승인합니다.
4. 교사 로그아웃 후 샘플 학생으로 다시 들어가 질문 등록, PDF 첨부, 나의 질문을 확인합니다. 교사 화면으로 돌아오면 학생별 질문 이력과 공개 내용 검토를 확인할 수 있습니다.

샘플 기록은 현재 페이지의 메모리에서 관리되며 페이지를 새로 열면 초기화됩니다.

## Supabase 마이그레이션과 Google Cloud 설정

[운영 설정 가이드](supabase/SETUP.md)에 기존 데이터베이스 점검, Google Cloud·Supabase Dashboard 설정, 기존 승인 자료의 공개 사본 검토, 권한 전환 순서를 정리했습니다. 운영 프로젝트에는 최종 승인 후 적용합니다.

## 회귀 및 권한 테스트

로컬 브라우저에서 로그인·승인대기 화면, 승인된 게시판과 검색, 열람 중 이용 제한, 로그아웃, 학생 질문 이력, 교사 승인·반려·답변 및 PDF 다운로드를 검증합니다.

```powershell
node --test tests/api.test.mjs
node --test tests/browser.test.mjs
```

첫 명령은 Supabase 클라이언트 호출을 모의 객체로 검증합니다. 두 번째 명령은 로컬 샘플 서버와 Chrome, Chromium 또는 Edge를 사용합니다. 실행 파일을 찾지 못하면 `CHROME_BIN` 환경 변수에 경로를 지정합니다.

PostgreSQL 권한 테스트는 PGlite 0.3.14에서 합성 데이터로 SQL 마이그레이션과 롤백을 실행합니다. 내려받은 시험용 PGlite 패키지의 `dist/index.js` 절대 경로를 지정합니다.

```powershell
$env:HERMES_PGLITE = 'C:\path\to\pglite\dist\index.js'
node --test tests/permissions.test.mjs
```

네이티브 PostgreSQL과 PostgREST 바이너리를 지정하면 테스트가 루프백에서 임시 데이터베이스를 시작하고 역할별 HTTP 응답을 검증합니다. 운영 토큰이나 데이터는 사용하지 않습니다.

```powershell
$env:HERMES_PG_BIN = 'C:\path\to\pgsql\bin'
$env:HERMES_POSTGREST = 'C:\path\to\postgrest.exe'
node --test tests/rest.test.mjs
```

Windows에서 PostgreSQL이 한글 경로의 UTF-8 초기화를 거부하면, 바이너리 경로와 `HERMES_REST_TEMP`에 영문 경로를 지정합니다.

## 코드 구조

- `index.html`과 `styles.css`가 GitHub Pages에서 학생·교사 화면을 제공합니다.
- `js/app.mjs`와 `js/student.mjs`가 인증, 화면 전환, 프로필과 질문 이력을 연결합니다.
- `js/view.mjs`가 공개·비공개 질문 목록과 교사 관리 화면을 렌더링합니다.
- `js/api.mjs`가 Supabase Auth·데이터·Storage 접근을 담당하며, `js/preview-api.mjs`에는 로컬 샘플 데이터가 있습니다.
- `supabase/migrations/`에는 운영자가 별도로 검토·적용할 SQL이 있습니다.

## 브랜드 자산

첨부된 부엉이·말풍선 이미지를 시각 참고 자료로 사용해 기본 제공 ImageGen으로 HERMES 마스코트를 만들었습니다. `assets/hermes-owl.png`는 메인 화면, `assets/hermes-icon.png`는 로고와 파비콘에 사용합니다.

<details>
<summary>ImageGen 생성 프롬프트</summary>

Create a single original mascot brand mark for HERMES, a Korean school student–teacher Q&A platform in an educational family of owl marks. Use the attached owl mark as a stylistic reference for the round alert eyes, navy strokes and small muted gold dialogue accent. Draw a friendly, scholarly, front-facing owl with two sculpted angular ears, large round eyes with tiny catchlights, a small brass-gold triangular beak, and a confident navy outline. The body should be a tidy circular silhouette with a pale periwinkle/ivory face and interior fill. Make one large ivory speech bubble with navy outline and three small navy typing dots an integrated part of the lower right silhouette, backed by one smaller muted brass speech bubble. Flat high-precision emblem, crisp bold strokes, generous negative space, tightly controlled colors #172b50, #edf2fc, ivory, #b38a41. Icon only. Transparent canvas all around. Center the entire emblem, filling 84% of a square. No lettering, additional flourishes, shadows, texture, gradients, 3D, borders or background motifs. Clear at tiny favicon scale as well as website hero scale.

</details>

Developed by 최규환T
