"""
AuDoc Auth Server - Lossless password.csv (14-Column CP949/UTF-8) Sync Engine.

Maintains 100% compatibility with:
  1. AuDoc PC (audoc_app/security/license.py & auth.py)
  2. AuDoc Portal (Google Apps Script / PWA - email -> 주기업명 mapping)
  3. DriveCam Pro / CamPro (email -> 주기업명 mapping)
"""

from __future__ import annotations

import csv
import hashlib
import hmac
import io
import os
import re
import shutil
from datetime import datetime, timedelta
from typing import Any

HEADER_ROW_0 = [
    "고객정보", "", "날짜제한", "", "서류제한", "", "기업제한", "",
    "권한", "", "", "", "로그인상태", "보안상태",
]
HEADER_ROW_1 = [
    "ID", "PassWord", "제한일수", "남은일수/종료일", "서류제한개수", "서류생성수",
    "기업제한수", "기업생성수", "관리자권한", "자동(AUTO)", "사용자(USER)",
    "주기업설정횟수", "제본권한", "차단/정지",
]

DEFAULT_MASTER_CSV_FILE_ID = "1rMh7CtJo5b3G4WHc51sI9eW4Zl-o-x7L"
DEFAULT_LOCAL_CSV_CANDIDATES = [
    r"G:\내 드라이브\11.PassWord\password.csv",
    r"G:\내 드라이브\11.Password\password.csv",
    r"H:\내 드라이브\11.PassWord\password.csv",
]


def normalize_company_name(val: str) -> str:
    s = str(val or "").strip()
    s = re.sub(r"^\d+\.\s*", "", s)
    s = re.sub(r"\.lnk$", "", s, flags=re.IGNORECASE)
    return s.strip()


def is_encrypted_password_format(val: str) -> bool:
    s = str(val or "").strip()
    if s.startswith("PBKDF2$"):
        return True
    if len(s) == 64 and re.fullmatch(r"[0-9a-fA-F]{64}", s):
        return True
    return False


def hash_password(raw_pw: str) -> str:
    """Matches audoc_app/security/crypto.py: PBKDF2$100000$<salt_hex>$<dk_hex>."""
    clean = str(raw_pw or "").strip()
    if not clean:
        return ""
    if is_encrypted_password_format(clean):
        return clean
    salt = os.urandom(16).hex()
    dk = hashlib.pbkdf2_hmac("sha256", clean.encode("utf-8"), salt.encode("utf-8"), 100000).hex()
    return f"PBKDF2$100000${salt}${dk}"


def verify_password(input_pw: str, stored: str) -> bool:
    """Constant-time verification matching audoc_app/security/crypto.py."""
    inp = str(input_pw or "").strip()
    st = str(stored or "").strip()
    if not inp or not st:
        return False
    if st.startswith("PBKDF2$"):
        parts = st.split("$")
        if len(parts) == 4:
            try:
                iters = int(parts[1])
                salt = parts[2]
                expected = parts[3].lower()
                calc = hashlib.pbkdf2_hmac("sha256", inp.encode("utf-8"), salt.encode("utf-8"), iters).hex().lower()
                return hmac.compare_digest(calc, expected)
            except Exception:
                return False
    if len(st) == 64 and re.fullmatch(r"[0-9a-fA-F]{64}", st):
        calc = hashlib.sha256(inp.encode("utf-8")).hexdigest().lower()
        return hmac.compare_digest(calc, st.lower())
    return hmac.compare_digest(inp, st)


def decode_csv_bytes(raw_bytes: bytes) -> str:
    if not raw_bytes:
        return ""
    for enc in ("utf-8-sig", "cp949", "euc-kr"):
        try:
            text = raw_bytes.decode(enc)
            if "\ufffd" not in text:
                return text
        except UnicodeDecodeError:
            continue
    return raw_bytes.decode("utf-8", errors="ignore")


def parse_company_col7(raw_col7: str) -> tuple[int, list[str]]:
    s = str(raw_col7 or "").strip()
    if not s:
        return 0, []
    comps: list[str] = []
    m_paren = re.search(r"\((.*?)\)", s)
    if m_paren:
        comps = [x.strip() for x in re.split(r"[|,/]+", m_paren.group(1)) if x.strip()]
    m_num = re.match(r"^(\d+)", s)
    cnt = int(m_num.group(1)) if m_num else len(comps)
    return max(cnt, len(comps)), sorted(set(comps))


def format_company_col7(cnt: int, comps: list[str]) -> str:
    unique = sorted({c.strip() for c in comps if c and c.strip()})
    eff = max(int(cnt or 0), len(unique))
    if unique:
        return f"{eff} ({'|'.join(unique)})"
    return str(eff) if eff > 0 else ""


def parse_expiry_date(col3: str) -> str:
    m = re.search(r"(20\d{2})[.\-/](\d{1,2})[.\-/](\d{1,2})", str(col3 or ""))
    if not m:
        return ""
    return f"{int(m.group(1)):04d}-{int(m.group(2)):02d}-{int(m.group(3)):02d}"


def format_remain_col3(limit_days: int, expiry_date: str, is_admin: bool = False) -> str:
    if is_admin and limit_days == 0 and not expiry_date:
        return "0"
    if expiry_date:
        try:
            exp = datetime.strptime(expiry_date, "%Y-%m-%d").date()
            rem = max(0, (exp - datetime.now().date()).days)
            return f"{rem}일 ({expiry_date})"
        except ValueError:
            pass
    if limit_days > 0:
        exp = datetime.now().date() + timedelta(days=limit_days)
        return f"{limit_days}일 ({exp.strftime('%Y-%m-%d')})"
    return "0" if limit_days == 0 else ""


def _safe_int(val: Any) -> int:
    s = str(val or "").strip()
    if re.fullmatch(r"\d+", s):
        return int(s)
    return 0


def parse_password_csv(raw_bytes_or_text: bytes | str) -> list[dict[str, Any]]:
    """Parses AuDoc password.csv into normalized user dictionaries."""
    text = decode_csv_bytes(raw_bytes_or_text) if isinstance(raw_bytes_or_text, bytes) else str(raw_bytes_or_text)
    rows = list(csv.reader(io.StringIO(text)))
    users: list[dict[str, Any]] = []

    for idx, raw_row in enumerate(rows):
        if idx < 2 or not raw_row:
            continue
        row = list(raw_row) + [""] * max(0, 14 - len(raw_row))
        uid = str(row[0]).strip()
        if not uid or uid.lower() == "id":
            continue

        col1 = str(row[1]).strip()
        is_email = ("@" in uid) or (col1.lower().endswith(".lnk") and not is_encrypted_password_format(col1))
        col2 = str(row[2]).strip()
        col3 = str(row[3]).strip()

        # Col 2 sometimes holds a legacy memo (e.g., '전차장', '장성태') instead of a number
        limit_days = _safe_int(col2)
        memo = "" if (not col2 or re.fullmatch(r"\d+", col2)) else col2

        comp_used, sub_companies = parse_company_col7(row[7])
        expiry_date = parse_expiry_date(col3)

        col11 = str(row[11]).strip()
        main_comp_used = 0
        main_comp_limit = 0
        if "/" in col11:
            parts = col11.split("/", 1)
            main_comp_used = _safe_int(parts[0])
            main_comp_limit = _safe_int(parts[1])
        else:
            main_comp_limit = _safe_int(col11)

        users.append({
            "username": uid,
            "account_type": "portal_email" if is_email else "audoc_pc",
            "password_hash": "" if is_email else col1,
            "main_company": normalize_company_name(col1) if is_email else "",
            "limit_days": limit_days,
            "expiry_date": expiry_date,
            "remain_str": col3,
            "doc_limit": _safe_int(row[4]),
            "doc_used": _safe_int(row[5]),
            "comp_limit": _safe_int(row[6]),
            "comp_used": comp_used,
            "sub_companies": sub_companies,
            "perm_admin": str(row[8]).strip() == "1",
            "perm_auto": str(row[9]).strip() == "1",
            "perm_user": str(row[10]).strip().startswith("1"),
            "main_comp_limit": main_comp_limit,
            "main_comp_used": main_comp_used,
            "perm_bookbinding": str(row[12]).strip() == "1",
            "security_status": str(row[13]).strip(),
            "memo": memo,
        })
    return users


def export_users_to_csv_rows(users: list[dict[str, Any]]) -> list[list[str]]:
    """Serializes user dicts back to exact 14-column password.csv rows."""
    rows: list[list[str]] = [list(HEADER_ROW_0), list(HEADER_ROW_1)]
    for u in users:
        is_email = u.get("account_type") == "portal_email" or "@" in str(u.get("username", ""))
        col0 = str(u.get("username", "")).strip()
        col1 = str(u.get("main_company", "")).strip() if is_email else str(u.get("password_hash", "")).strip()

        if is_email:
            rows.append([
                col0, col1, "", "", "", "", "", "",
                "1" if u.get("perm_admin") else "",
                "1" if u.get("perm_auto") else "",
                "1" if u.get("perm_user") else "",
                "",
                "1" if u.get("perm_bookbinding") else "",
                str(u.get("security_status", "")).strip(),
            ])
            continue

        limit_days = int(u.get("limit_days") or 0)
        memo = str(u.get("memo") or "").strip()
        col2 = str(limit_days) if limit_days > 0 else (memo if memo else ("0" if u.get("perm_admin") else ""))
        col3 = format_remain_col3(limit_days, str(u.get("expiry_date") or ""), bool(u.get("perm_admin")))
        if not col3 and u.get("remain_str"):
            col3 = str(u.get("remain_str"))

        doc_limit = int(u.get("doc_limit") or 0)
        doc_used = int(u.get("doc_used") or 0)
        comp_limit = int(u.get("comp_limit") or 0)
        subs = u.get("sub_companies") or []
        comp_used = max(int(u.get("comp_used") or 0), len(subs))

        mc_limit = int(u.get("main_comp_limit") or 0)
        mc_used = int(u.get("main_comp_used") or 0)
        if mc_used > 0 and mc_limit > 0:
            col11 = f"{mc_used}/{mc_limit}"
        elif mc_limit > 0:
            col11 = str(mc_limit)
        else:
            col11 = ""

        rows.append([
            col0,
            col1,
            col2,
            col3 if (limit_days > 0 or u.get("expiry_date") or u.get("perm_admin")) else "",
            str(doc_limit) if (doc_limit > 0 or u.get("perm_admin")) else "",
            str(doc_used) if (doc_used > 0 or doc_limit > 0 or u.get("perm_admin")) else "",
            str(comp_limit) if (comp_limit > 0 or u.get("perm_admin")) else "",
            format_company_col7(comp_used, subs),
            "1" if u.get("perm_admin") else "",
            "1" if u.get("perm_auto") else "",
            "1" if u.get("perm_user") else "",
            col11,
            "1" if u.get("perm_bookbinding") else "",
            str(u.get("security_status", "")).strip(),
        ])
    return rows


def serialize_csv_bytes(users: list[dict[str, Any]], encoding: str = "cp949") -> bytes:
    rows = export_users_to_csv_rows(users)
    buf = io.StringIO(newline="")
    csv.writer(buf).writerows(rows)
    text = buf.getvalue()
    if encoding.lower() in ("cp949", "euc-kr"):
        try:
            return text.encode("cp949")
        except UnicodeEncodeError:
            return text.encode("utf-8-sig")
    return text.encode("utf-8-sig")


def find_local_csv_path(configured_path: str = "") -> str | None:
    candidates = ([configured_path] if configured_path else []) + DEFAULT_LOCAL_CSV_CANDIDATES
    for p in candidates:
        if p and os.path.isfile(p):
            return p
    return None


def write_local_csv_safely(path: str, users: list[dict[str, Any]], encoding: str = "cp949") -> str:
    """Writes password.csv with automatic timestamped backup in _backup/."""
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    if os.path.isfile(path):
        bak_dir = os.path.join(os.path.dirname(os.path.abspath(path)), "_auth_server_backup")
        os.makedirs(bak_dir, exist_ok=True)
        ts = datetime.now().strftime("%Y%m%d_%H%M%S")
        shutil.copy2(path, os.path.join(bak_dir, f"password_{ts}.csv"))
    data = serialize_csv_bytes(users, encoding=encoding)
    with open(path, "wb") as f:
        f.write(data)
    return path
