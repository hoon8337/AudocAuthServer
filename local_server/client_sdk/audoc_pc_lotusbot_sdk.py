"""
오독 PC (AuDoc v15) 및 로터스봇 (LotusBot) 전용 비동기 활동 보고 / 원격 관리 SDK
- 모든 활동 보고는 백그라운드 데몬 스레드로 전송되어 UI 지연 0ms
"""

from __future__ import annotations

import json
import threading
import urllib.request

DEFAULT_AUTH_SERVER_URL = "https://script.google.com/macros/s/AKfycbz74u4FyfmkkqxtWwmrdr2qPMoHWi_hyZTpydBv3A2Q2CVSZYksgPciFvTg7-1Y4yfZ/exec"


def report_activity_async(
    server_url: str,
    username: str,
    activity_type: str,
    target_name: str,
    main_company: str = "",
    client_app: str = "audoc_pc",
    item_count: int = 1,
    detail: str = "",
) -> None:
    server_url = (server_url or DEFAULT_AUTH_SERVER_URL).strip()
    if not server_url:
        return

    def _worker() -> None:
        try:
            payload = json.dumps({
                "action": "record_activity",
                "username": username,
                "main_company": main_company,
                "activity_type": activity_type,
                "client_app": client_app,
                "target_name": target_name,
                "item_count": int(item_count or 1),
                "detail": detail,
            }).encode("utf-8")
            req = urllib.request.Request(
                server_url,
                data=payload,
                headers={"Content-Type": "text/plain;charset=utf-8"},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=3):
                pass
        except Exception:
            pass

    threading.Thread(target=_worker, daemon=True).start()


def lotusbot_command(server_url: str, action: str, api_key: str = "", **kwargs) -> dict:
    """로터스봇에서 사용자 등록/삭제/정지/조회 호출 (action: bot_register_user | bot_delete_user | bot_set_status | bot_list_users)."""
    payload = json.dumps({"action": action, "api_key": api_key, **kwargs}).encode("utf-8")
    req = urllib.request.Request(
        server_url,
        data=payload,
        headers={"Content-Type": "text/plain;charset=utf-8"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=10) as resp:
        return json.loads(resp.read().decode("utf-8"))
