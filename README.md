# 오독인증서버 (AuDoc Auth Server) v4.6.4

오독포탈(`AudocPortal`)·캠프로(`DriveCam Pro`)와 동일한 **GitHub 단일 저장소 + 자동 빌드 + `G:\내 드라이브\10.Program\13.AuDoc_Auth_Server` 최종 설치파일 일원 관리** 구조입니다.

## 최종 설치·운영 흐름

1. **소스 통합 관리 (GitHub `hoon8337/AudocAuthServer`)**
   - PWA(`index.html`, `manifest.json`, `sw.js`, `icons/`, `version.json`), PC 실행기(`pc_app/`), GAS 백엔드(`gas_bridge/`), 로컬 FastAPI 서버(`local_server/`) 전체를 한 저장소에서 버전 관리합니다.
2. **PC (`.exe`) 자동 빌드 및 `10.Program > 13.AuDoc_Auth_Server` 자동 동기화**
   - `main` 브랜치 푸시 시 GitHub Actions(`.github/workflows/build_exe.yml`)가 `AuDoc_Auth_Server_v4.6.4.exe`를 자동 빌드 → GitHub Releases 배포 → GAS 웹훅(`syncPatchFromRelease`)으로 **`G:\내 드라이브\10.Program\13.AuDoc_Auth_Server`**에 최신 `.exe`와 `patch_manifest.json`을 자동 동기화합니다(구버전 `.exe` 자동 정리).
   - PC 사용자는 `G:\내 드라이브\10.Program\13.AuDoc_Auth_Server`의 `.exe`를 바로 실행하고, 이후부터는 앱 내 `[업데이트 확인]`으로 GitHub Releases CDN(폴백: `10.Program > 13.AuDoc_Auth_Server` GAS 청크)에서 무중단 자가 교체합니다.
3. **핸드폰 바로 설치 (Android APK & PWA)**
   - **APK 설치**: `G:\내 드라이브\10.Program\13.AuDoc_Auth_Server`의 최신 `AuDoc_Auth_Server_v*.apk` (`com.audoc.authsv`)를 핸드폰에서 바로 설치합니다.
   - **PWA 설치**: `https://hoon8337.github.io/AudocAuthServer/` 또는 `오독인증서버_모바일바로가기.html`에서 **[홈 화면에 추가]**로 앱처럼 바로 설치합니다.
4. **GAS 백엔드(`gas_bridge/Code.gs`) 업데이트 (변경 시에만 수동)**
   - `gas_bridge/Code.gs`와 `gas_bridge/AdminUI.html`을 Apps Script 편집기에 붙여넣고 `배포 → 배포 관리 → 수정 → 버전: 새 버전 → 배포`를 클릭합니다(기존 `.../exec` URL 유지).
   - **이번 v4.6.4에서는 `10.Program > 13.AuDoc_Auth_Server` 자동 동기화가 반영되었으므로 1회 배포가 필요합니다.**
