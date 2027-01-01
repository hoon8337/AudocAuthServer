"""
오독인증서버 (AuDoc Auth Server) 런처
- PC(127.0.0.1:8700) 및 같은 Wi-Fi 스마트폰(LAN IP:8700) 접속 주소 자동 안내
- 서버 준비 완료 후 브라우저 자동 열기
"""

from __future__ import annotations

import socket
import threading
import time
import webbrowser

import uvicorn


def get_lan_ip() -> str:
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "127.0.0.1"


def open_browser_when_ready(url: str) -> None:
    for _ in range(40):
        try:
            with socket.create_connection(("127.0.0.1", 8700), timeout=0.5):
                webbrowser.open(url)
                return
        except OSError:
            time.sleep(0.25)


def main() -> None:
    lan_ip = get_lan_ip()
    print("=" * 60)
    print("  오독인증서버 (AuDoc Auth Server) 실행 중")
    print("=" * 60)
    print(f"  - PC 접속 주소         : http://127.0.0.1:8700")
    print(f"  - 같은 Wi-Fi 스마트폰  : http://{lan_ip}:8700")
    print("  - 종료하려면 이 창에서 Ctrl+C 를 누르세요.")
    print("=" * 60)
    threading.Thread(target=open_browser_when_ready, args=("http://127.0.0.1:8700",), daemon=True).start()
    uvicorn.run("server:app", host="0.0.0.0", port=8700, log_level="info")


if __name__ == "__main__":
    main()
