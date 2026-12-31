====================================================================
  오독인증서버 v4.3.0 — 오독포탈 동일 방식 자동 업데이트 설정 가이드
====================================================================

[구성 요소]
1. 웹/모바일(PWA): index.html, manifest.json, sw.js, version.json
2. Windows PC 앱(.exe): pc_app/AuDoc_Auth_Server_App.py, pc_app/patch_manifest.json
3. 자동 빌드 워크플로우: .github/workflows/build_exe.yml
4. GAS 클라우드 백엔드: gas_bridge/Code.gs, gas_bridge/AdminUI.html

[최초 1회 설정 방법 (3분)]
1) GitHub 새 저장소 생성 (예: hoon8337/AudocAuthServer)
   - 이 압축 파일의 모든 내용(.github 폴더 포함)을 저장소 루트에 업로드·커밋합니다.
   - Settings -> Pages -> Branch: main / root 저장 (PWA 자동 배포 활성화)
   - Settings -> Secrets and variables -> Actions -> New repository secret 2개 등록:
     * GAS_AUTH_EXEC_URL : 오독인증서버 GAS 웹앱 .../exec 주소
     * PATCH_WEBHOOK_SECRET : GAS 스크립트 속성에 설정한 시크릿 키 (미설정 시 LOTUSBOT_SECRET_CHANGE_ME)

2) Google Apps Script (오독인증서버) 업데이트
   - gas_bridge/Code.gs 와 gas_bridge/AdminUI.html 을 최신 내용으로 붙여넣기
   - 좌측 [서비스(+)] -> Google Calendar API (v3) 추가
   - [배포] -> [배포 관리] -> 수정 -> 새 버전으로 배포

3) 이후 무중단 자동 업데이트 흐름
   - GitHub에 코드와 버전(version.json, pc_app/patch_manifest.json)만 올려 커밋하면:
     ① GitHub Pages 웹/모바일 PWA 자동 갱신
     ② GitHub Actions가 Windows용 AuDoc_Auth_Server_vX.Y.Z.exe 자동 빌드 & Releases 등록
     ③ GAS syncPatchFromRelease 웹훅으로 13.AuDoc_Auth_Server 폴더에 .exe 및 patch_manifest.json 자동 동기화
     ④ PC 앱 및 웹 화면 상단의 버전 배지에서 '지금 바로 업데이트' 클릭 시 자동 패치 완료!


[v4.3.0 추가 기능 — 주기업 캘린더 계정별 권한 컨트롤]
- 사용자 등록/수정 모달 및 [주기업 · 하위기업] → '이 주기업에 배정된 계정' 목록에서
  이메일 계정별로 '편집(writer)' / '보기전용(reader)' / '권한없음(none)'을 개별 지정할 수 있습니다.
- 변경 즉시 auth_meta.json에 저장되고 Google Calendar API(ACL)로 자동 동기화됩니다.
