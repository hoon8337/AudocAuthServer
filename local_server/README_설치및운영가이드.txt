====================================================================
  오독인증서버 (AuDoc Auth Server) 설치 및 모바일/PC 운영 가이드
====================================================================

1. 핵심 구조 (기존 오독 · 오독포탈 · 오독캠프로 100% 무중단 호환)
   - SQLite DB로 사용자 · 그룹 · 주기업/하위기업 · 감사로그를 체계적으로 관리합니다.
   - 변경 시 기존 구글 드라이브 password.csv (14컬럼, CP949/UTF-8, PBKDF2 해시)와
     자동 동기화되므로 기존 오독(PC), 오독포탈, 오독캠프로를 수정 없이 바로 유지합니다.
   - 향후 3개 앱을 REST API(/api/v1/auth/login)로 전환할 수 있는 통합 API도 내장했습니다.

2. PC에서 바로 실행하기 (Windows)
   1) 압축을 해제한 폴더에서 `start_server.bat` 더블클릭
   2) PC 브라우저에서 자동으로 http://127.0.0.1:8700 이 열립니다.
   3) [CSV 동기화] 탭에서 기존 `password.csv`를 불러오면 사용자·주기업·하위기업이 자동 구성됩니다.
   4) 로컬 동기화 경로(`G:\내 드라이브\11.PassWord\password.csv`)가 존재하면
      수정할 때마다 기존 파일은 `_auth_server_backup/`에 자동 백업 후 즉시 반영됩니다.

3. 스마트폰(안드로이드 · 아이폰)에서 사용하기
   [방법 A - 사무실/집 같은 Wi-Fi]
   - `start_server.bat` 창에 표시되는 `http://192.168.x.x:8700` 주소를 스마트폰 브라우저에 입력
   - 모바일 브라우저 메뉴 -> [홈 화면에 추가]를 누르면 앱 아이콘으로 바로 실행됩니다.

   [방법 B - 외부 LTE/5G 어디서나 무료 접속 (추천: Google Apps Script)]
   1) https://script.google.com 에서 새 프로젝트 생성
   2) `gas_bridge/Code.gs` 내용을 Code.gs에 붙여넣기
   3) 파일 추가(+) -> HTML -> 이름 `AdminUI` 생성 후 `static/index.html` 내용 붙여넣기
   4) [배포] -> [새 배포] -> 유형: 웹 앱 -> 실행 주체: 나 / 액세스: 본인(또는 지정 관리자)
   5) 발급된 `https://script.google.com/macros/s/.../exec` 주소를 스마트폰 홈 화면에 추가!
      (PC가 꺼져 있어도 구글 드라이브 `password.csv`를 스마트폰으로 즉시 관리할 수 있습니다.)

4. 통합 REST API 엔드포인트 (오독 · 포탈 · 캠프로 연동용)
   - POST /api/v1/auth/login       : 통합 로그인 검증 (audoc_pc / audoc_portal / campro)
   - GET  /api/v1/users            : 사용자 목록 조회
   - POST /api/v1/users            : 사용자 등록 (PBKDF2-HMAC-SHA256 자동 해시)
   - PUT  /api/v1/users/{id}       : 사용자 수정 / 정지·차단 해제
   - DELETE /api/v1/users/{id}     : 사용자 삭제
   - GET/POST /api/v1/groups       : 그룹 관리 및 일괄 정책 적용
   - GET/POST /api/v1/companies    : 주기업 / 하위기업 계층 관리
   - POST /api/v1/csv/import       : password.csv 가져오기
   - GET  /api/v1/csv/export       : password.csv (CP949/UTF-8) 내보내기
   - POST /api/v1/csv/sync-local   : G:\내 드라이브\11.PassWord\password.csv 즉시 동기화

5. 구글 캘린더 주기업 편집권한 자동 부여·회수 설정 (필수 1회)
   1) Google Apps Script 편집기에서 `gas_bridge/Code.gs`와 `gas_bridge/AdminUI.html`을 최신 내용으로 붙여넣기
   2) 좌측 메뉴 [서비스 (+)] 클릭 -> `Google Calendar API` (식별자: Calendar, v3) 선택 -> [추가]
   3) [배포] -> [배포 관리] -> 연필 아이콘(수정) -> 새 버전으로 [배포] (캘린더 권한 승인 팝업 허용)
   4) 이후 관리 콘솔(PC/모바일)이나 로터스봇에서 이메일(@) 계정과 주기업을 등록·수정·정지·삭제하면
      해당 주기업 구글 캘린더의 편집(writer) 권한이 자동으로 부여되거나 회수됩니다.
   5) [주기업 · 하위기업] 탭에서 주기업별 연결 캘린더를 확인·변경하거나 '지금 권한 동기화'를 실행할 수 있습니다.

6. 앱 화면 버전 표기 및 원클릭 업데이트 기능 (v4.3.0)
   - 좌측 사이드바 및 상단 헤더에 현재 버전 배지(v4.3.0)가 표시되며, 클릭 시 최신 버전을 확인하고 바로 업데이트할 수 있습니다.
   - GAS 웹앱 / 스마트폰 앱: 새 버전 감지 시 상단 알림 배너가 표시되며, '지금 바로 업데이트' 클릭 시 캐시를 초기화하고 최신 화면으로 전환합니다.
   - 로컬 PC 서버(start_server.bat): 'PC 서버 자동 업데이트' 클릭 시 13.AuDoc_Auth_Server의 최신 AuDoc_Auth_Server.zip을 자동 다운로드해 audoc_auth.db는 보존한 채 소스만 패치 후 자동 재시작합니다.


[v4.3.0 추가 기능 — 주기업 캘린더 계정별 권한 컨트롤]
- 사용자 등록/수정 모달 및 [주기업 · 하위기업] → '이 주기업에 배정된 계정' 목록에서
  이메일 계정별로 '편집(writer)' / '보기전용(reader)' / '권한없음(none)'을 개별 지정할 수 있습니다.
- 변경 즉시 auth_meta.json에 저장되고 Google Calendar API(ACL)로 자동 동기화됩니다.
