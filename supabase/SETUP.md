# HERMES 학생 인증 운영 설정

Google OAuth는 학생의 계정 소유를 확인합니다. 교사는 제출된 학적 정보를 학교 명부와 대조해 실제 재학 여부를 확인하고 이용을 승인합니다. 실제 환경에 적용하기 전 격리된 Supabase 프로젝트에서 합성 학생·교사 계정으로 이 절차를 검증하세요.

## 질문 게시판 접근 제한 반영

이 작업은 기존 학생 인증 전환(`20261202090100`) 위에 적용합니다. 운영 DB 변경과 GitHub Pages 반영은 최종 승인 후 같은 작업 창에서 진행합니다.

1. SQL Editor에서 [운영 사전·사후 점검](operations/audit-question-board.sql)을 실행합니다. Data API의 노출 스키마와 Edge Functions도 확인합니다. 원본·프로필·PDF를 반환하는 추가 뷰, 함수, Realtime 발행이 있다면 먼저 접근 조건을 점검합니다. 조회 경로를 확인하기 전에는 운영 마이그레이션을 실행하지 않습니다.
2. 질문, 학생 프로필, 해당 Auth 사용자·아이덴티티, 스토리지 정책·메타데이터와 현재 조회 권한의 백업을 접근 제한 위치에 저장합니다. PDF 객체가 있으면 파일 본문도 별도 다운로드합니다. 배포 직전 변경이 있었다면 백업을 갱신하고 점검 SQL의 행 수와 해시를 기록합니다. [Supabase 백업과 복원](https://supabase.com/docs/guides/platform/migrating-within-supabase/backup-restore)
3. [게시판 접근 제한 SQL](migrations/20261203090000_gate_question_board.sql)을 이전 마이그레이션과 같은 소유 역할로 실행하고 점검 SQL을 다시 실행합니다. `anon`의 뷰 권한과 `PUBLIC`의 SELECT 권한이 모두 없어야 하며, 게시판 뷰에는 현재 계정이 열람 가능한지 확인하는 조건이 있어야 합니다. 비교 중에 데이터 쓰기가 없다면 기존 질문, 학생 프로필 및 첨부 메타데이터의 행 수와 해시는 동일해야 합니다.
4. 준비한 GitHub Pages 버전을 배포합니다. 비로그인 상태에서는 로그인 화면만 열려야 합니다. 승인대기·이용 제한 학생은 게시판을 열 수 없으며, 자기 질문을 계속 볼 수 있어야 합니다. 승인 학생과 기존 교사 비밀번호 세션으로 검색하고, 이용 제한 또는 로그아웃 후 이전 토큰으로 질문을 조회할 수 없는지 확인합니다. REST에서 `anon`은 `401` 또는 `403`, 열람 자격이 없는 `authenticated` 세션의 뷰 조회는 빈 배열을 반환합니다.
5. 되돌리려면 사용자의 별도 승인을 받고 [게시판 롤백 SQL](operations/rollback-question-board.sql)과 이전 Pages 버전을 같은 작업 창에서 반영합니다. 이 롤백은 검토된 사본의 익명 열람과 기존 세션 정책을 복원합니다. 질문·프로필·첨부 데이터가 생성된 이후에도 사용할 수 있습니다.

승인 상태는 조회 시마다 DB에서 평가합니다. 로그아웃된 토큰은 해당 `auth.sessions` 행이 제거된 뒤 사용할 수 없습니다. 화면은 로그아웃 시 데이터를 즉시 지우고, 탭 복귀 및 열린 화면의 5초 간격 상태 확인에서 권한 변경을 반영합니다. [Supabase 세션](https://supabase.com/docs/guides/auth/sessions)

## 1. 기존 Supabase 설정 확인

1. Dashboard에서 현재 운영 사이트가 사용하는 프로젝트를 확인합니다. 기존 교사 계정의 Auth UID가 `js/supabase-config.mjs`와 일치하는지, 이메일·비밀번호 로그인이 동작하는지 확인합니다. 비밀번호로 로그인한 JWT의 서명된 `amr`에 `password`가 있어야 교사 작업이 허용됩니다. JWT 본문, 이메일, UID가 들어 있는 운영 계정 목록은 공유하지 마세요. [Supabase JWT 필드](https://supabase.com/docs/guides/auth/jwt-fields)
2. SQL Editor에서 [점검용 SQL](legacy-publication-review.sql)의 첫 네 `SELECT`만 실행합니다. 기존 `questions`의 `id`, `author_name`, `title`, `body`, `answer`, `created_at`, `answered_at`, `status`, `pdf_path`와 정책, 버킷 설정을 확인합니다. `questions`를 참조하는 기존 뷰·함수·그랜트·트리거와 다른 서비스의 의존성도 검토합니다. 특히 별도 뷰나 함수가 원본 질문이나 첨부 경로를 공개하는지 확인합니다. 쿼리 결과와 검토용 자료는 운영 권한 안에서 다룹니다.
3. 적용 전에 기존 정책·스키마·데이터 백업과 복구 방법을 확인합니다. 전환 SQL은 `questions`의 기존 RLS 정책을 교체하고, `question-pdfs`에는 기존 스토리지 허용 정책을 덮는 제한 정책을 추가합니다. 다른 버킷의 정책 적용 범위는 유지합니다. [Supabase RLS](https://supabase.com/docs/guides/database/postgres/row-level-security) · [Storage 접근 제어](https://supabase.com/docs/guides/storage/security/access-control)

## 2. Google Cloud Console

1. Google Cloud 프로젝트의 **Google Auth Platform**에서 **Branding**을 설정합니다. 앱 이름은 `HERMES`, 연락처는 실제 운영 담당자의 주소를 사용합니다.
2. **Audience**에서 이용 계정 범위를 선택합니다. 학교의 Google Workspace 계정만 쓰고 사용할 조직이 준비돼 있으면 **Internal**을 검토합니다. 개인 Gmail이나 외부 조직 계정을 허용하려면 **External**을 선택하고 테스트 단계에서 테스트 사용자에 계정을 추가합니다. 공개 전 학교 계정의 외부 앱 허용 여부와 Google에 표시된 검증·게시 요건을 확인합니다. [Google OAuth 동의 화면](https://developers.google.com/workspace/guides/configure-oauth-consent)
3. **Data Access**에서 `openid`, `userinfo.email`, `userinfo.profile`을 확인합니다. 학교·학번·반 정보는 HERMES에서 직접 받습니다.
4. **Clients → Create client**에서 **Web application**을 선택합니다. **Authorized JavaScript origins**에는 GitHub Pages에서 실제 사용하는 출처를 경로 없이 넣습니다. 기본 Pages 주소를 사용한다면 예시는 `https://elodie-gyuhwan.github.io`입니다.
5. **Authorized redirect URIs**에는 Supabase Dashboard의 Google 제공자 화면에 표시된 콜백 주소를 그대로 넣습니다. 이 프로젝트의 기본 주소는 `https://nawkmncljvuzjeijlzmo.supabase.co/auth/v1/callback`입니다. 커스텀 Auth 도메인이 있으면 Dashboard 값으로 대체합니다. [Supabase Google 설정](https://supabase.com/docs/guides/auth/social-sign-in/auth-google)

## 3. Supabase Auth 설정

1. **Authentication → Sign In / Providers → Google**을 열고 Google 웹 클라이언트의 **Client ID**와 **Client Secret**을 입력해 저장합니다. Secret은 Supabase Dashboard에만 보관합니다. 이메일·비밀번호 제공자는 기존 교사 로그인에 필요합니다.
2. **Authentication → URL Configuration**의 **Redirect URLs**에 실제 HERMES 페이지 주소를 경로와 끝 슬래시까지 정확히 입력합니다. 기본 Pages 주소라면 예시는 `https://elodie-gyuhwan.github.io/-QnA-/`입니다. 사이트 주소는 GitHub Pages 설정에서 확인한 값으로 바꿉니다. 프로젝트를 HERMES만 쓰는 경우 **Site URL**도 실제 HERMES 기본 URL과 맞춥니다. 다른 서비스가 같은 프로젝트를 쓰면 기존 Site URL의 영향 범위를 먼저 확인합니다. [Supabase 리디렉션 설정](https://supabase.com/docs/guides/auth/redirect-urls)
3. 브라우저 로컬 미리보기는 순환 주소에서 샘플 로그인만 실행합니다. 실제 Google OAuth는 별도로 승인된 테스트 URL과 격리된 프로젝트에서 확인합니다. 운영 학생과 새 질문을 테스트 데이터로 만들 필요가 없습니다.

## 4. 기존 학생 인증 초기 전환 기록

운영 적용은 최종 승인 후 수행합니다. 테스트 프로젝트에서 두 SQL을 동일 순서로 검증하고 운영 환경에 적용할 버전과 백업을 확인합니다.

1. [검토 준비 마이그레이션](migrations/20261202090000_stage_legacy_privacy_review.sql)을 SQL Editor의 `postgres` 권한으로 실행합니다. 이 단계는 관리용 검토 테이블만 만들며 기존 사이트 동작에는 영향이 없습니다.
2. [공개 글 검토 SQL](legacy-publication-review.sql)의 두 번째 부분으로 승인된 기존 글을 열어 제목, 본문, 답변의 개인정보를 검토합니다. 각 글의 공개용 사본을 검토 테이블에 등록합니다. 안전한 부분은 유지하고, 실명·학번·이메일·연락처가 들어 있으면 공개 사본에서 삭제합니다. 답변에도 동일하게 적용합니다. 원본 행은 수정할 필요가 없습니다. 검토 테이블에는 공개 사본과 원본 내용의 변경 확인용 해시를 저장합니다.
3. 같은 파일 마지막 조회에서 누락된 글이 없는지 확인합니다. 검토 이후 승인 글이 새로 생기거나 제목·본문·답변이 바뀌면 두 번째 마이그레이션은 중단됩니다. 해당 글을 다시 검토한 뒤 재시도합니다.
4. [권한 전환 마이그레이션](migrations/20261202090100_student_access.sql)과 새 정적 사이트의 공개를 같은 작업 창에서 진행합니다. 기존 프런트엔드는 원본 테이블을 조회하므로 권한 전환 뒤 새 버전이 반영되기 전까지 공개 목록이 잠시 표시되지 않을 수 있습니다. 트랜잭션이 성공하면 기존 질문의 원본 작성자·질문·답변·첨부와 상태는 보존되고, 과거 질문의 `author_uid`는 비어 있습니다. 공개 게시판에는 검토된 승인 글이 계속 표시됩니다.
5. 승인된 격리 환경에서 비로그인 공개 조회, 실제 Google 리디렉션과 새로고침 후 로그인 복원, 학생 프로필 등록, 교사 승인·제한, 작성자 이력, PDF 저장과 서명 링크를 확인합니다. 기존 교사 계정에는 같은 이메일·비밀번호를 사용합니다. 운영에서 확인이 필요하면 테스트 데이터 작성 대신 승인된 범위에서 설정과 기존 공개 페이지를 조회합니다.

### 호스팅 프로젝트의 Storage 권한 확인

운영 SQL Editor의 `postgres`로 [Storage 권한 점검](operations/check-storage-policy-capability.sql)을 실행합니다. `storage_policy_ddl_ok`, `storage_table_access_ok`, `storage_rls_enabled`가 모두 `true`여야 합니다. 호스팅에서는 `supautils.policy_grants`로 정책 생성·수정·삭제 권한을 위임하므로 `storage_owner_access`가 `false`여도 실행 조건을 충족할 수 있습니다. [Supabase 호스팅 권한](https://supabase.com/kb/troubleshooting/revoking-privileges-on-storage-pg_cron-vault-and-extension-objects-has-no-effect-916576) · [Supautils의 정책 권한 위임](https://github.com/supabase/supautils#manage-policies)

Dashboard **Storage → Files → Policies**에서 정책 목록과 추가·수정·삭제 메뉴를 확인할 수 있습니다. 이 화면의 새 정책 양식은 `PERMISSIVE` 정책을 만듭니다. HERMES의 `RESTRICTIVE` 정책은 기존의 익명 업로드 정책에 대해서도 차단을 적용해야 하므로 SQL Editor에서 4-D와 함께 적용합니다. [Supabase Storage 가이드](https://supabase.com/docs/guides/storage/quickstart#add-security-rules) · [Storage 정책 생성 양식 소스](https://github.com/supabase/supabase/blob/master/apps/studio/components/interfaces/Storage/StoragePolicies/StoragePolicies.utils.ts)

`question-pdfs`는 비공개이고, 허용 MIME은 `application/pdf`, 최대 크기는 5 MiB 이하여야 합니다. 4-D와 롤백은 이 설정을 검증합니다. 설정을 바꿔야 하는 환경에서는 Dashboard의 **Storage → Buckets → question-pdfs → Edit bucket**에서 수정하고, 새 설정 기준으로 전환 직전 백업을 다시 캡처합니다. [Supabase 버킷 크기 제한](https://supabase.com/kb/troubleshooting/upload-file-size-restrictions-Y4wQLT)

### 무료 프로젝트의 운영 전환과 복구

이번 운영 전환의 기준은 질문 4건, 승인 2건, 검토 사본 2건, 첨부 0건입니다. 무료 요금제에서는 자동 백업과 PITR을 사용할 수 없으므로 전환 직전 논리 백업을 보관합니다. [Supabase 무료 요금제 백업](https://supabase.com/kb/faqs/platform/free-plan-backups)

1. 4-C가 0행이면 SQL Editor의 `postgres`로 [전환 직전 캡처](operations/capture-cutover.sql)를 실행합니다. `ready = true`인 한 행을 CSV로 원본 그대로 내보내 접근이 제한된 Git 저장소 외부 폴더에 저장합니다. `private_snapshot_base64`에는 질문 원본과 검토 사본이 들어 있으므로 CSV와 복구 SQL을 채팅, 공유 쿼리, Git에 넣지 않습니다.
2. `node scripts/prepare-cutover.mjs "<전환 직전 캡처 CSV의 절대 경로>"`로 같은 비공개 폴더에 `cutover-private.sql`과 `rollback-private.sql`을 준비합니다. 두 파일은 시작할 때 Storage 정책 실행 권한을 점검합니다. 전환 파일은 원본 질문·공개 사본·정책과 권한의 해시를 잠금 안에서 대조하고, 공개 뷰와 개인정보 접근 권한 및 새 PDF 정책 6개를 확인한 뒤 커밋합니다. 원본 질문이나 운영 설정이 캡처 후 바뀌면 트랜잭션이 실패하므로 최신 캡처를 새 폴더로 내보냅니다.
3. 프로젝트 전체 복구가 필요할 때를 대비해 Supabase CLI로 역할·스키마·데이터를 내보내고, 관리 스키마의 사용자 정의 정책과 Auth 설정도 문서에 따라 확보합니다. 이 전체 백업의 복원과 구 버전 사이트 동작을 별도 Supabase 프로젝트에서 검증합니다. 파일 본문은 Storage에서 별도로 백업합니다. [Supabase CLI 백업 및 복원](https://supabase.com/docs/guides/platform/migrating-within-supabase/backup-restore)
4. 승인된 작업 창에서 `cutover-private.sql` 전체를 실행하고, [전환 후 점검](operations/verify-cutover.sql)의 원본·공개 사본 해시와 건수를 캡처와 비교합니다. 그다음 준비한 커밋을 Pages 게시 브랜치에 반영하고 Actions 배포 성공과 실제 페이지를 확인합니다.
5. 전환 SQL이 커밋 전에 실패하면 트랜잭션을 종료한 뒤 기존 테이블과 검토 사본이 남아 있는지 확인합니다. 커밋 후 즉시 되돌려야 하면, 원본과 공개 사본이 그대로이고 학생 프로필 및 PDF가 생기기 전일 때 `rollback-private.sql`을 사용합니다. 잠금 안에서 기존 Storage 정책과 버킷 설정을 백업과 대조하고 질문의 정책·권한·기본값과 검토 사본을 복구합니다. 롤백 중에도 `question-pdfs`를 비공개로 유지하며, 복구 후 해당 버킷에 대한 업로드·수정·삭제는 닫고 교사 비밀번호 세션의 열람만 허용합니다. 신규 데이터나 수정이 감지되면 복구 SQL이 중단되므로 먼저 해당 데이터를 보존하고 복구 범위를 결정합니다.
6. Pages까지 갱신됐다면 전환 전 사이트 커밋도 같은 작업 창에서 복원합니다. 이전 사이트에서는 본문 질문 등록을 재개할 수 있습니다. 첨부 제출을 다시 열 때는 롤백 직후의 정책까지 새로 캡처하고 4-D를 실행합니다. 4-D는 승인 학생의 정책이 적용되는 같은 트랜잭션에서 롤백 중에 추가한 PDF 제한을 제거합니다.

## 권한과 데이터 범위

| 역할 | 질문 게시판 | 학생·질문 데이터 | 제출과 PDF |
| --- | --- | --- | --- |
| 비로그인 | 접근 불가 | 접근 불가 | 등록·업로드 불가 |
| 미등록·승인대기 학생 | 접근 불가 | 본인 프로필과 기존 질문만 | 새 질문·업로드 불가 |
| 승인 학생 | 열람 가능 | 본인 프로필과 질문·답변만 | 등록 가능, 본인 경로로 PDF 업로드 |
| 이용 제한 학생 | 접근 불가 | 기존 본인 프로필과 질문·답변 | 새 질문·업로드 불가 |
| 기존 교사 계정 | 열람 가능 | 학생 학적 정보와 전체 질문, 학생별 이력 | 승인·제한·답변 관리, 서명된 PDF 다운로드 |

- `auth.uid()`가 프로필 키와 새 질문의 작성자 키를 지정합니다. 학생 클라이언트에는 키·상태 수정 권한을 주지 않습니다. 교사 권한은 계정 UID와 비밀번호 인증 기록으로 확인합니다. 기존 계정에 Google 계정이 연결되더라도 OAuth 세션에 교사 권한을 부여하지 않습니다. [Supabase 인증 방식 클레임](https://supabase.com/docs/guides/auth/jwt-fields)
- 공개 뷰는 승인된 공개용 제목·본문·답변과 목록에 필요한 메타데이터만 반환합니다. 학생 프로필, 이메일, 작성자 UID, 과거 필명, PDF 경로는 원본 질문과 분리됩니다. 교사는 작성자의 현재 학적 정보를 봅니다. 학적 정보가 바뀐 승인 학생은 재승인이 필요하며 제한 상태는 유지됩니다.
- `question-pdfs`는 비공개이며 새 업로드는 승인된 학생 본인의 UID 아래에만 저장됩니다. 기존 PDF의 경로는 유지됩니다. 파일을 먼저 올린 뒤 질문 저장이 실패하면 연결되지 않은 업로드가 남을 수 있습니다. 필요한 경우 SQL로 파일을 직접 삭제하지 않고 승인된 Storage 관리 절차에서 정리합니다. [Supabase Storage 소유권](https://supabase.com/docs/guides/storage/security/ownership)
