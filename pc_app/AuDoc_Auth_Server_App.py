"""
오독인증서버 (AuDoc Auth Server) - Windows PC 전용 하이브리드 실행기 (pywebview)
- v5.0.0: 로그인/접속 안정성 강화 (WebView2 영구 세션 저장소, GAS 자동 재시도, 헬스체크)
- 오독포탈(AuDoc_Drive_Portal.py)과 동일한 자동 업데이트(GitHub Releases CDN 우선 + GAS 청크 폴백 + CP949 CRLF 자가 교체) 지원
"""

from __future__ import annotations

import base64
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
import webbrowser
from pathlib import Path

try:
    import webview
except Exception:
    webview = None

APP_VERSION = "5.0.2"
APP_TITLE = f"오독인증서버 v{APP_VERSION} (AuDoc Auth Server)"
PWA_URL = os.environ.get(
    "AUDOC_AUTH_PWA_URL",
    "https://hoon8337.github.io/AudocAuthServer/",
)
GAS_EXEC_URL = os.environ.get(
    "AUDOC_AUTH_GAS_URL",
    "https://script.google.com/macros/s/AKfycbz74u4FyfmkkqxtWwmrdr2qPMoHWi_hyZTpydBv3A2Q2CVSZYksgPciFvTg7-1Y4yfZ/exec",
)


def _post_gas(payload: dict, timeout: int = 25, retries: int = 2) -> dict:
    last_err: Exception | None = None
    data_bytes = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    for attempt in range(1, max(1, retries) + 1):
        try:
            req = urllib.request.Request(
                GAS_EXEC_URL,
                data=data_bytes,
                headers={
                    "Content-Type": "text/plain;charset=utf-8",
                    "User-Agent": f"AuDocAuthServer/{APP_VERSION}",
                },
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except Exception as exc:
            last_err = exc
            if attempt < retries:
                time.sleep(0.8 * attempt)
    raise last_err if last_err else RuntimeError("GAS 요청 실패")


class AuthAppNativeApi:
    """pywebview JS API (주의: self._window 언더스코어 접두사 유지로 직렬화 순환 참조 방지)."""

    def __init__(self) -> None:
        self._window = None
        self._last_update_info: dict | None = None

    def set_window(self, window) -> None:
        self._window = window

    def get_app_version(self) -> dict:
        return {"ok": True, "version": APP_VERSION}

    def health_check(self) -> dict:
        try:
            return _post_gas({"action": "health"}, timeout=10, retries=2)
        except Exception as exc:
            return {"ok": False, "error": str(exc)}

    @staticmethod
    def _semver_gt(a: str, b: str) -> bool:
        try:
            pa = [int(x) for x in str(a).lstrip("vV").split(".")]
            pb = [int(x) for x in str(b).lstrip("vV").split(".")]
            n = max(len(pa), len(pb))
            pa += [0] * (n - len(pa))
            pb += [0] * (n - len(pb))
            return tuple(pa) > tuple(pb)
        except Exception:
            return False

    def check_pc_update(self) -> dict:
        # 1) GitHub Pages OTA version.json 우선 조회 (초고속·GAS 무관)
        try:
            ver_url = PWA_URL.rstrip("/") + f"/version.json?_t={int(time.time())}"
            req = urllib.request.Request(ver_url, headers={"User-Agent": f"AuDocAuthServer-OTA/{APP_VERSION}", "Cache-Control": "no-cache"})
            with urllib.request.urlopen(req, timeout=10) as resp:
                vj = json.loads(resp.read().decode("utf-8"))
            latest = str(vj.get("version") or vj.get("latest_version") or APP_VERSION).lstrip("vV")
            exe_name = str(vj.get("pcExeFileName") or f"AuDoc_Auth_Server_v{latest}.exe")
            direct_url = str(vj.get("exe_download_url") or f"https://github.com/hoon8337/AudocAuthServer/releases/download/v{latest}/{exe_name}")
            res = {
                "ok": True,
                "currentVersion": APP_VERSION,
                "latestVersion": latest,
                "hasUpdate": self._semver_gt(latest, APP_VERSION),
                "directDownloadUrl": direct_url,
                "updatedAt": str(vj.get("updated_at") or vj.get("build_date") or ""),
                "releaseNotes": str(vj.get("releaseNotes") or vj.get("release_notes") or ""),
                "otaSource": "github_pages",
            }
            self._last_update_info = res
            return res
        except Exception:
            pass
        # 2) 폴백: GAS 서버 버전 조회
        try:
            res = _post_gas({"action": "checkPcAppUpdate", "currentVersion": APP_VERSION}, timeout=15, retries=2)
            self._last_update_info = res
            return res
        except Exception as exc:
            return {"ok": False, "currentVersion": APP_VERSION, "latestVersion": APP_VERSION, "hasUpdate": False, "error": str(exc)}

    def run_pc_update(self) -> dict:
        info = self._last_update_info or self.check_pc_update()
        if not info.get("ok"):
            return {"ok": False, "error": info.get("error") or "업데이트 정보를 불러오지 못했습니다."}
        if not getattr(sys, "frozen", False):
            return {"ok": False, "error": "개발(Python 스크립트) 모드에서는 자동 exe 교체를 생략합니다."}

        exe_bytes = bytearray()
        direct_url = str(info.get("directDownloadUrl") or "").strip()

        # 1) GitHub Releases CDN 직접 다운로드 우선
        if direct_url.startswith("http"):
            try:
                req = urllib.request.Request(direct_url, headers={"User-Agent": f"AuDocAuthServer-Updater/{APP_VERSION}"})
                with urllib.request.urlopen(req, timeout=60) as resp:
                    data = resp.read()
                if len(data) > 1024 and data[:2] == b"MZ":
                    exe_bytes.extend(data)
            except Exception:
                exe_bytes.clear()

        # 2) 폴백: GAS downloadPatchChunk 청크 다운로드 (10.Program/13.AuDoc_Auth_Server)
        if not exe_bytes:
            file_id = str(info.get("fileId") or "").strip()
            offset = 0
            while True:
                chunk_res = _post_gas(
                    {"action": "downloadPatchChunk", "fileId": file_id, "offset": offset, "chunkSize": 1572864},
                    timeout=30,
                    retries=2,
                )
                if not chunk_res.get("ok"):
                    return {"ok": False, "error": chunk_res.get("error") or "패치 청크 다운로드 실패"}
                b64 = chunk_res.get("dataBase64") or ""
                if b64:
                    exe_bytes.extend(base64.b64decode(b64))
                if chunk_res.get("eof") or not b64:
                    break
                offset = int(chunk_res.get("nextOffset") or len(exe_bytes))

        if len(exe_bytes) < 1024 or exe_bytes[:2] != b"MZ":
            return {"ok": False, "error": "다운로드된 패치 파일이 유효한 Windows 실행 파일이 아닙니다."}

        current_exe = Path(sys.executable).resolve()
        new_exe = current_exe.with_name(current_exe.stem + "_new.exe")
        new_exe.write_bytes(bytes(exe_bytes))

        # CP949 + CRLF 자가 교체 배치 스크립트 (한국어 Windows 경로 깨짐 방지)
        bat_path = Path(tempfile.gettempdir()) / "audoc_auth_self_update.bat"
        # [v5.0.2] PyInstaller --onefile _MEIPASS2/_PYI_* 환경변수 상속 차단 (재실행 시 Failed to load Python DLL 방지)
        bat_lines = [
            "@echo off",
            "set _MEIPASS2=",
            "set _PYI_ARCHIVE_FILE=",
            "set _PYI_APPLICATION_HOME_DIR=",
            "set _PYI_SPLASH_IPC=",
            "timeout /t 3 /nobreak >nul",
            f'move /Y "{new_exe}" "{current_exe}" >nul',
            f'start "" "{current_exe}"',
            'del "%~f0"',
        ]
        bat_path.write_bytes(("\r\n".join(bat_lines) + "\r\n").encode("cp949", errors="replace"))

        def _exit_and_swap() -> None:
            time.sleep(0.8)
            clean_env = {k: v for k, v in os.environ.items() if not k.startswith(("_MEI", "_PYI_"))}
            subprocess.Popen(
                ["cmd", "/c", str(bat_path)],
                env=clean_env,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            os._exit(0)

        threading.Thread(target=_exit_and_swap, daemon=True).start()
        return {"ok": True, "version": info.get("latestVersion") or APP_VERSION}


def _get_webview_storage_dir() -> str:
    base = Path(os.environ.get("LOCALAPPDATA") or tempfile.gettempdir()) / "AuDocAuthServer" / "webview_data"
    try:
        base.mkdir(parents=True, exist_ok=True)
    except Exception:
        base = Path(tempfile.gettempdir()) / "AuDocAuthServer_webview"
        base.mkdir(parents=True, exist_ok=True)
    return str(base)


def _open_fallback_browser(url: str) -> None:
    """WebView2 DLL/런타임 미지원 PC에서도 크래시 팝업 없이 Edge/Chrome 독립 앱 창으로 즉시 실행."""
    candidates = [
        Path(os.environ.get("PROGRAMFILES(X86)", "")) / "Microsoft/Edge/Application/msedge.exe",
        Path(os.environ.get("PROGRAMFILES", "")) / "Microsoft/Edge/Application/msedge.exe",
        Path(os.environ.get("PROGRAMFILES", "")) / "Google/Chrome/Application/chrome.exe",
        Path(os.environ.get("PROGRAMFILES(X86)", "")) / "Google/Chrome/Application/chrome.exe",
        Path(os.environ.get("LOCALAPPDATA", "")) / "Google/Chrome/Application/chrome.exe",
    ]
    for browser_exe in candidates:
        try:
            if browser_exe.is_file():
                subprocess.Popen(
                    [str(browser_exe), f"--app={url}", "--window-size=1280,840"],
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                )
                return
        except Exception:
            continue
    webbrowser.open(url)


def main() -> None:
    if webview is None:
        _open_fallback_browser(PWA_URL)
        return

    api = AuthAppNativeApi()
    try:
        win = webview.create_window(
            APP_TITLE,
            f"{PWA_URL.rstrip('/')}/?app=pc&ota=1&v={APP_VERSION}&t={int(time.time())}",
            width=1280,
            height=840,
            min_size=(420, 640),
            js_api=api,
        )
        api.set_window(win)
        try:
            webview.start(gui="edgechromium", private_mode=False, storage_path=_get_webview_storage_dir())
        except TypeError:
            webview.start(gui="edgechromium")
    except Exception:
        try:
            webview.start()
        except Exception:
            _open_fallback_browser(PWA_URL)


if __name__ == "__main__":
    main()
