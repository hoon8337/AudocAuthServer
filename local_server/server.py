"""
오독인증서버 (AuDoc Auth Server) - Unified Authentication & Hierarchy Management Server.

Supports:
  - SQLite3 database for Users, Groups, Main Companies (주기업), Sub-Companies (하위기업), Audit Logs
  - Two-way lossless sync with password.csv (Local Google Drive mirror + optional Drive API)
  - Unified REST API for AuDoc PC, AuDoc Portal, and DriveCam Pro (CamPro)
  - Built-in Web Admin Console served at http://127.0.0.1:8700
"""

from __future__ import annotations

import base64
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import urllib.request
import zipfile
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path
from typing import Any

from fastapi import FastAPI, File, HTTPException, Query, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel, Field

from csv_sync import (
    DEFAULT_MASTER_CSV_FILE_ID,
    find_local_csv_path,
    hash_password,
    parse_password_csv,
    serialize_csv_bytes,
    verify_password,
    write_local_csv_safely,
)

BASE_DIR = Path(__file__).resolve().parent
DB_PATH = BASE_DIR / "audoc_auth.db"
STATIC_INDEX = BASE_DIR / "static" / "index.html"

APP_VERSION = "4.7.0"
APP_BUILD_DATE = "2027-01-02"

app = FastAPI(title="오독인증서버 (AuDoc Auth Server)", version=APP_VERSION)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@contextmanager
def get_db():
    conn = sqlite3.connect(str(DB_PATH), timeout=15.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode = WAL;")
    conn.execute("PRAGMA busy_timeout = 10000;")
    conn.execute("PRAGMA foreign_keys = ON;")
    try:
        yield conn
        conn.commit()
    finally:
        conn.close()


def init_db() -> None:
    with get_db() as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS groups (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT UNIQUE NOT NULL,
                description TEXT DEFAULT '',
                default_limit_days INTEGER DEFAULT 0,
                default_doc_limit INTEGER DEFAULT 0,
                default_comp_limit INTEGER DEFAULT 0,
                default_perm_admin INTEGER DEFAULT 0,
                default_perm_auto INTEGER DEFAULT 1,
                default_perm_user INTEGER DEFAULT 1,
                default_perm_bookbinding INTEGER DEFAULT 0,
                created_at TEXT DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS main_companies (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT UNIQUE NOT NULL,
                contact_name TEXT DEFAULT '',
                contact_email TEXT DEFAULT '',
                calendar_id TEXT DEFAULT '',
                memo TEXT DEFAULT '',
                created_at TEXT DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS sub_companies (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                main_company_id INTEGER NOT NULL,
                name TEXT NOT NULL,
                memo TEXT DEFAULT '',
                created_at TEXT DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(main_company_id, name),
                FOREIGN KEY (main_company_id) REFERENCES main_companies(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT UNIQUE NOT NULL,
                account_type TEXT NOT NULL DEFAULT 'audoc_pc',
                password_hash TEXT DEFAULT '',
                group_id INTEGER,
                main_company_id INTEGER,
                limit_days INTEGER DEFAULT 0,
                expiry_date TEXT DEFAULT '',
                remain_str TEXT DEFAULT '',
                doc_limit INTEGER DEFAULT 0,
                doc_used INTEGER DEFAULT 0,
                comp_limit INTEGER DEFAULT 0,
                comp_used INTEGER DEFAULT 0,
                sub_companies_json TEXT DEFAULT '[]',
                perm_admin INTEGER DEFAULT 0,
                perm_auto INTEGER DEFAULT 0,
                perm_user INTEGER DEFAULT 1,
                main_comp_limit INTEGER DEFAULT 0,
                main_comp_used INTEGER DEFAULT 0,
                perm_bookbinding INTEGER DEFAULT 0,
                security_status TEXT DEFAULT '',
                calendar_role TEXT DEFAULT 'writer',
                memo TEXT DEFAULT '',
                updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (group_id) REFERENCES groups(id) ON DELETE SET NULL,
                FOREIGN KEY (main_company_id) REFERENCES main_companies(id) ON DELETE SET NULL
            );

            CREATE TABLE IF NOT EXISTS audit_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                actor TEXT DEFAULT 'admin',
                action TEXT NOT NULL,
                target TEXT DEFAULT '',
                detail TEXT DEFAULT '',
                created_at TEXT DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS activity_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT NOT NULL,
                main_company TEXT DEFAULT '',
                activity_type TEXT NOT NULL,
                client_app TEXT DEFAULT 'audoc_pc',
                target_name TEXT DEFAULT '',
                item_count INTEGER DEFAULT 1,
                detail TEXT DEFAULT '',
                created_at TEXT DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT DEFAULT ''
            );
            """
        )

        # Default groups if empty
        if conn.execute("SELECT COUNT(*) FROM groups").fetchone()[0] == 0:
            conn.executemany(
                """
                INSERT INTO groups (
                    name, description, default_limit_days, default_doc_limit,
                    default_comp_limit, default_perm_admin, default_perm_auto,
                    default_perm_user, default_perm_bookbinding
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                [
                    ("최고관리자", "전체 시스템 무제한 관리 권한", 0, 0, 0, 1, 1, 1, 1),
                    ("정회원(무제한)", "오독 정식 구매 주기업 무제한 라이선스", 0, 0, 0, 0, 1, 1, 1),
                    ("기간제 체험", "평가·체험용 기간/서류/기업 제한 계정", 30, 5, 2, 0, 1, 1, 0),
                    ("포탈·캠프로 현장팀", "Google 계정 기반 오독포탈·캠프로 전용", 0, 0, 0, 0, 0, 1, 0),
                ],
            )

        # Default sync settings
        conn.execute(
            "INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)",
            ("drive_csv_file_id", DEFAULT_MASTER_CSV_FILE_ID),
        )
        conn.execute(
            "INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)",
            ("local_csv_path", find_local_csv_path() or r"G:\내 드라이브\11.PassWord\password.csv"),
        )
        conn.execute(
            "INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)",
            ("auto_sync_local_csv", "1"),
        )
        conn.execute(
            "INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)",
            (
                "gas_bridge_url",
                "https://script.google.com/macros/s/AKfycbz74u4FyfmkkqxtWwmrdr2qPMoHWi_hyZTpydBv3A2Q2CVSZYksgPciFvTg7-1Y4yfZ/exec",
            ),
        )
        conn.execute(
            "INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)",
            ("gas_bot_api_key", "LOTUSBOT_SECRET_CHANGE_ME"),
        )
        conn.execute(
            "INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)",
            ("auto_sync_calendar", "1"),
        )
        # Safe migration for existing SQLite DBs without calendar_id column
        cols = [r["name"] for r in conn.execute("PRAGMA table_info(main_companies)").fetchall()]
        if "calendar_id" not in cols:
            conn.execute("ALTER TABLE main_companies ADD COLUMN calendar_id TEXT DEFAULT ''")
        conn.execute(
            "INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)",
            ("admin_google_accounts", "[]"),
        )
        ucols = [r["name"] for r in conn.execute("PRAGMA table_info(users)").fetchall()]
        if "calendar_role" not in ucols:
            conn.execute("ALTER TABLE users ADD COLUMN calendar_role TEXT DEFAULT 'writer'")
        if "account_types_json" not in ucols:
            conn.execute("ALTER TABLE users ADD COLUMN account_types_json TEXT DEFAULT '[]'")
        if "main_company_ids_json" not in ucols:
            conn.execute("ALTER TABLE users ADD COLUMN main_company_ids_json TEXT DEFAULT '[]'")
        if "access_scope_json" not in ucols:
            conn.execute("ALTER TABLE users ADD COLUMN access_scope_json TEXT DEFAULT '{}'")


def log_audit(conn: sqlite3.Connection, action: str, target: str = "", detail: str = "", actor: str = "admin") -> None:
    conn.execute(
        "INSERT INTO audit_logs (actor, action, target, detail, created_at) VALUES (?, ?, ?, ?, ?)",
        (actor, action, target, detail, datetime.now().strftime("%Y-%m-%d %H:%M:%S")),
    )


def _normalize_account_types(raw_types: list[str] | None, fallback_type: str = "", username: str = "") -> list[str]:
    valid = ("portal", "campro", "audoc_server")
    out: list[str] = []
    for t in (raw_types or []):
        k = str(t or "").strip().lower()
        if k in ("audoc_pc", "server"):
            k = "audoc_server"
        elif k == "audoc_portal":
            k = "portal"
        if k in valid and k not in out:
            out.append(k)
    if not out:
        if fallback_type == "portal_email" or "@" in str(username or ""):
            return ["portal", "campro"]
        return ["audoc_server"]
    return out


def _row_to_user_dict(row: sqlite3.Row) -> dict[str, Any]:
    subs = []
    try:
        subs = json.loads(row["sub_companies_json"] or "[]")
    except Exception:
        subs = []
    raw_types = []
    if "account_types_json" in row.keys():
        try:
            raw_types = json.loads(row["account_types_json"] or "[]")
        except Exception:
            raw_types = []
    acct_types = _normalize_account_types(raw_types, row["account_type"], row["username"])
    mc_ids: list[int] = []
    if "main_company_ids_json" in row.keys():
        try:
            mc_ids = [int(x) for x in json.loads(row["main_company_ids_json"] or "[]") if str(x).isdigit()]
        except Exception:
            mc_ids = []
    if row["main_company_id"] and int(row["main_company_id"]) not in mc_ids:
        mc_ids.insert(0, int(row["main_company_id"]))
    access_scope: dict[str, Any] = {}
    if "access_scope_json" in row.keys():
        try:
            access_scope = json.loads(row["access_scope_json"] or "{}")
            if not isinstance(access_scope, dict):
                access_scope = {}
        except Exception:
            access_scope = {}
    return {
        "id": row["id"],
        "username": row["username"],
        "account_type": row["account_type"],
        "account_types": acct_types,
        "main_company_ids": mc_ids,
        "access_scope": access_scope,
        "has_password": bool(row["password_hash"]),
        "password_is_hashed": str(row["password_hash"] or "").startswith("PBKDF2$"),
        "group_id": row["group_id"],
        "group_name": row["group_name"] or "",
        "main_company_id": row["main_company_id"],
        "main_company": row["main_company_name"] or "",
        "limit_days": row["limit_days"],
        "expiry_date": row["expiry_date"] or "",
        "remain_str": row["remain_str"] or "",
        "doc_limit": row["doc_limit"],
        "doc_used": row["doc_used"],
        "comp_limit": row["comp_limit"],
        "comp_used": row["comp_used"],
        "sub_companies": subs,
        "perm_admin": bool(row["perm_admin"]),
        "perm_auto": bool(row["perm_auto"]),
        "perm_user": bool(row["perm_user"]),
        "main_comp_limit": row["main_comp_limit"],
        "main_comp_used": row["main_comp_used"],
        "perm_bookbinding": bool(row["perm_bookbinding"]),
        "security_status": row["security_status"] or "",
        "calendar_role": (row["calendar_role"] if "calendar_role" in row.keys() and row["calendar_role"] else "writer"),
        "memo": row["memo"] or "",
        "updated_at": row["updated_at"] or "",
    }


def _fetch_all_users_for_csv(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    rows = conn.execute(
        """
        SELECT u.*, g.name AS group_name, m.name AS main_company_name
        FROM users u
        LEFT JOIN groups g ON g.id = u.group_id
        LEFT JOIN main_companies m ON m.id = u.main_company_id
        ORDER BY u.id ASC
        """
    ).fetchall()
    out = []
    for r in rows:
        d = _row_to_user_dict(r)
        d["password_hash"] = r["password_hash"] or ""
        out.append(d)
    return out


def _maybe_auto_sync_local(conn: sqlite3.Connection) -> None:
    auto = conn.execute("SELECT value FROM settings WHERE key='auto_sync_local_csv'").fetchone()
    if not auto or auto["value"] != "1":
        return
    path_row = conn.execute("SELECT value FROM settings WHERE key='local_csv_path'").fetchone()
    if not path_row or not path_row["value"]:
        return
    target = path_row["value"]
    if os.path.isdir(os.path.dirname(target)):
        try:
            write_local_csv_safely(target, _fetch_all_users_for_csv(conn), encoding="cp949")
        except Exception:
            pass


def _normalize_calendar_role(role: str) -> str:
    r = (role or "").strip().lower()
    if r in ("reader", "read", "view", "보기", "보기전용"):
        return "reader"
    if r in ("none", "off", "revoke", "없음", "권한없음", "제외"):
        return "none"
    return "writer"


def _notify_gas_calendar_acl(
    conn: sqlite3.Connection,
    email: str,
    main_company: str,
    prev_email: str = "",
    prev_main_company: str = "",
    security_status: str = "",
    calendar_role: str = "writer",
    deleted: bool = False,
) -> None:
    if "@" not in (email or "") and "@" not in (prev_email or ""):
        return
    enabled_row = conn.execute("SELECT value FROM settings WHERE key='auto_sync_calendar'").fetchone()
    if not enabled_row or enabled_row["value"] != "1":
        return
    url_row = conn.execute("SELECT value FROM settings WHERE key='gas_bridge_url'").fetchone()
    if not url_row or not str(url_row["value"] or "").strip().startswith("http"):
        return
    key_row = conn.execute("SELECT value FROM settings WHERE key='gas_bot_api_key'").fetchone()
    payload = {
        "action": "sync_calendar_acl",
        "api_key": (key_row["value"] if key_row else ""),
        "email": (email or "").strip(),
        "main_company": (main_company or "").strip(),
        "prev_email": (prev_email or "").strip(),
        "prev_main_company": (prev_main_company or "").strip(),
        "security_status": (security_status or "").strip(),
        "calendar_role": _normalize_calendar_role(calendar_role),
        "deleted": bool(deleted),
    }
    bridge_url = str(url_row["value"]).strip()

    def _send() -> None:
        try:
            req = urllib.request.Request(
                bridge_url,
                data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=8):
                pass
        except Exception:
            pass

    threading.Thread(target=_send, daemon=True).start()


# ── Pydantic Models ───────────────────────────────────────────────

class UserUpsert(BaseModel):
    username: str
    account_type: str = "audoc_server"  # 'audoc_server' | 'audoc_pc' | 'portal_email'
    account_types: list[str] = Field(default_factory=list)  # ['portal', 'campro', 'audoc_server']
    password: str = ""  # plaintext or existing hash; blank keeps existing on update
    hash_pw: bool = True
    group_id: int | None = None
    main_company_id: int | None = None
    main_company_ids: list[int] = Field(default_factory=list)
    main_company_name: str = ""
    main_company_names: list[str] = Field(default_factory=list)
    access_scope: dict[str, Any] = Field(default_factory=dict)
    limit_days: int = 0
    expiry_date: str = ""
    doc_limit: int = 0
    doc_used: int = 0
    comp_limit: int = 0
    comp_used: int = 0
    sub_companies: list[str] = Field(default_factory=list)
    perm_admin: bool = False
    perm_auto: bool = False
    perm_user: bool = True
    main_comp_limit: int = 0
    main_comp_used: int = 0
    perm_bookbinding: bool = False
    security_status: str = ""
    calendar_role: str = "writer"
    memo: str = ""


class GroupUpsert(BaseModel):
    name: str
    description: str = ""
    default_limit_days: int = 0
    default_doc_limit: int = 0
    default_comp_limit: int = 0
    default_perm_admin: bool = False
    default_perm_auto: bool = True
    default_perm_user: bool = True
    default_perm_bookbinding: bool = False


class MainCompanyUpsert(BaseModel):
    name: str
    contact_name: str = ""
    contact_email: str = ""
    memo: str = ""


class SubCompanyUpsert(BaseModel):
    main_company_id: int
    name: str
    memo: str = ""


class LoginRequest(BaseModel):
    username: str
    password: str = ""
    client_app: str = "audoc_pc"  # 'audoc_pc' | 'audoc_portal' | 'campro'


# ── Startup ───────────────────────────────────────────────────────

init_db()


@app.get("/")
def serve_ui():
    if STATIC_INDEX.is_file():
        return FileResponse(str(STATIC_INDEX))
    return {"status": "ok", "service": "오독인증서버 (AuDoc Auth Server)"}


# ── Users API ─────────────────────────────────────────────────────

@app.get("/api/v1/users")
def list_users(q: str = "", account_type: str = "", group_id: int | None = None, main_company_id: int | None = None):
    with get_db() as conn:
        sql = """
            SELECT u.*, g.name AS group_name, m.name AS main_company_name
            FROM users u
            LEFT JOIN groups g ON g.id = u.group_id
            LEFT JOIN main_companies m ON m.id = u.main_company_id
            WHERE 1=1
        """
        params: list[Any] = []
        if q:
            sql += " AND (LOWER(u.username) LIKE ? OR LOWER(u.memo) LIKE ? OR LOWER(COALESCE(m.name,'')) LIKE ?)"
            like = f"%{q.lower()}%"
            params.extend([like, like, like])
        if account_type:
            sql += " AND u.account_type = ?"
            params.append(account_type)
        if group_id is not None:
            sql += " AND u.group_id = ?"
            params.append(group_id)
        if main_company_id is not None:
            sql += " AND u.main_company_id = ?"
            params.append(main_company_id)
        sql += " ORDER BY u.id ASC"
        rows = conn.execute(sql, params).fetchall()
        return {"users": [_row_to_user_dict(r) for r in rows]}


@app.post("/api/v1/users")
def create_user(payload: UserUpsert):
    uid = payload.username.strip()
    if not uid:
        raise HTTPException(status_code=400, detail="사용자 ID 또는 이메일을 입력하세요.")
    acct_type = "portal_email" if "@" in uid else payload.account_type

    with get_db() as conn:
        mc_id = payload.main_company_id
        if not mc_id and payload.main_company_name.strip():
            conn.execute("INSERT OR IGNORE INTO main_companies (name) VALUES (?)", (payload.main_company_name.strip(),))
            mc_id = conn.execute("SELECT id FROM main_companies WHERE name=?", (payload.main_company_name.strip(),)).fetchone()["id"]

        pw_stored = ""
        if acct_type != "portal_email" and payload.password:
            pw_stored = hash_password(payload.password) if payload.hash_pw else payload.password.strip()

        subs = sorted({s.strip() for s in payload.sub_companies if s.strip()})
        try:
            cur = conn.execute(
                """
                INSERT INTO users (
                    username, account_type, account_types_json, password_hash, group_id, main_company_id, main_company_ids_json,
                    limit_days, expiry_date, doc_limit, doc_used, comp_limit, comp_used,
                    sub_companies_json, perm_admin, perm_auto, perm_user,
                    main_comp_limit, main_comp_used, perm_bookbinding, security_status, calendar_role, access_scope_json, memo, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    uid, acct_type,
                    json.dumps(_normalize_account_types(payload.account_types, acct_type, uid), ensure_ascii=False),
                    pw_stored, payload.group_id, mc_id,
                    json.dumps(list(dict.fromkeys(([mc_id] if mc_id else []) + [int(x) for x in payload.main_company_ids])), ensure_ascii=False),
                    payload.limit_days, payload.expiry_date, payload.doc_limit, payload.doc_used,
                    payload.comp_limit, max(payload.comp_used, len(subs)),
                    json.dumps(subs, ensure_ascii=False),
                    int(payload.perm_admin), int(payload.perm_auto), int(payload.perm_user),
                    payload.main_comp_limit, payload.main_comp_used, int(payload.perm_bookbinding),
                    payload.security_status.strip(), _normalize_calendar_role(payload.calendar_role),
                    json.dumps(payload.access_scope or {}, ensure_ascii=False),
                    payload.memo.strip(),
                    datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
                ),
            )
        except sqlite3.IntegrityError:
            raise HTTPException(status_code=409, detail=f"이미 존재하는 계정입니다: {uid}")

        mc_name_row = conn.execute("SELECT name FROM main_companies WHERE id=?", (mc_id,)).fetchone() if mc_id else None
        mc_name_val = mc_name_row["name"] if mc_name_row else payload.main_company_name.strip()
        log_audit(conn, "USER_CREATE", uid, f"유형={acct_type}")
        _maybe_auto_sync_local(conn)
        _notify_gas_calendar_acl(conn, uid, mc_name_val, security_status=payload.security_status.strip(), calendar_role=payload.calendar_role)
        return {"id": cur.lastrowid, "username": uid, "status": "created"}


@app.put("/api/v1/users/{user_id}")
def update_user(user_id: int, payload: UserUpsert):
    with get_db() as conn:
        existing = conn.execute("SELECT * FROM users WHERE id=?", (user_id,)).fetchone()
        if not existing:
            raise HTTPException(status_code=404, detail="사용자를 찾을 수 없습니다.")

        uid = payload.username.strip()
        acct_type = "portal_email" if "@" in uid else payload.account_type
        mc_id = payload.main_company_id
        if not mc_id and payload.main_company_name.strip():
            conn.execute("INSERT OR IGNORE INTO main_companies (name) VALUES (?)", (payload.main_company_name.strip(),))
            mc_id = conn.execute("SELECT id FROM main_companies WHERE name=?", (payload.main_company_name.strip(),)).fetchone()["id"]

        pw_stored = existing["password_hash"]
        if acct_type == "portal_email":
            pw_stored = ""
        elif payload.password.strip():
            pw_stored = hash_password(payload.password) if payload.hash_pw else payload.password.strip()

        subs = sorted({s.strip() for s in payload.sub_companies if s.strip()})
        conn.execute(
            """
            UPDATE users SET
                username=?, account_type=?, account_types_json=?, password_hash=?, group_id=?, main_company_id=?, main_company_ids_json=?,
                limit_days=?, expiry_date=?, doc_limit=?, doc_used=?, comp_limit=?, comp_used=?,
                sub_companies_json=?, perm_admin=?, perm_auto=?, perm_user=?,
                main_comp_limit=?, main_comp_used=?, perm_bookbinding=?, security_status=?, calendar_role=?, access_scope_json=?, memo=?, updated_at=?
            WHERE id=?
            """,
            (
                uid, acct_type,
                json.dumps(_normalize_account_types(payload.account_types, acct_type, uid), ensure_ascii=False),
                pw_stored, payload.group_id, mc_id,
                json.dumps(list(dict.fromkeys(([mc_id] if mc_id else []) + [int(x) for x in payload.main_company_ids])), ensure_ascii=False),
                payload.limit_days, payload.expiry_date, payload.doc_limit, payload.doc_used,
                payload.comp_limit, max(payload.comp_used, len(subs)),
                json.dumps(subs, ensure_ascii=False),
                int(payload.perm_admin), int(payload.perm_auto), int(payload.perm_user),
                payload.main_comp_limit, payload.main_comp_used, int(payload.perm_bookbinding),
                payload.security_status.strip(), _normalize_calendar_role(payload.calendar_role),
                json.dumps(payload.access_scope or {}, ensure_ascii=False),
                payload.memo.strip(),
                datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
                user_id,
            ),
        )
        prev_mc_row = (
            conn.execute("SELECT name FROM main_companies WHERE id=?", (existing["main_company_id"],)).fetchone()
            if existing["main_company_id"] else None
        )
        new_mc_row = conn.execute("SELECT name FROM main_companies WHERE id=?", (mc_id,)).fetchone() if mc_id else None
        log_audit(conn, "USER_UPDATE", uid, f"상태={payload.security_status or '정상'}")
        _maybe_auto_sync_local(conn)
        _notify_gas_calendar_acl(
            conn,
            uid,
            new_mc_row["name"] if new_mc_row else payload.main_company_name.strip(),
            prev_email=existing["username"],
            prev_main_company=prev_mc_row["name"] if prev_mc_row else "",
            security_status=payload.security_status.strip(),
            calendar_role=payload.calendar_role,
        )
        return {"id": user_id, "username": uid, "status": "updated"}


@app.delete("/api/v1/users/{user_id}")
def delete_user(user_id: int):
    with get_db() as conn:
        row = conn.execute(
            "SELECT u.username, m.name AS main_company_name FROM users u LEFT JOIN main_companies m ON m.id = u.main_company_id WHERE u.id=?",
            (user_id,),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="사용자를 찾을 수 없습니다.")
        conn.execute("DELETE FROM users WHERE id=?", (user_id,))
        log_audit(conn, "USER_DELETE", row["username"], "관리자 삭제")
        _maybe_auto_sync_local(conn)
        _notify_gas_calendar_acl(conn, row["username"], row["main_company_name"] or "", deleted=True)
        return {"status": "deleted", "username": row["username"]}



class CalendarRolePatch(BaseModel):
    calendar_role: str = "writer"


@app.patch("/api/v1/users/{user_id}/calendar-role")
def patch_user_calendar_role(user_id: int, payload: CalendarRolePatch):
    role = _normalize_calendar_role(payload.calendar_role)
    with get_db() as conn:
        row = conn.execute(
            "SELECT u.username, u.security_status, m.name AS main_company_name FROM users u LEFT JOIN main_companies m ON m.id = u.main_company_id WHERE u.id=?",
            (user_id,),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="사용자를 찾을 수 없습니다.")
        conn.execute(
            "UPDATE users SET calendar_role=?, updated_at=? WHERE id=?",
            (role, datetime.now().strftime("%Y-%m-%d %H:%M:%S"), user_id),
        )
        log_audit(conn, "CALENDAR_ROLE", row["username"], f"캘린더 권한={role}")
        _notify_gas_calendar_acl(
            conn,
            row["username"],
            row["main_company_name"] or "",
            security_status=row["security_status"] or "",
            calendar_role=role,
        )
        return {"id": user_id, "username": row["username"], "calendar_role": role, "status": "updated"}

# ── Groups API ────────────────────────────────────────────────────

@app.get("/api/v1/groups")
def list_groups():
    with get_db() as conn:
        rows = conn.execute(
            """
            SELECT g.*, (SELECT COUNT(*) FROM users u WHERE u.group_id = g.id) AS member_count
            FROM groups g ORDER BY g.id ASC
            """
        ).fetchall()
        return {"groups": [dict(r) for r in rows]}


@app.post("/api/v1/groups")
def create_group(payload: GroupUpsert):
    with get_db() as conn:
        try:
            cur = conn.execute(
                """
                INSERT INTO groups (
                    name, description, default_limit_days, default_doc_limit, default_comp_limit,
                    default_perm_admin, default_perm_auto, default_perm_user, default_perm_bookbinding
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    payload.name.strip(), payload.description.strip(),
                    payload.default_limit_days, payload.default_doc_limit, payload.default_comp_limit,
                    int(payload.default_perm_admin), int(payload.default_perm_auto),
                    int(payload.default_perm_user), int(payload.default_perm_bookbinding),
                ),
            )
        except sqlite3.IntegrityError:
            raise HTTPException(status_code=409, detail="이미 존재하는 그룹명입니다.")
        log_audit(conn, "GROUP_CREATE", payload.name.strip())
        return {"id": cur.lastrowid, "status": "created"}


@app.post("/api/v1/groups/{group_id}/apply-policy")
def apply_group_policy(group_id: int):
    with get_db() as conn:
        g = conn.execute("SELECT * FROM groups WHERE id=?", (group_id,)).fetchone()
        if not g:
            raise HTTPException(status_code=404, detail="그룹을 찾을 수 없습니다.")
        cur = conn.execute(
            """
            UPDATE users SET
                limit_days=?, doc_limit=?, comp_limit=?,
                perm_admin=?, perm_auto=?, perm_user=?, perm_bookbinding=?,
                updated_at=?
            WHERE group_id=?
            """,
            (
                g["default_limit_days"], g["default_doc_limit"], g["default_comp_limit"],
                g["default_perm_admin"], g["default_perm_auto"], g["default_perm_user"],
                g["default_perm_bookbinding"], datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
                group_id,
            ),
        )
        log_audit(conn, "GROUP_POLICY_APPLY", g["name"], f"적용 인원: {cur.rowcount}명")
        _maybe_auto_sync_local(conn)
        return {"status": "applied", "affected_users": cur.rowcount}


@app.delete("/api/v1/groups/{group_id}")
def delete_group(group_id: int):
    with get_db() as conn:
        g = conn.execute("SELECT name FROM groups WHERE id=?", (group_id,)).fetchone()
        if not g:
            raise HTTPException(status_code=404, detail="그룹을 찾을 수 없습니다.")
        conn.execute("DELETE FROM groups WHERE id=?", (group_id,))
        log_audit(conn, "GROUP_DELETE", g["name"])
        return {"status": "deleted"}


# ── Main & Sub Companies API ──────────────────────────────────────

@app.get("/api/v1/companies")
def list_companies():
    with get_db() as conn:
        mains = conn.execute("SELECT * FROM main_companies ORDER BY name ASC").fetchall()
        subs = conn.execute("SELECT * FROM sub_companies ORDER BY name ASC").fetchall()
        users = conn.execute("SELECT id, username, account_type, main_company_id FROM users").fetchall()

        sub_map: dict[int, list[dict[str, Any]]] = {}
        for s in subs:
            sub_map.setdefault(s["main_company_id"], []).append(dict(s))

        user_map: dict[int, list[dict[str, Any]]] = {}
        for u in users:
            if u["main_company_id"]:
                user_map.setdefault(u["main_company_id"], []).append(dict(u))

        result = []
        for m in mains:
            d = dict(m)
            d["sub_companies"] = sub_map.get(m["id"], [])
            d["users"] = user_map.get(m["id"], [])
            result.append(d)
        return {"main_companies": result}


@app.post("/api/v1/companies/main")
def create_main_company(payload: MainCompanyUpsert):
    with get_db() as conn:
        try:
            cur = conn.execute(
                "INSERT INTO main_companies (name, contact_name, contact_email, memo) VALUES (?, ?, ?, ?)",
                (payload.name.strip(), payload.contact_name.strip(), payload.contact_email.strip(), payload.memo.strip()),
            )
        except sqlite3.IntegrityError:
            raise HTTPException(status_code=409, detail="이미 등록된 주기업입니다.")
        log_audit(conn, "MAIN_COMPANY_CREATE", payload.name.strip())
        return {"id": cur.lastrowid, "status": "created"}


@app.delete("/api/v1/companies/main/{company_id}")
def delete_main_company(company_id: int):
    with get_db() as conn:
        m = conn.execute("SELECT name FROM main_companies WHERE id=?", (company_id,)).fetchone()
        if not m:
            raise HTTPException(status_code=404, detail="주기업을 찾을 수 없습니다.")
        conn.execute("DELETE FROM main_companies WHERE id=?", (company_id,))
        log_audit(conn, "MAIN_COMPANY_DELETE", m["name"])
        _maybe_auto_sync_local(conn)
        return {"status": "deleted"}


@app.post("/api/v1/companies/sub")
def create_sub_company(payload: SubCompanyUpsert):
    with get_db() as conn:
        try:
            cur = conn.execute(
                "INSERT INTO sub_companies (main_company_id, name, memo) VALUES (?, ?, ?)",
                (payload.main_company_id, payload.name.strip(), payload.memo.strip()),
            )
        except sqlite3.IntegrityError:
            raise HTTPException(status_code=409, detail="해당 주기업에 이미 등록된 하위기업입니다.")
        log_audit(conn, "SUB_COMPANY_CREATE", payload.name.strip(), f"main_company_id={payload.main_company_id}")
        return {"id": cur.lastrowid, "status": "created"}


@app.delete("/api/v1/companies/sub/{sub_id}")
def delete_sub_company(sub_id: int):
    with get_db() as conn:
        s = conn.execute("SELECT name FROM sub_companies WHERE id=?", (sub_id,)).fetchone()
        if not s:
            raise HTTPException(status_code=404, detail="하위기업을 찾을 수 없습니다.")
        conn.execute("DELETE FROM sub_companies WHERE id=?", (sub_id,))
        log_audit(conn, "SUB_COMPANY_DELETE", s["name"])
        return {"status": "deleted"}


# ── Unified Client Auth API (AuDoc / Portal / CamPro) ─────────────

@app.post("/api/v1/auth/login")
def client_login(payload: LoginRequest):
    uid = payload.username.strip().lower()
    with get_db() as conn:
        row = conn.execute(
            """
            SELECT u.*, g.name AS group_name, m.name AS main_company_name
            FROM users u
            LEFT JOIN groups g ON g.id = u.group_id
            LEFT JOIN main_companies m ON m.id = u.main_company_id
            WHERE LOWER(u.username) = ?
            """,
            (uid,),
        ).fetchone()
        if not row:
            log_audit(conn, "AUTH_FAIL", uid, "계정 없음", actor=payload.client_app)
            raise HTTPException(status_code=401, detail="등록되지 않은 계정입니다.")

        sec = str(row["security_status"] or "").lower()
        if any(tok in sec for tok in ("해킹", "lock", "차단", "정지", "suspended")):
            log_audit(conn, "AUTH_BLOCKED", uid, f"보안상태={row['security_status']}", actor=payload.client_app)
            raise HTTPException(status_code=403, detail=f"계정이 정지 상태입니다 ({row['security_status']}).")

        if row["account_type"] == "portal_email":
            # Portal / CamPro authenticate via Google OAuth and verify email + 주기업명
            log_audit(conn, "AUTH_OK", uid, f"주기업={row['main_company_name']}", actor=payload.client_app)
            return {
                "authenticated": True,
                "client_app": payload.client_app,
                "user": _row_to_user_dict(row),
            }

        if not verify_password(payload.password, row["password_hash"] or ""):
            log_audit(conn, "AUTH_FAIL", uid, "비밀번호 불일치", actor=payload.client_app)
            raise HTTPException(status_code=401, detail="아이디 또는 비밀번호가 일치하지 않습니다.")

        if row["expiry_date"] and not row["perm_admin"]:
            try:
                exp = datetime.strptime(row["expiry_date"], "%Y-%m-%d").date()
                if exp < datetime.now().date():
                    raise HTTPException(status_code=403, detail=f"사용 기간이 만료되었습니다 ({row['expiry_date']}).")
            except ValueError:
                pass

        log_audit(conn, "AUTH_OK", uid, "로그인 성공", actor=payload.client_app)
        return {
            "authenticated": True,
            "client_app": payload.client_app,
            "user": _row_to_user_dict(row),
        }


# ── CSV Import / Export / Sync API ────────────────────────────────

@app.post("/api/v1/csv/import")
async def import_csv_file(file: UploadFile = File(...), replace_all: bool = Query(False)):
    raw = await file.read()
    parsed = parse_password_csv(raw)
    if not parsed:
        raise HTTPException(status_code=400, detail="유효한 사용자 행을 찾지 못했습니다.")

    with get_db() as conn:
        if replace_all:
            conn.execute("DELETE FROM users")

        portal_group = conn.execute("SELECT id FROM groups WHERE name='포탈·캠프로 현장팀'").fetchone()
        admin_group = conn.execute("SELECT id FROM groups WHERE name='최고관리자'").fetchone()
        trial_group = conn.execute("SELECT id FROM groups WHERE name='기간제 체험'").fetchone()
        regular_group = conn.execute("SELECT id FROM groups WHERE name='정회원(무제한)'").fetchone()

        imported = 0
        for u in parsed:
            mc_id = None
            if u["main_company"]:
                conn.execute("INSERT OR IGNORE INTO main_companies (name) VALUES (?)", (u["main_company"],))
                mc_id = conn.execute("SELECT id FROM main_companies WHERE name=?", (u["main_company"],)).fetchone()["id"]

            if u["sub_companies"]:
                default_mc = u["main_company"] or "기본 주기업(미지정)"
                conn.execute("INSERT OR IGNORE INTO main_companies (name) VALUES (?)", (default_mc,))
                sub_parent_id = conn.execute("SELECT id FROM main_companies WHERE name=?", (default_mc,)).fetchone()["id"]
                for sub_name in u["sub_companies"]:
                    conn.execute(
                        "INSERT OR IGNORE INTO sub_companies (main_company_id, name) VALUES (?, ?)",
                        (sub_parent_id, sub_name),
                    )

            if u["account_type"] == "portal_email":
                gid = portal_group["id"] if portal_group else None
            elif u["perm_admin"]:
                gid = admin_group["id"] if admin_group else None
            elif u["limit_days"] > 0 or u["doc_limit"] > 0:
                gid = trial_group["id"] if trial_group else None
            else:
                gid = regular_group["id"] if regular_group else None

            conn.execute(
                """
                INSERT INTO users (
                    username, account_type, password_hash, group_id, main_company_id,
                    limit_days, expiry_date, remain_str, doc_limit, doc_used, comp_limit, comp_used,
                    sub_companies_json, perm_admin, perm_auto, perm_user,
                    main_comp_limit, main_comp_used, perm_bookbinding, security_status, memo, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(username) DO UPDATE SET
                    account_type=excluded.account_type,
                    password_hash=excluded.password_hash,
                    main_company_id=COALESCE(excluded.main_company_id, users.main_company_id),
                    limit_days=excluded.limit_days,
                    expiry_date=excluded.expiry_date,
                    remain_str=excluded.remain_str,
                    doc_limit=excluded.doc_limit,
                    doc_used=excluded.doc_used,
                    comp_limit=excluded.comp_limit,
                    comp_used=excluded.comp_used,
                    sub_companies_json=excluded.sub_companies_json,
                    perm_admin=excluded.perm_admin,
                    perm_auto=excluded.perm_auto,
                    perm_user=excluded.perm_user,
                    main_comp_limit=excluded.main_comp_limit,
                    main_comp_used=excluded.main_comp_used,
                    perm_bookbinding=excluded.perm_bookbinding,
                    security_status=excluded.security_status,
                    memo=excluded.memo,
                    updated_at=excluded.updated_at
                """,
                (
                    u["username"], u["account_type"], u["password_hash"], gid, mc_id,
                    u["limit_days"], u["expiry_date"], u["remain_str"],
                    u["doc_limit"], u["doc_used"], u["comp_limit"], u["comp_used"],
                    json.dumps(u["sub_companies"], ensure_ascii=False),
                    int(u["perm_admin"]), int(u["perm_auto"]), int(u["perm_user"]),
                    u["main_comp_limit"], u["main_comp_used"], int(u["perm_bookbinding"]),
                    u["security_status"], u["memo"],
                    datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
                ),
            )
            imported += 1

        log_audit(conn, "CSV_IMPORT", file.filename or "password.csv", f"{imported}건 반영")
        return {"status": "imported", "count": imported}


@app.get("/api/v1/csv/export")
def export_csv(encoding: str = Query("cp949")):
    with get_db() as conn:
        users = _fetch_all_users_for_csv(conn)
        data = serialize_csv_bytes(users, encoding=encoding)
        log_audit(conn, "CSV_EXPORT", "password.csv", f"encoding={encoding}, rows={len(users)}")
    return Response(
        content=data,
        media_type="text/csv",
        headers={"Content-Disposition": 'attachment; filename="password.csv"'},
    )


@app.post("/api/v1/csv/sync-local")
def sync_to_local_drive(path: str = ""):
    with get_db() as conn:
        if not path:
            row = conn.execute("SELECT value FROM settings WHERE key='local_csv_path'").fetchone()
            path = row["value"] if row else r"G:\내 드라이브\11.PassWord\password.csv"
        saved = write_local_csv_safely(path, _fetch_all_users_for_csv(conn), encoding="cp949")
        log_audit(conn, "CSV_SYNC_LOCAL", saved, "로컬 구글드라이브 미러 동기화 완료")
        return {"status": "synced", "path": saved}


@app.get("/api/v1/audit-logs")
def list_audit_logs(limit: int = 100):
    with get_db() as conn:
        rows = conn.execute("SELECT * FROM audit_logs ORDER BY id DESC LIMIT ?", (limit,)).fetchall()
        return {"logs": [dict(r) for r in rows]}


class ActivityCreate(BaseModel):
    username: str
    main_company: str = ""
    activity_type: str = "login"  # photo_upload | file_download | doc_generate | login
    client_app: str = "audoc_pc"  # audoc_pc | audoc_portal | campro
    target_name: str = ""
    item_count: int = 1
    detail: str = ""


@app.get("/api/v1/activities")
def list_activities(username: str = "", main_company: str = "", activity_type: str = "", limit: int = 200):
    with get_db() as conn:
        sql = "SELECT * FROM activity_logs WHERE 1=1"
        params: list[Any] = []
        if username:
            sql += " AND LOWER(username) = ?"
            params.append(username.lower())
        if main_company:
            sql += " AND main_company = ?"
            params.append(main_company)
        if activity_type:
            sql += " AND activity_type = ?"
            params.append(activity_type)
        sql += " ORDER BY id DESC LIMIT ?"
        params.append(limit)
        rows = conn.execute(sql, params).fetchall()
        return {"activities": [dict(r) for r in rows]}


@app.post("/api/v1/activities")
def record_activity(payload: ActivityCreate):
    with get_db() as conn:
        ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        cur = conn.execute(
            """
            INSERT INTO activity_logs (username, main_company, activity_type, client_app, target_name, item_count, detail, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                payload.username.strip(), payload.main_company.strip(),
                payload.activity_type.strip(), payload.client_app.strip(),
                payload.target_name.strip(), max(1, int(payload.item_count or 1)),
                payload.detail.strip(), ts,
            ),
        )
        return {"id": cur.lastrowid, "status": "recorded", "created_at": ts}


# ── System Version & One-Click Update API ─────────────────────────

def _compare_semver(a: str, b: str) -> int:
    pa = [int(x) if x.isdigit() else 0 for x in str(a or "0").lstrip("vV").split(".")]
    pb = [int(x) if x.isdigit() else 0 for x in str(b or "0").lstrip("vV").split(".")]
    length = max(len(pa), len(pb), 3)
    pa += [0] * (length - len(pa))
    pb += [0] * (length - len(pb))
    for va, vb in zip(pa, pb):
        if va > vb:
            return 1
        if va < vb:
            return -1
    return 0


def _call_gas_bridge_post(conn: sqlite3.Connection, payload: dict[str, Any], timeout: int = 25) -> dict[str, Any]:
    url_row = conn.execute("SELECT value FROM settings WHERE key='gas_bridge_url'").fetchone()
    if not url_row or not str(url_row["value"] or "").strip().startswith("http"):
        raise HTTPException(status_code=400, detail="GAS 브릿지 URL이 설정되지 않았습니다.")
    key_row = conn.execute("SELECT value FROM settings WHERE key='gas_bot_api_key'").fetchone()
    body = dict(payload)
    body.setdefault("api_key", key_row["value"] if key_row else "")
    req = urllib.request.Request(
        str(url_row["value"]).strip(),
        data=json.dumps(body, ensure_ascii=False).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))



@app.get("/api/v1/health")
def health_check():
    with get_db() as conn:
        user_cnt = conn.execute("SELECT COUNT(*) FROM users").fetchone()[0]
    return {"ok": True, "status": "healthy", "version": APP_VERSION, "users": user_cnt}


@app.get("/api/v1/storage/summary")
def storage_summary(refresh: bool = False):
    with get_db() as conn:
        try:
            fn = "gasCalculateCompanyStorage" if refresh else "gasGetCompanyStorageSummary"
            args = [True, ""] if refresh else []
            res = _call_gas_bridge_post(conn, {"action": "rpc", "fn": fn, "args": args}, timeout=45 if refresh else 15)
            if res.get("ok") and isinstance(res.get("result"), dict):
                return res["result"]
            return res
        except Exception as exc:
            return {"ok": False, "error": str(exc)}

@app.get("/api/v1/system/version")
def get_system_version():
    return {
        "ok": True,
        "app_version": APP_VERSION,
        "build_date": APP_BUILD_DATE,
        "mode": "local_pc",
    }


@app.get("/api/v1/system/check-update")
def check_system_update():
    with get_db() as conn:
        try:
            remote = _call_gas_bridge_post(
                conn,
                {"action": "check_update", "client_version": APP_VERSION},
                timeout=15,
            )
        except Exception as exc:
            return {
                "ok": False,
                "current_version": APP_VERSION,
                "latest_version": APP_VERSION,
                "has_update": False,
                "error": f"업데이트 서버 연결 실패: {exc}",
            }
    latest = str(remote.get("latest_version") or remote.get("server_version") or APP_VERSION).lstrip("vV")
    has_upd = _compare_semver(latest, APP_VERSION) > 0
    return {
        "ok": bool(remote.get("ok", True)),
        "current_version": APP_VERSION,
        "latest_version": latest,
        "has_update": has_upd,
        "updated_at": remote.get("updated_at") or APP_BUILD_DATE,
        "release_notes": remote.get("release_notes") or "",
        "zip_file": remote.get("zip_file"),
        "apk_file": remote.get("apk_file"),
    }


@app.post("/api/v1/system/run-update")
def run_system_update():
    """Download latest AuDoc_Auth_Server.zip via GAS bridge chunks and apply in-place while preserving audoc_auth.db."""
    with get_db() as conn:
        info = _call_gas_bridge_post(conn, {"action": "check_update", "client_version": APP_VERSION}, timeout=15)
        if not info.get("ok"):
            raise HTTPException(status_code=502, detail=info.get("error") or "최신 버전 정보를 가져오지 못했습니다.")

        chunks = bytearray()
        offset = 0
        while True:
            res = _call_gas_bridge_post(
                conn,
                {"action": "download_update_zip_chunk", "offset": offset, "chunk_size": 1572864},
                timeout=30,
            )
            if not res.get("ok"):
                raise HTTPException(status_code=502, detail=res.get("error") or "패키지 다운로드 실패")
            b64 = res.get("data_b64") or ""
            if b64:
                chunks.extend(base64.b64decode(b64))
            if res.get("eof") or not b64:
                break
            offset = int(res.get("next_offset") or len(chunks))

        if len(chunks) < 100 or chunks[:2] != b"PK":
            raise HTTPException(status_code=502, detail="다운로드한 업데이트 파일이 올바른 ZIP 형식이 아닙니다.")

        with tempfile.TemporaryDirectory() as tmpdir:
            zip_path = Path(tmpdir) / "update.zip"
            zip_path.write_bytes(bytes(chunks))
            with zipfile.ZipFile(zip_path, "r") as zf:
                bad = zf.testzip()
                if bad:
                    raise HTTPException(status_code=502, detail=f"ZIP 무결성 오류: {bad}")
                extract_dir = Path(tmpdir) / "extracted"
                zf.extractall(extract_dir)

            src_root = extract_dir / "AuDoc_Auth_Server"
            if not src_root.is_dir():
                src_root = extract_dir

            # Backup current code files (excluding DB & old backups)
            ts = datetime.now().strftime("%Y%m%d_%H%M%S")
            bak_dir = BASE_DIR / "_update_backup" / ts
            bak_dir.mkdir(parents=True, exist_ok=True)
            for item in ("server.py", "csv_sync.py", "run_server.py", "static/index.html", "gas_bridge/Code.gs", "gas_bridge/AdminUI.html"):
                p = BASE_DIR / item
                if p.is_file():
                    dst = bak_dir / item
                    dst.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(p, dst)

            # Copy updated files while strictly preserving SQLite DB
            updated_files = 0
            for f in src_root.rglob("*"):
                if not f.is_file():
                    continue
                rel = f.relative_to(src_root)
                if rel.name.lower() == "audoc_auth.db" or "_update_backup" in rel.parts:
                    continue
                target = BASE_DIR / rel
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(f, target)
                updated_files += 1

        new_ver = str(info.get("latest_version") or APP_VERSION)
        log_audit(conn, "SYSTEM_UPDATE", f"v{new_ver}", f"원클릭 자동 패치 완료 ({updated_files}개 파일 갱신, DB 보존)")

    # Schedule clean background restart on Windows if running locally
    def _deferred_restart() -> None:
        import time
        time.sleep(1.2)
        try:
            if os.name == "nt":
                bat_path = BASE_DIR / "_restart_after_update.bat"
                bat_lines = [
                    "@echo off",
                    "timeout /t 2 /nobreak >nul",
                    f'cd /d "{BASE_DIR}"',
                    f'start "" "{sys.executable}" "{BASE_DIR / "run_server.py"}"',
                    'del "%~f0"',
                ]
                bat_content = "\r\n".join(bat_lines) + "\r\n"
                bat_path.write_bytes(bat_content.encode("cp949", errors="replace"))
                subprocess.Popen(["cmd", "/c", str(bat_path)], creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            os._exit(0)
        except Exception:
            pass

    threading.Thread(target=_deferred_restart, daemon=True).start()
    return {
        "ok": True,
        "updated_version": new_ver,
        "updated_files": updated_files,
        "message": "업데이트 적용 완료. 서버를 자동 재시작합니다.",
    }


# ── Admin Google Accounts API (v4.6.0) ───────────────────────────

class AdminAccountAdd(BaseModel):
    email: str


def _load_admin_google_accounts(conn: sqlite3.Connection) -> list[str]:
    row = conn.execute("SELECT value FROM settings WHERE key='admin_google_accounts'").fetchone()
    if not row or not row["value"]:
        return []
    try:
        items = json.loads(row["value"])
        if isinstance(items, list):
            return sorted({str(x).strip().lower() for x in items if "@" in str(x)})
    except Exception:
        pass
    return []


@app.get("/api/v1/admin-accounts")
def list_admin_accounts():
    with get_db() as conn:
        return {"ok": True, "admin_emails": _load_admin_google_accounts(conn)}


@app.post("/api/v1/admin-accounts")
def add_admin_account(payload: AdminAccountAdd):
    em = str(payload.email or "").strip().lower()
    if "@" not in em or "." not in em.split("@")[-1]:
        raise HTTPException(status_code=400, detail="올바른 구글 이메일 주소를 입력해 주세요.")
    with get_db() as conn:
        cur = _load_admin_google_accounts(conn)
        if em not in cur:
            cur.append(em)
            cur = sorted(set(cur))
            conn.execute(
                "INSERT OR REPLACE INTO settings (key, value) VALUES ('admin_google_accounts', ?)",
                (json.dumps(cur, ensure_ascii=False),),
            )
            log_audit(conn, "ADMIN_ADD", em, "오독인증서버 관리자 구글 계정 추가")
        return {"ok": True, "admin_emails": cur}


@app.delete("/api/v1/admin-accounts/{email}")
def remove_admin_account(email: str):
    em = str(email or "").strip().lower()
    with get_db() as conn:
        cur = _load_admin_google_accounts(conn)
        nxt = [x for x in cur if x != em]
        conn.execute(
            "INSERT OR REPLACE INTO settings (key, value) VALUES ('admin_google_accounts', ?)",
            (json.dumps(nxt, ensure_ascii=False),),
        )
        log_audit(conn, "ADMIN_REMOVE", em, "오독인증서버 관리자 구글 계정 제거")
        return {"ok": True, "admin_emails": nxt}
