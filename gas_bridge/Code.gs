/**
 * 오독인증서버 (AuDoc Auth Server) - Google Apps Script 클라우드 브릿지 v4
 *
 * 기능:
 * 1. 구글 드라이브 마스터 password.csv 자동 불러오기 · 백업 · 즉시 저장
 * 2. 주기업·이메일 등록/수정/정지/삭제 시 구글 캘린더 계정별·다중 캘린더 권한(편집 writer / 보기전용 reader / 권한없음 none) 자동 부여·변경·회수
 *    ※ GAS 편집기 좌측 [서비스(+)]에서 "Google Calendar API" (식별자: Calendar, v3) 추가 필요
 * 3. 계정별 · 주기업별 상세 활동 관리 (사진 업로드 / 파일 다운로드 / 서류 생성 / 로그인)
 * 4. 드라이브 사진공유폴더(5.1.PHOTO) · 주기업 공유폴더(1_1.AuDoc 구매업체) 최근 업로드 현황 스캔
 * 5. PC용 / 모바일(APK) 앱 다운로드 링크 중앙 관리
 */

const APP_VERSION = "5.1.0";
const PATCH_MANIFEST_FILENAME = "patch_manifest.json";
const APP_BUILD_DATE = "2027-01-03";
const COMPANIES_CACHE_TTL_SEC = 180;
const STORAGE_MAX_SCAN_MS = 50000;
const STORAGE_MAX_DEPTH = 12;
const AUTH_SERVER_FOLDER_ID = "1B7ypErB_tPF_pD4LkCG53Bnabcbbg0wF"; // 10.Program > 13.AuDoc_Auth_Server (마스터 백업)
const DEPLOY_INSTALL_FOLDER_ID = "1B7ypErB_tPF_pD4LkCG53Bnabcbbg0wF"; // G:\내 드라이브\10.Program\13.AuDoc_Auth_Server (PC/모바일 최종 설치·패치 통합 폴더)
const VERSION_MANIFEST_FILENAME = "version_manifest.json";
const MASTER_CSV_FILE_ID = "1rMh7CtJo5b3G4WHc51sI9eW4Zl-o-x7L";
const PHOTO_ROOT_FOLDER_ID = "1p2isDohLhGPl5HXnaHhqMiGY6TPtIwwq";
const BUYER_ROOT_FOLDER_ID = "1Ihh9SvkviB85xsq1bWbHDpxkY34m73qA";
const ACTIVITY_DB_FILENAME = "audoc_auth_activity_db.json";
const AUTH_META_FILENAME = "audoc_auth_meta.json";
const ACTIVITY_RETENTION_DAYS = 90; // 최근 3개월(90일)만 자동 보관
const BOT_API_KEY = "LOTUSBOT_SECRET_CHANGE_ME"; // 로터스봇·캠프로 연동용 API 키
const ADMIN_CONSOLE_PASSWORD = ""; // (구버전 호환용, v4.8.0부터 이메일 6자리 OTP 보안 로그인 기본 활성화)
const REQUIRE_ADMIN_LOGIN = true; // v4.8.0: 오독캠·오독포털 동일 6자리 이메일 OTP + 30일 자동 로그인
const SUPER_ADMIN_EMAILS = [
  "getstock2005@gmail.com",
  "getstock2006@gmail.com",
];
const ADMIN_EMAILS = [
  "getstock2005@gmail.com",
  "getstock2006@gmail.com",
];

function doGet(e) {
  const action = (e && e.parameter && e.parameter.action) ? String(e.parameter.action) : "";
  if (action === "export_csv") {
    assertAdmin_();
    return ContentService.createTextOutput(readMasterCsvText_()).setMimeType(ContentService.MimeType.CSV);
  }
  if (action === "check_update") {
    const cv = (e && e.parameter && e.parameter.client_version) ? String(e.parameter.client_version) : "";
    return jsonOut_(gasCheckAppUpdate(cv));
  }
  if (action === "health" || action === "ping") {
    return jsonOut_({
      ok: true,
      status: "healthy",
      app_version: APP_VERSION,
      build_date: APP_BUILD_DATE,
      firestore_configured: isFirestoreConfigured_(),
      server_time: Utilities.formatDate(new Date(), "Asia/Seoul", "yyyy-MM-dd HH:mm:ss"),
    });
  }
  if (action === "checkPcAppUpdate") {
    const cv = (e && e.parameter && e.parameter.currentVersion) ? String(e.parameter.currentVersion) : "";
    return jsonOut_(handleCheckPcAppUpdate_(cv));
  }
  return HtmlService.createHtmlOutputFromFile("AdminUI")
    .setTitle("오독인증서버 (AuDoc Auth Server)")
    .addMetaTag("viewport", "width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no")
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

function normalizeLoginEmail_(raw) {
  let s = String(raw || "").trim().toLowerCase();
  if (!s) return "";
  if (s.indexOf("@") === -1) {
    s = s + "@gmail.com";
  }
  return s;
}

function isSuperAdminEmail_(email) {
  const norm = normalizeLoginEmail_(email);
  if (!norm) return false;
  return normalizeAdminEmailList_(SUPER_ADMIN_EMAILS).indexOf(norm) !== -1;
}

function isAllowedAdminEmail_(email, meta) {
  const norm = normalizeLoginEmail_(email);
  if (!norm) return false;
  if (isSuperAdminEmail_(norm)) return true;
  const allowed = getAllowedAdminEmails_(meta || readAuthMeta_());
  return allowed.indexOf(norm) !== -1;
}

function getAdminSessionRecord_(token) {
  const t = String(token || "").trim();
  if (!t || t.length < 16) return null;
  try {
    const raw = PropertiesService.getScriptProperties().getProperty("ADMIN_SESS_" + t);
    if (!raw) return null;
    const rec = JSON.parse(raw);
    if (!rec || !rec.email) return null;
    const exp = Number(rec.expires_at || 0);
    if (exp && Date.now() > exp) {
      PropertiesService.getScriptProperties().deleteProperty("ADMIN_SESS_" + t);
      return null;
    }
    return rec;
  } catch (_) {
    return null;
  }
}

function gasGetAuthConfig() {
  const meta = readAuthMeta_();
  const activeEmail = getCurrentActiveUserEmail_();
  return {
    ok: true,
    app_version: APP_VERSION,
    build_date: APP_BUILD_DATE,
    require_login: Boolean(REQUIRE_ADMIN_LOGIN),
    require_password: Boolean(ADMIN_CONSOLE_PASSWORD && String(ADMIN_CONSOLE_PASSWORD).trim()),
    calendar_api_ready: isCalendarApiReady_(),
    current_user_email: activeEmail,
    is_super_admin: isSuperAdminEmail_(activeEmail),
    owner_email: getEffectiveOwnerEmail_(),
    super_admin_emails: normalizeAdminEmailList_(SUPER_ADMIN_EMAILS),
    admin_emails: getDynamicAdminEmails_(meta),
    static_admin_emails: normalizeAdminEmailList_(ADMIN_EMAILS),
  };
}

function gasRequestAdminOtp(rawEmail) {
  try {
    const email = normalizeLoginEmail_(rawEmail);
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return { ok: false, error: "올바른 구글 아이디 또는 이메일 주소를 입력해 주세요." };
    }
    const meta = readAuthMeta_();
    if (!isAllowedAdminEmail_(email, meta)) {
      return {
        ok: false,
        denied: true,
        email: email,
        error: "오독인증서버에 등록되지 않은 계정입니다. 최고관리자(getstock2005@gmail.com)에게 관리자 등록을 요청해 주세요.",
      };
    }
    const code = String(Math.floor(100000 + Math.random() * 900000));
    const cache = CacheService.getScriptCache();
    cache.put("ADMIN_OTP_" + email, JSON.stringify({ code: code, tries: 0, issued: Date.now() }), 600);

    const isSuper = isSuperAdminEmail_(email);
    const roleLabel = isSuper ? "최고권한 관리자" : "등록 관리자";
    const subject = "[오독인증서버] 관리자 로그인 인증번호: " + code;
    const htmlBody =
      '<div style="font-family:Pretendard,Apple SD Gothic Neo,Malgun Gothic,sans-serif;max-width:480px;margin:0 auto;padding:24px;border:1px solid #e2e8f0;border-radius:16px;background:#ffffff;">' +
      '<div style="font-size:12px;font-weight:700;color:#2563eb;letter-spacing:0.8px;">AUDOC AUTH SERVER · SECURITY GATE</div>' +
      '<h2 style="margin:8px 0 12px;font-size:20px;color:#0f172a;">오독인증서버 로그인 인증번호</h2>' +
      '<p style="font-size:14px;color:#334155;line-height:1.6;margin:0 0 16px;">요청 계정: <b>' + email + '</b> (' + roleLabel + ')<br/>아래 6자리 인증번호를 10분 이내에 입력해 주세요.</p>' +
      '<div style="text-align:center;padding:18px;border-radius:12px;background:#eff6ff;border:1.5px solid #bfdbfe;font-size:32px;font-weight:800;letter-spacing:8px;color:#1d4ed8;">' + code + '</div>' +
      '<p style="font-size:12px;color:#64748b;margin:16px 0 0;">본인이 요청하지 않은 경우 이 메일을 무시하세요. 5회 이상 오입력 시 인증번호는 자동 폐기됩니다.</p>' +
      '</div>';
    const textBody = "[오독인증서버] 로그인 인증번호: " + code + "\n요청 계정: " + email + " (" + roleLabel + ")\n10분 이내에 입력해 주세요.";
    MailApp.sendEmail({ to: email, subject: subject, body: textBody, htmlBody: htmlBody });

    return {
      ok: true,
      email: email,
      is_super_admin: isSuper,
      expires_sec: 600,
    };
  } catch (err) {
    return { ok: false, error: "인증번호 발송 오류: " + String(err && err.message ? err.message : err) };
  }
}

function gasVerifyAdminOtp(rawEmail, otpCode, keepLogin) {
  try {
    const email = normalizeLoginEmail_(rawEmail);
    const inputCode = String(otpCode || "").replace(/\s+/g, "").trim();
    if (!email || !inputCode) {
      return { ok: false, error: "이메일과 6자리 인증번호를 모두 입력해 주세요." };
    }
    const meta = readAuthMeta_();
    if (!isAllowedAdminEmail_(email, meta)) {
      return { ok: false, denied: true, email: email, error: "등록되지 않은 관리자 계정입니다." };
    }
    const cache = CacheService.getScriptCache();
    const cacheKey = "ADMIN_OTP_" + email;
    const raw = cache.get(cacheKey);
    if (!raw) {
      return { ok: false, error: "인증번호가 만료되었거나 발급되지 않았습니다. 다시 발급받아 주세요." };
    }
    const rec = JSON.parse(raw);
    if (rec.code !== inputCode) {
      rec.tries = Number(rec.tries || 0) + 1;
      if (rec.tries >= 5) {
        cache.remove(cacheKey);
        return { ok: false, error: "인증번호 5회 오입력으로 코드가 폐기되었습니다. 새로 발급받아 주세요." };
      }
      cache.put(cacheKey, JSON.stringify(rec), 600);
      return { ok: false, error: "인증번호가 일치하지 않습니다. (" + rec.tries + "/5회)" };
    }
    cache.remove(cacheKey);

    const isSuper = isSuperAdminEmail_(email);
    const days = (keepLogin === false) ? 0.5 : 30;
    const expiresAt = Date.now() + Math.round(days * 86400000);
    const token = "au_" + Utilities.getUuid().replace(/-/g, "") + "_" + String(Math.floor(100000 + Math.random() * 900000));
    const sessObj = {
      email: email,
      is_super_admin: isSuper,
      created_at: Date.now(),
      expires_at: expiresAt,
    };
    PropertiesService.getScriptProperties().setProperty("ADMIN_SESS_" + token, JSON.stringify(sessObj));

    // 로그인 활동 이력 자동 기록 (비차단)
    try {
      withScriptLock_(function () {
        const db = readActivityDb_();
        const nowStr = Utilities.formatDate(new Date(), "Asia/Seoul", "yyyy-MM-dd HH:mm:ss");
        db.activities.unshift({
          id: "act_" + Date.now() + "_" + Math.floor(Math.random() * 1000),
          time: nowStr,
          userId: email,
          mainCompany: "오독인증서버",
          type: "login",
          app: "audoc_auth_server",
          target: isSuper ? "최고관리자 OTP 로그인" : "등록관리자 OTP 로그인",
          count: 1,
          detail: keepLogin === false ? "세션 12시간 유지" : "자동 로그인 30일 유지",
        });
        db.activities = pruneActivitiesByDays_(db.activities, db.retentionDays);
        writeActivityDb_(db);
      }, 4000);
    } catch (_) {}

    return {
      ok: true,
      token: token,
      email: email,
      is_super_admin: isSuper,
      expires_at: expiresAt,
      expires_days: days,
    };
  } catch (err) {
    return { ok: false, error: "인증 확인 오류: " + String(err && err.message ? err.message : err) };
  }
}

function gasVerifyAdminSession(token) {
  try {
    const rec = getAdminSessionRecord_(token);
    if (!rec) {
      return { ok: false, reason: "expired_or_missing" };
    }
    const meta = readAuthMeta_();
    if (!isAllowedAdminEmail_(rec.email, meta)) {
      try { PropertiesService.getScriptProperties().deleteProperty("ADMIN_SESS_" + String(token || "").trim()); } catch (_) {}
      return { ok: false, denied: true, email: rec.email, reason: "revoked" };
    }
    return {
      ok: true,
      email: rec.email,
      is_super_admin: isSuperAdminEmail_(rec.email),
      expires_at: rec.expires_at,
    };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
}

function gasLogoutAdminSession(token) {
  try {
    const t = String(token || "").trim();
    if (t) {
      PropertiesService.getScriptProperties().deleteProperty("ADMIN_SESS_" + t);
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

function gasGetAdminAccounts() {
  try {
    assertAdmin_();
    const meta = readAuthMeta_();
    return {
      ok: true,
      owner_email: getEffectiveOwnerEmail_(),
      current_user_email: getCurrentActiveUserEmail_(),
      super_admin_emails: normalizeAdminEmailList_(SUPER_ADMIN_EMAILS),
      static_admin_emails: normalizeAdminEmailList_(ADMIN_EMAILS),
      admin_emails: getDynamicAdminEmails_(meta),
      allowed_all: getAllowedAdminEmails_(meta),
    };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

function gasSaveAdminAccounts(emailList, sessionToken) {
  try {
    assertAdmin_();
    // 최고관리자(getstock2005@gmail.com, getstock2006@gmail.com) 권한 검증
    const sess = getAdminSessionRecord_(sessionToken);
    const callerEmail = (sess && sess.email) ? sess.email : getCurrentActiveUserEmail_();
    if (callerEmail && !isSuperAdminEmail_(callerEmail)) {
      return {
        ok: false,
        error: "관리자 계정 추가/삭제는 최고권한 관리자(getstock2005@gmail.com, getstock2006@gmail.com)만 가능합니다.",
      };
    }
    const prevMeta = readAuthMeta_();
    const superSet = normalizeAdminEmailList_(SUPER_ADMIN_EMAILS);
    const cleaned = normalizeAdminEmailList_(emailList).filter(function (e) {
      return superSet.indexOf(e) === -1;
    });
    prevMeta.adminEmails = cleaned;
    writeAuthMeta_(prevMeta);
    return {
      ok: true,
      owner_email: getEffectiveOwnerEmail_(),
      current_user_email: callerEmail || getCurrentActiveUserEmail_(),
      super_admin_emails: superSet,
      static_admin_emails: normalizeAdminEmailList_(ADMIN_EMAILS),
      admin_emails: cleaned,
      allowed_all: getAllowedAdminEmails_(prevMeta),
      updated_at: Utilities.formatDate(new Date(), "Asia/Seoul", "yyyy-MM-dd HH:mm:ss"),
    };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

function gasVerifyAdminPassword(inputPw) {
  const expected = String(ADMIN_CONSOLE_PASSWORD || "").trim();
  if (!expected) return { ok: true };
  if (String(inputPw || "").trim() === expected) return { ok: true };
  return { ok: false, error: "관리자 비밀번호가 일치하지 않습니다." };
}

function gasLoadMasterCsv() {
  try {
    assertAdmin_();
    const file = DriveApp.getFileById(MASTER_CSV_FILE_ID);
    const loaded = loadMasterCsvAndMetaDual_();
    return {
      ok: true,
      csv_text: loaded.csv_text,
      meta: loaded.meta,
      db_source: loaded.db_source,
      firestore_configured: isFirestoreConfigured_(),
      calendar_api_ready: isCalendarApiReady_(),
      owner_email: getEffectiveOwnerEmail_(),
      current_user_email: getCurrentActiveUserEmail_(),
      static_admin_emails: normalizeAdminEmailList_(ADMIN_EMAILS),
      file_name: file.getName(),
      updated_at: loaded.updated_at || Utilities.formatDate(file.getLastUpdated(), "Asia/Seoul", "yyyy-MM-dd HH:mm:ss"),
    };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

function gasSaveMasterCsv(csvText, metaObj) {
  try {
    assertAdmin_();
    const clean = String(csvText || "");
    if (!clean.trim() || clean.indexOf("\uFFFD") >= 0) {
      throw new Error("CSV 데이터 손상 또는 빈 파일이 감지되어 저장을 중단했습니다.");
    }
    let prevCsvText = "";
    let prevMeta = null;
    let mergedMeta = null;
    withScriptLock_(function () {
      prevCsvText = readMasterCsvText_();
      prevMeta = readAuthMeta_();
      mergedMeta = mergeAuthMeta_(prevMeta, metaObj);

      backupMasterCsv_();
      saveMasterCsvText_(clean);
      if (metaObj && typeof metaObj === "object") {
        writeAuthMeta_(mergedMeta);
      }
    }, 10000);

    let calendarSync = { enabled: false, api_ready: isCalendarApiReady_(), granted: [], revoked: [], skipped: [], errors: [] };
    if (mergedMeta && mergedMeta.calendarSyncEnabled !== false) {
      try {
        calendarSync = syncCalendarPermissionsFromCsvDiff_(prevCsvText, clean, prevMeta, mergedMeta);
      } catch (calErr) {
        calendarSync.errors.push({ email: "calendar_sync", error: String(calErr) });
      }
    }

    let firestoreSync = { configured: isFirestoreConfigured_(), ok: false, skipped: true };
    if (firestoreSync.configured) {
      try {
        firestoreSync = syncSnapshotToFirestore_(clean, mergedMeta);
      } catch (fsErr) {
        firestoreSync = { configured: true, ok: false, error: String(fsErr && fsErr.message ? fsErr.message : fsErr) };
      }
    }

    return {
      ok: true,
      updated_at: Utilities.formatDate(new Date(), "Asia/Seoul", "yyyy-MM-dd HH:mm:ss"),
      calendar_sync: calendarSync,
      firestore_sync: firestoreSync,
    };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

function gasSaveAuthMeta(metaObj) {
  try {
    assertAdmin_();
    let firestoreSync = { configured: isFirestoreConfigured_(), ok: false, skipped: true };
    if (metaObj && typeof metaObj === "object") {
      const merged = mergeAuthMeta_(readAuthMeta_(), metaObj);
      writeAuthMeta_(merged);
      if (firestoreSync.configured) {
        try {
          firestoreSync = syncMetaOnlyToFirestore_(merged);
        } catch (fsErr) {
          firestoreSync = { configured: true, ok: false, error: String(fsErr && fsErr.message ? fsErr.message : fsErr) };
        }
      }
    }
    return {
      ok: true,
      updated_at: Utilities.formatDate(new Date(), "Asia/Seoul", "yyyy-MM-dd HH:mm:ss"),
      firestore_sync: firestoreSync,
    };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

/**
 * 관리자 소유 구글 캘린더 목록 조회 (주기업 캘린더 연결 UI용)
 */
function gasListGoogleCalendars() {
  try {
    assertAdmin_();
    const apiReady = isCalendarApiReady_();
    const items = listOwnedCalendars_();
    return {
      ok: true,
      api_ready: apiReady,
      calendars: items,
      updated_at: Utilities.formatDate(new Date(), "Asia/Seoul", "yyyy-MM-dd HH:mm:ss"),
    };
  } catch (err) {
    return { ok: false, api_ready: isCalendarApiReady_(), calendars: [], error: String(err) };
  }
}

/**
 * 현재 password.csv 기준 전체(또는 특정 주기업) 캘린더 편집 권한 일괄 동기화
 */
function gasSyncAllCalendarPermissions(targetCompanyName, metaObj) {
  try {
    assertAdmin_();
    if (!isCalendarApiReady_()) {
      return {
        ok: false,
        api_ready: false,
        error: "Google Calendar API 고급 서비스가 활성화되지 않았습니다. GAS 편집기 좌측 [서비스(+)]에서 'Google Calendar API'를 추가해 주세요.",
      };
    }
    const mergedMeta = mergeAuthMeta_(readAuthMeta_(), metaObj);
    if (metaObj && typeof metaObj === "object") {
      writeAuthMeta_(mergedMeta);
    }
    const csvText = readMasterCsvText_();
    const entries = extractEmailUsersFromCsv_(csvText);
    const filterKey = targetCompanyName ? normalizeCompanyKey_(targetCompanyName) : "";
    const result = {
      ok: true,
      api_ready: true,
      granted: [],
      revoked: [],
      already_ok: [],
      skipped: [],
      errors: [],
    };
    const ownedCals = listOwnedCalendars_();

    for (let i = 0; i < entries.length; i++) {
      const item = entries[i];
      const userComps = getUserMainCompanies_(item.email, item.main_company, mergedMeta);
      if (filterKey && !userComps.some(function (cn) { return normalizeCompanyKey_(cn) === filterKey; })) continue;
      const calMap = getEffectiveUserCalendarMap_(item.email, item.main_company, item.suspended, mergedMeta, ownedCals);
      const calIds = Object.keys(calMap);
      if (calIds.length === 0) {
        result.skipped.push({
          email: item.email,
          company: item.main_company || "",
          reason: item.main_company ? "일치하는 주기업 캘린더 없음" : "주기업·개별 캘린더 미지정",
        });
        continue;
      }
      for (let j = 0; j < calIds.length; j++) {
        const cid = calIds[j];
        const target = calMap[cid];
        const desiredRole = target.role;
        if (desiredRole === "none") {
          const rv = revokeCalendarWriter_(cid, item.email);
          if (rv.ok) {
            if (rv.changed) result.revoked.push({ email: item.email, company: item.main_company, calendar: target.summary, role: "none" });
            else result.already_ok.push({ email: item.email, company: item.main_company, calendar: target.summary, status: "권한 없음(정상)" });
          } else {
            result.errors.push({ email: item.email, company: item.main_company, calendar: target.summary, error: rv.error });
          }
        } else {
          const gr = setCalendarUserRole_(cid, item.email, desiredRole);
          if (gr.ok) {
            if (gr.changed) result.granted.push({ email: item.email, company: item.main_company, calendar: target.summary, role: desiredRole });
            else result.already_ok.push({ email: item.email, company: item.main_company, calendar: target.summary, status: desiredRole === "reader" ? "보기전용 유지" : "편집권한 유지" });
          } else {
            result.errors.push({ email: item.email, company: item.main_company, calendar: target.summary, error: gr.error });
          }
        }
      }
    }
    return result;
  } catch (err) {
    return { ok: false, api_ready: isCalendarApiReady_(), error: String(err) };
  }
}

/**
 * 특정 이메일 계정 1명의 다중 구글 캘린더 권한을 즉시 강제 동기화
 */
function gasSyncUserCalendarMatrix(email, userMatrixMap, metaObj) {
  try {
    assertAdmin_();
    if (!isCalendarApiReady_()) {
      return {
        ok: false,
        api_ready: false,
        error: "Google Calendar API 고급 서비스가 활성화되지 않았습니다. GAS 편집기 좌측 [서비스(+)]에서 'Google Calendar API'를 추가해 주세요.",
      };
    }
    const cleanEmail = String(email || "").trim().toLowerCase();
    if (!isValidEmail_(cleanEmail)) {
      return { ok: false, api_ready: true, error: "유효한 이메일 주소가 아닙니다: " + email };
    }
    const mergedMeta = mergeAuthMeta_(readAuthMeta_(), metaObj);
    if (!mergedMeta.userCalendarMatrix || typeof mergedMeta.userCalendarMatrix !== "object") {
      mergedMeta.userCalendarMatrix = {};
    }
    if (userMatrixMap && typeof userMatrixMap === "object") {
      const cleanRow = {};
      Object.keys(userMatrixMap).forEach(function (cid) {
        const k = String(cid || "").trim();
        if (!k) return;
        cleanRow[k] = normalizeCalendarRole_(userMatrixMap[cid]);
      });
      mergedMeta.userCalendarMatrix[cleanEmail] = cleanRow;
    }
    writeAuthMeta_(mergedMeta);

    const ownedCals = listOwnedCalendars_();
    const calById = {};
    ownedCals.forEach(function (c) {
      if (c && c.id) calById[c.id] = c.summary || c.id;
    });

    const csvText = readMasterCsvText_();
    const entries = extractEmailUsersFromCsv_(csvText);
    const matchedEntry = entries.find(function (e) { return e.email === cleanEmail; }) || null;
    const isSuspended = Boolean(matchedEntry && matchedEntry.suspended);
    const mainCompany = matchedEntry ? matchedEntry.main_company : "";

    const calMap = getEffectiveUserCalendarMap_(cleanEmail, mainCompany, isSuspended, mergedMeta, ownedCals);
    const result = {
      ok: true,
      api_ready: true,
      email: cleanEmail,
      granted: [],
      revoked: [],
      already_ok: [],
      errors: [],
    };

    Object.keys(calMap).forEach(function (cid) {
      const target = calMap[cid];
      const calName = target.summary || calById[cid] || cid;
      if (target.role === "none") {
        const rv = revokeCalendarWriter_(cid, cleanEmail);
        if (rv.ok) {
          if (rv.changed) result.revoked.push({ email: cleanEmail, calendar: calName, role: "none" });
          else result.already_ok.push({ email: cleanEmail, calendar: calName, status: "권한없음 유지" });
        } else {
          result.errors.push({ email: cleanEmail, calendar: calName, error: rv.error });
        }
      } else {
        const gr = setCalendarUserRole_(cid, cleanEmail, target.role);
        if (gr.ok) {
          if (gr.changed) result.granted.push({ email: cleanEmail, calendar: calName, role: target.role });
          else result.already_ok.push({ email: cleanEmail, calendar: calName, status: target.role === "reader" ? "보기전용 유지" : "편집 유지" });
        } else {
          result.errors.push({ email: cleanEmail, calendar: calName, error: gr.error });
        }
      }
    });

    return result;
  } catch (err) {
    return { ok: false, api_ready: isCalendarApiReady_(), error: String(err) };
  }
}

/**
 * 구글 드라이브 '1_1.AuDoc 구매업체' 폴더에서 번호가 붙은 실제 주기업(1.xxx ~ N.xxx, 바로가기 포함)만
 * 추출하고 각 주기업의 하위기업 폴더 목록을 실시간으로 읽어옵니다.
 * - 'A.선임서류', 'B.계약서...' 등 숫자로 시작하지 않는 폴더는 자동 제외
 * - '1.로터스커넥션' 같은 구글 드라이브 바로가기(shortcut)도 대상 폴더로 자동 추적
 */
function gasLoadCompaniesFromDrive(forceRefresh) {
  try {
    assertAdmin_();
    const cacheKey = "audoc_drive_companies_v481";
    if (!forceRefresh) {
      try {
        const cached = CacheService.getScriptCache().get(cacheKey);
        if (cached) {
          const parsed = JSON.parse(cached);
          if (parsed && parsed.ok && Array.isArray(parsed.companies)) {
            parsed.from_cache = true;
            return parsed;
          }
        }
      } catch (ce) {}
    }
    const root = DriveApp.getFolderById(BUYER_ROOT_FOLDER_ID);
    const companies = [];
    const seenIds = {};

    const readSubFolders_ = function (targetFolder) {
      const subs = [];
      const seenSub = {};
      try {
        const subIt = targetFolder.getFolders();
        while (subIt.hasNext()) {
          const sf = subIt.next();
          const sn = String(sf.getName() || "").trim();
          if (!sn || sn.charAt(0) === "_" || sn.charAt(0) === ".") continue;
          if (!seenSub[sn]) { seenSub[sn] = true; subs.push(sn); }
        }
      } catch (e1) {}
      try {
        const subFileIt = targetFolder.getFiles();
        while (subFileIt.hasNext()) {
          const f = subFileIt.next();
          if (f.getMimeType() === "application/vnd.google-apps.shortcut") {
            const tMime = f.getTargetMimeType ? f.getTargetMimeType() : "";
            if (tMime && tMime !== "application/vnd.google-apps.folder") continue;
            const sn = String(f.getName() || "").trim().replace(/\.lnk$/i, "").trim();
            if (!sn || sn.charAt(0) === "_" || sn.charAt(0) === ".") continue;
            if (!seenSub[sn]) { seenSub[sn] = true; subs.push(sn); }
          }
        }
      } catch (e2) {}
      subs.sort(function (a, b) { return a.localeCompare(b, "ko", { numeric: true }); });
      return subs;
    };

    const addMainCompany_ = function (rawName, targetFolder, isShortcut) {
      const parsed = parseNumericMainCompanyName_(rawName);
      if (!parsed) return; // 숫자로 시작하고 한글 기업명이 포함된 폴더만 주기업으로 인정 (영문·일반파일 제외)
      const folderId = targetFolder.getId();
      if (seenIds[folderId]) return;
      seenIds[folderId] = true;
      companies.push({
        id: "drv_" + folderId,
        sortNum: parsed.sortNum,
        folderName: parsed.rawName,
        name: parsed.cleanName,
        contact: "",
        memo: isShortcut ? "구글 드라이브 바로가기 주기업 (ID 고정)" : "구글 드라이브 실시간 동기화 (ID 고정)",
        subCompanies: readSubFolders_(targetFolder),
      });
    };

    // 1) 일반 주기업 폴더 (예: 2.퍼스트아이앤씨, 3.넷원시스템, 4.한국관리)
    const mainIt = root.getFolders();
    while (mainIt.hasNext()) {
      const mFolder = mainIt.next();
      addMainCompany_(mFolder.getName(), mFolder, false);
    }

    // 2) 바로가기 주기업 폴더 (예: 1.로터스커넥션)
    const fileIt = root.getFiles();
    while (fileIt.hasNext()) {
      const f = fileIt.next();
      if (f.getMimeType() === "application/vnd.google-apps.shortcut") {
        const rawName = String(f.getName() || "").trim();
        if (!/^\d+\./.test(rawName)) continue;
        try {
          const targetId = f.getTargetId();
          if (targetId) {
            const targetFolder = DriveApp.getFolderById(targetId);
            addMainCompany_(rawName, targetFolder, true);
          }
        } catch (scErr) {
          // 바로가기 대상 폴더 접근 권한이 없더라도 주기업 항목은 표시
          const normalizedRaw = rawName.replace(/\.lnk$/i, "").trim();
          const m = normalizedRaw.match(/^(\d+)\.\s*(.+)$/);
          if (m) {
            companies.push({
              id: "drv_sc_" + f.getId(),
              sortNum: parseInt(m[1], 10),
              folderName: normalizedRaw,
              name: m[2].trim().replace(/\.lnk$/i, "").trim(),
              contact: "",
              memo: "바로가기 주기업 (대상 폴더 접근 확인 필요)",
              subCompanies: [],
            });
          }
        }
      }
    }

    companies.sort(function (a, b) {
      if (a.sortNum !== b.sortNum) return a.sortNum - b.sortNum;
      return a.name.localeCompare(b.name, "ko", { numeric: true });
    });

    const resObj = {
      ok: true,
      companies: companies,
      updated_at: Utilities.formatDate(new Date(), "Asia/Seoul", "yyyy-MM-dd HH:mm:ss"),
      from_cache: false,
    };
    try {
      const jsonStr = JSON.stringify(resObj);
      if (jsonStr.length < 95000) {
        CacheService.getScriptCache().put(cacheKey, jsonStr, COMPANIES_CACHE_TTL_SEC);
      }
    } catch (ce) {}
    return resObj;
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

function gasLoadActivityData() {
  try {
    assertAdmin_();
    const data = readActivityDb_();
    return { ok: true, data: data };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

function gasSaveActivityData(payload) {
  try {
    assertAdmin_();
    writeActivityDb_(payload || {});
    return {
      ok: true,
      updated_at: Utilities.formatDate(new Date(), "Asia/Seoul", "yyyy-MM-dd HH:mm:ss"),
    };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

/**
 * 드라이브 사진공유폴더 / 주기업 폴더에서 최근 30일 업로드 내역을 스캔해 활동 이력으로 반환
 */
function gasScanDriveActivity() {
  try {
    assertAdmin_();
    const scanned = [];
    const scanRoot = function (folderId, activityType, clientApp) {
      try {
        const root = DriveApp.getFolderById(folderId);
        const subs = root.getFolders();
        let folderLimit = 0;
        while (subs.hasNext() && folderLimit < 25) {
          const mcFolder = subs.next();
          const mcName = mcFolder.getName();
          const updated = Utilities.formatDate(mcFolder.getLastUpdated(), "Asia/Seoul", "yyyy-MM-dd HH:mm:ss");
          let fileCount = 0;
          const files = mcFolder.getFiles();
          while (files.hasNext() && fileCount < 200) {
            files.next();
            fileCount++;
          }
          const subFolders = mcFolder.getFolders();
          let subCount = 0;
          while (subFolders.hasNext() && subCount < 50) {
            subFolders.next();
            subCount++;
          }
          if (fileCount > 0 || subCount > 0) {
            scanned.push({
              id: "scan_" + activityType + "_" + mcFolder.getId(),
              time: updated,
              username: "drive_sync",
              main_company: mcName,
              activity_type: activityType,
              client_app: clientApp,
              target_name: mcName + " (하위폴더 " + subCount + " · 직하파일 " + fileCount + ")",
              item_count: Math.max(fileCount, subCount, 1),
              detail: "구글 드라이브 실시간 폴더 스캔",
            });
          }
          folderLimit++;
        }
      } catch (innerErr) {
        // 폴더 접근 불가 시 무시
      }
    };

    scanRoot(PHOTO_ROOT_FOLDER_ID, "photo_upload", "campro");
    scanRoot(BUYER_ROOT_FOLDER_ID, "doc_generate", "audoc_portal");

    return { ok: true, items: scanned, count: scanned.length };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

function verifyBotKey_(body) {
  const key = String((body && body.api_key) || "").trim();
  if (!BOT_API_KEY || BOT_API_KEY === "LOTUSBOT_SECRET_CHANGE_ME") return true;
  if (key !== BOT_API_KEY) throw new Error("로터스봇 API 키가 일치하지 않습니다.");
  return true;
}

function serializeCsvRows_(rows) {
  return rows.map(function (r) {
    return r.map(function (c) {
      const str = String(c == null ? "" : c);
      return /[",\r\n]/.test(str) ? '"' + str.replace(/"/g, '""') + '"' : str;
    }).join(",");
  }).join("\r\n");
}

function handleBotCommand_(body) {
  verifyBotKey_(body);
  const cmd = String(body.action || "").trim();
  const prevCsvText = readMasterCsvText_();
  const rows = Utilities.parseCsv(prevCsvText);
  const meta = readAuthMeta_();

  if (cmd === "bot_list_users") {
    const out = [];
    for (let i = 2; i < rows.length; i++) {
      if (!rows[i] || !String(rows[i][0] || "").trim()) continue;
      const uid = String(rows[i][0]).trim();
      out.push({
        username: uid,
        account_type: uid.indexOf("@") >= 0 ? "portal_email" : "audoc_pc",
        main_company: uid.indexOf("@") >= 0 ? String(rows[i][1] || "").trim() : "",
        security_status: String(rows[i][13] || "").trim(),
      });
    }
    return { ok: true, count: out.length, users: out };
  }

  if (cmd === "bot_register_user") {
    const uid = String(body.username || "").trim();
    if (!uid) throw new Error("등록할 username(ID 또는 이메일)을 입력하세요.");
    const isEmail = uid.indexOf("@") >= 0;
    const col1 = isEmail ? String(body.main_company || "").trim() : String(body.password || "").trim();
    const limitDays = String(body.limit_days || "");
    const memo = String(body.memo || "로터스봇 등록");

    let updated = false;
    for (let i = 2; i < rows.length; i++) {
      if (rows[i] && String(rows[i][0] || "").trim().toLowerCase() === uid.toLowerCase()) {
        while (rows[i].length < 14) rows[i].push("");
        if (col1) rows[i][1] = col1;
        if (!isEmail && limitDays) rows[i][2] = limitDays;
        rows[i][13] = "";
        updated = true;
        break;
      }
    }
    if (!updated) {
      rows.push([
        uid, col1, isEmail ? "" : limitDays, "", "", "", "", "",
        body.perm_admin ? "1" : "", body.perm_auto ? "1" : "", "1", "", "", ""
      ]);
    }
    const nextCsvText = serializeCsvRows_(rows);
    withScriptLock_(function () {
      backupMasterCsv_();
      saveMasterCsvText_(nextCsvText);
    }, 8000);
    const calSync = (meta.calendarSyncEnabled !== false)
      ? syncCalendarPermissionsFromCsvDiff_(prevCsvText, nextCsvText, meta, meta)
      : { enabled: false };
    return { ok: true, status: updated ? "updated" : "created", username: uid, calendar_sync: calSync };
  }

  if (cmd === "bot_delete_user") {
    const uid = String(body.username || "").trim().toLowerCase();
    const nextRows = rows.filter(function (r, idx) {
      return idx < 2 || !r || String(r[0] || "").trim().toLowerCase() !== uid;
    });
    if (nextRows.length === rows.length) return { ok: false, error: "not_found" };
    const nextCsvText = serializeCsvRows_(nextRows);
    withScriptLock_(function () {
      backupMasterCsv_();
      saveMasterCsvText_(nextCsvText);
    }, 8000);
    const calSync = (meta.calendarSyncEnabled !== false)
      ? syncCalendarPermissionsFromCsvDiff_(prevCsvText, nextCsvText, meta, meta)
      : { enabled: false };
    return { ok: true, status: "deleted", username: uid, calendar_sync: calSync };
  }

  if (cmd === "bot_set_status") {
    const uid = String(body.username || "").trim().toLowerCase();
    const st = String(body.security_status || "").trim(); // "" = 정상, "정지" = 차단
    let found = false;
    for (let i = 2; i < rows.length; i++) {
      if (rows[i] && String(rows[i][0] || "").trim().toLowerCase() === uid) {
        while (rows[i].length < 14) rows[i].push("");
        rows[i][13] = st;
        found = true;
        break;
      }
    }
    if (!found) return { ok: false, error: "not_found" };
    const nextCsvText = serializeCsvRows_(rows);
    withScriptLock_(function () {
      backupMasterCsv_();
      saveMasterCsvText_(nextCsvText);
    }, 8000);
    const calSync = (meta.calendarSyncEnabled !== false)
      ? syncCalendarPermissionsFromCsvDiff_(prevCsvText, nextCsvText, meta, meta)
      : { enabled: false };
    return { ok: true, status: st || "active", username: uid, calendar_sync: calSync };
  }

  return null;
}

function doPost(e) {
  try {
    const body = JSON.parse((e && e.postData && e.postData.contents) ? e.postData.contents : "{}");

    // 로터스봇(LotusBot) 원격 사용자 등록/삭제/정지/조회 명령 처리
    if (String(body.action || "").indexOf("bot_") === 0) {
      return jsonOut_(handleBotCommand_(body));
    }

    // GitHub Pages PWA / Windows PC(.exe) 프론트엔드 RPC 브릿지 (오독포탈 동일 구조)
    if (body.action === "rpc") {
      return jsonOut_(handleFrontendRpc_(body));
    }

    // GitHub Actions 릴리스 자동 동기화 웹훅 (오독포탈 동일 방식)
    if (body.action === "syncPatchFromRelease") {
      return jsonOut_(handleSyncPatchFromRelease_(body));
    }

    // Windows PC 실행기(.exe) 자동 패치 확인 및 청크 다운로드
    if (body.action === "checkPcAppUpdate") {
      return jsonOut_(handleCheckPcAppUpdate_(String(body.currentVersion || "")));
    }
    if (body.action === "downloadPatchChunk") {
      return jsonOut_(handleDownloadPatchChunk_(body));
    }

    // 로컬 PC 서버(FastAPI) 등에서 버전 확인 / 청크 다운로드 요청 처리
    if (body.action === "check_update") {
      verifyBotKey_(body);
      return jsonOut_(gasCheckAppUpdate(String(body.client_version || "")));
    }
    if (body.action === "download_update_zip_chunk") {
      verifyBotKey_(body);
      return jsonOut_(handleDownloadUpdateZipChunk_(body));
    }

    // 로컬 PC 서버(FastAPI) 등에서 단건 캘린더 권한 동기화 요청 처리
    if (body.action === "sync_calendar_acl") {
      verifyBotKey_(body);
      return jsonOut_(handleSingleCalendarAclSync_(body));
    }

    // 헬스체크 (PC 앱 / 모바일 APK / PWA / 연동 클라이언트 연결 확인)
    if (body.action === "health" || body.action === "ping") {
      return jsonOut_({
        ok: true,
        status: "healthy",
        app_version: APP_VERSION,
        build_date: APP_BUILD_DATE,
        firestore_configured: isFirestoreConfigured_(),
        server_time: Utilities.formatDate(new Date(), "Asia/Seoul", "yyyy-MM-dd HH:mm:ss"),
      });
    }

    // 외부 클라이언트(오독 PC / 포탈 / 캠프로 / 로터스봇)에서 활동 이력 기록 (ScriptLock 보호)
    if (body.action === "record_activity") {
      const lock = LockService.getScriptLock();
      if (!lock.tryLock(4000)) {
        // 로그인·촬영 흐름 차단 방지를 위해 락 경합 시 조용히 성공 반환
        return jsonOut_({ ok: true, busy: true });
      }
      try {
        const db = readActivityDb_();
        if (!Array.isArray(db.activities)) db.activities = [];
        db.activities.unshift({
          id: "act_" + new Date().getTime() + "_" + Math.floor(Math.random() * 1000),
          time: Utilities.formatDate(new Date(), "Asia/Seoul", "yyyy-MM-dd HH:mm:ss"),
          username: String(body.username || "").trim(),
          main_company: String(body.main_company || "").trim(),
          activity_type: String(body.activity_type || "login").trim(),
          client_app: String(body.client_app || "audoc_pc").trim(),
          target_name: String(body.target_name || "").trim(),
          item_count: Number(body.item_count || 1),
          detail: String(body.detail || "").trim(),
        });
        if (db.activities.length > 1000) db.activities = db.activities.slice(0, 1000);
        writeActivityDb_(db);
      } finally {
        lock.releaseLock();
      }
      return jsonOut_({ ok: true });
    }

    // 외부 연동 클라이언트(오독 PC / 포탈 / 캠프로 / 로터스봇) 계정 상태 조회 (Firestore 우선 -> CSV 자동 전환)
    if (body.action === "verify_client") {
      verifyBotKey_(body);
      const uid = String(body.username || "").trim().toLowerCase();
      if (!uid) return jsonOut_({ ok: false, error: "username_required" });
      const fsVerified = verifyClientFromFirestoreSafe_(uid);
      if (fsVerified) return jsonOut_(fsVerified);
      const rows = Utilities.parseCsv(readMasterCsvText_());
      for (let i = 2; i < rows.length; i++) {
        if (rows[i] && String(rows[i][0] || "").trim().toLowerCase() === uid) {
          const metaNow = readAuthMeta_();
          const uMetaNow = (metaNow.userMeta && metaNow.userMeta[uid]) ? metaNow.userMeta[uid] : {};
          const csvComp = uid.indexOf("@") >= 0 ? String(rows[i][1] || "").trim() : "";
          const multiComps = getUserMainCompanies_(uid, csvComp, metaNow);
          const acctTypes = Array.isArray(uMetaNow.account_types) && uMetaNow.account_types.length
            ? uMetaNow.account_types
            : (uid.indexOf("@") >= 0 ? ["portal", "campro"] : ["audoc_server"]);
          const scopeNow = (metaNow.userAccessScopes && metaNow.userAccessScopes[uid]) ? metaNow.userAccessScopes[uid] : { enabled: false, scopeMode: "all", subCompanies: [], role: "editor", hideDeploy: false, allowedExts: [], nameKeywords: [] };
          const secStatus = String(rows[i][13] || "").trim();
          return jsonOut_({
            ok: true,
            username: rows[i][0],
            account_types: acctTypes,
            main_company: multiComps[0] || csvComp,
            main_companies: multiComps,
            access_scope: scopeNow,
            security_status: secStatus,
            suspended: isSuspendedStatus_(secStatus),
            limit_days: String(rows[i][2] || "").trim(),
            expiry_info: String(rows[i][3] || "").trim(),
            perm_admin: String(rows[i][8] || "").trim() === "1",
            perm_auto: String(rows[i][9] || "").trim() === "1",
            perm_user: String(rows[i][10] || "").trim() === "1",
            perm_bookbinding: String(rows[i][12] || "").trim() === "1",
          });
        }
      }
      return jsonOut_({ ok: false, error: "not_found" });
    }

    assertAdmin_();
    if (body.action === "save_csv" && typeof body.csv_text === "string") {
      return jsonOut_(gasSaveMasterCsv(body.csv_text, body.meta || null));
    }
    return jsonOut_({ ok: false, error: "unknown_action" });
  } catch (err) {
    return jsonOut_({ ok: false, error: String(err) });
  }
}

// =========================================================================
// 구글 캘린더 주기업 편집 권한(ACL) 자동 부여 · 회수 엔진
// =========================================================================

function isCalendarApiReady_() {
  return typeof Calendar !== "undefined" && Calendar && typeof Calendar.Acl !== "undefined";
}

function isValidEmail_(v) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v || "").trim());
}

function isSuspendedStatus_(statusStr) {
  return /정지|차단|해킹|lock|suspend/i.test(String(statusStr || ""));
}

function normalizeCompanyNameClean_(name) {
  return String(name || "")
    .trim()
    .replace(/^\d+\.\s*/, "")
    .replace(/\.lnk$/i, "")
    .trim();
}

function parseNumericMainCompanyName_(rawName) {
  const normalizedRaw = String(rawName || "").trim().replace(/\.lnk$/i, "").trim();
  const match = normalizedRaw.match(/^(\d+)[\.\s_\-]+(.+)$/);
  if (!match) return null; // 반드시 숫자로 시작해야 주기업 인정 (영문 A., B. 등 차단)
  const sortNum = parseInt(match[1], 10);
  const afterNum = String(match[2] || "").trim();
  if (!afterNum) return null;
  // 영문/숫자/기호만으로 된 폴더 차단 — 반드시 한글이 1자 이상 포함되어야 함
  if (!/[가-힣]/.test(afterNum)) return null;
  const cleanName = afterNum
    .replace(/\s*[\(\[]\s*(사진|서류|포토|photo|docs?)\s*[\)\]]\s*$/i, "")
    .replace(/[\s_\-]+(사진|서류)$/i, "")
    .trim();
  if (!cleanName || !/[가-힣]/.test(cleanName)) return null;
  return {
    sortNum: sortNum,
    rawName: normalizedRaw,
    cleanName: cleanName,
    key: normalizeCompanyKey_(cleanName),
  };
}

function normalizeCompanyKey_(name) {
  return normalizeCompanyNameClean_(name)
    .replace(/\s*[\(\[]\s*(사진|서류|포토|photo|docs?)\s*[\)\]]\s*/gi, "")
    .replace(/\(주\)|주식회사|㈜/g, "")
    .replace(/[\s_\-]+(사진|서류)$/gi, "")
    .replace(/\s+/g, "")
    .toLowerCase();
}

function listOwnedCalendars_() {
  const out = [];
  const seen = {};
  if (isCalendarApiReady_() && Calendar.CalendarList) {
    try {
      let pageToken = null;
      do {
        const resp = Calendar.CalendarList.list({
          minAccessRole: "owner",
          maxResults: 250,
          pageToken: pageToken || undefined,
        });
        const items = (resp && resp.items) ? resp.items : [];
        for (let i = 0; i < items.length; i++) {
          const c = items[i];
          if (!c || !c.id || seen[c.id]) continue;
          seen[c.id] = true;
          out.push({
            id: c.id,
            summary: String(c.summary || c.id).trim(),
            primary: Boolean(c.primary),
            accessRole: String(c.accessRole || "owner"),
          });
        }
        pageToken = resp && resp.nextPageToken ? resp.nextPageToken : null;
      } while (pageToken);
      return out;
    } catch (e) {
      // CalendarApp 폴백
    }
  }
  try {
    const cals = CalendarApp.getAllOwnedCalendars();
    for (let i = 0; i < cals.length; i++) {
      const c = cals[i];
      const cid = c.getId();
      if (!cid || seen[cid]) continue;
      seen[cid] = true;
      out.push({
        id: cid,
        summary: String(c.getName() || cid).trim(),
        primary: Boolean(c.isMyPrimaryCalendar && c.isMyPrimaryCalendar()),
        accessRole: "owner",
      });
    }
  } catch (e2) {}
  return out;
}

function resolveCompanyCalendar_(companyName, metaObj, ownedCalendarsCache) {
  const cleanName = normalizeCompanyNameClean_(companyName);
  const key = normalizeCompanyKey_(cleanName);
  if (!key) return null;

  const owned = Array.isArray(ownedCalendarsCache) ? ownedCalendarsCache : listOwnedCalendars_();
  const mapObj = (metaObj && metaObj.companyCalendars && typeof metaObj.companyCalendars === "object")
    ? metaObj.companyCalendars
    : {};

  // 1) 수동 지정된 캘린더 ID 우선 조회
  const mappedId = mapObj[cleanName] || mapObj[key] || "";
  if (mappedId) {
    for (let i = 0; i < owned.length; i++) {
      if (owned[i].id === mappedId) return owned[i];
    }
    return { id: mappedId, summary: cleanName, primary: false, accessRole: "owner" };
  }

  // 2) 캘린더 이름 정규화 일치 자동 매칭 (기본 개인 캘린더 제외)
  for (let i = 0; i < owned.length; i++) {
    if (owned[i].primary) continue;
    if (normalizeCompanyKey_(owned[i].summary) === key) {
      return owned[i];
    }
  }

  // 3) 옵션이 켜진 경우 주기업 캘린더 자동 생성
  if (metaObj && metaObj.calendarAutoCreate === true) {
    try {
      const created = CalendarApp.createCalendar(cleanName);
      const newObj = {
        id: created.getId(),
        summary: cleanName,
        primary: false,
        accessRole: "owner",
      };
      if (Array.isArray(ownedCalendarsCache)) ownedCalendarsCache.push(newObj);
      return newObj;
    } catch (createErr) {
      return null;
    }
  }

  return null;
}

function getEffectiveOwnerEmail_() {
  try {
    return String(Session.getEffectiveUser().getEmail() || "").trim().toLowerCase();
  } catch (e) {
    return "";
  }
}

function normalizeCalendarRole_(role) {
  const r = String(role || "").trim().toLowerCase();
  if (r === "reader" || r === "read" || r === "view" || r === "보기" || r === "보기전용") return "reader";
  if (r === "none" || r === "off" || r === "revoke" || r === "없음" || r === "권한없음" || r === "제외") return "none";
  return "writer";
}

function getUserCalendarRole_(email, metaObj) {
  const key = String(email || "").trim().toLowerCase();
  if (!key) return "writer";
  const roles = (metaObj && metaObj.userCalendarRoles && typeof metaObj.userCalendarRoles === "object")
    ? metaObj.userCalendarRoles
    : {};
  if (Object.prototype.hasOwnProperty.call(roles, key)) {
    return normalizeCalendarRole_(roles[key]);
  }
  return "writer";
}

function normalizeUserCalendarMatrix_(rawMatrix) {
  const out = {};
  if (!rawMatrix || typeof rawMatrix !== "object") return out;
  Object.keys(rawMatrix).forEach(function (emailKey) {
    const cleanEmail = String(emailKey || "").trim().toLowerCase();
    const row = rawMatrix[emailKey];
    if (!cleanEmail || !row || typeof row !== "object") return;
    const cleanRow = {};
    Object.keys(row).forEach(function (calId) {
      const cid = String(calId || "").trim();
      if (!cid) return;
      cleanRow[cid] = normalizeCalendarRole_(row[calId]);
    });
    if (Object.keys(cleanRow).length > 0) {
      out[cleanEmail] = cleanRow;
    }
  });
  return out;
}


function normalizeStringList_(raw) {
  if (!raw) return [];
  const arr = Array.isArray(raw) ? raw : String(raw).split(/[|,\n]+/);
  const seen = {};
  const out = [];
  arr.forEach(function (v) {
    const s = String(v || "").trim();
    if (!s) return;
    const k = s.toLowerCase();
    if (seen[k]) return;
    seen[k] = true;
    out.push(s);
  });
  return out;
}

function normalizeFolderScopeItem_(rawFolder, fallbackVisible, fallbackRole, fallbackSubs, fallbackExts, fallbackKws) {
  const f = (rawFolder && typeof rawFolder === "object") ? rawFolder : {};
  const visible = (typeof f.visible === "boolean") ? f.visible : Boolean(fallbackVisible);
  const role = (String(f.role || fallbackRole || "editor").trim().toLowerCase() === "viewer") ? "viewer" : "editor";
  const subCompanies = Array.isArray(f.subCompanies) ? normalizeStringList_(f.subCompanies) : normalizeStringList_(fallbackSubs);
  const allowedExts = Array.isArray(f.allowedExts)
    ? normalizeStringList_(f.allowedExts).map(function (x) { return x.replace(/^\./, "").toLowerCase(); })
    : normalizeStringList_(fallbackExts).map(function (x) { return x.replace(/^\./, "").toLowerCase(); });
  const nameKeywords = Array.isArray(f.nameKeywords) ? normalizeStringList_(f.nameKeywords) : normalizeStringList_(fallbackKws);
  // 하위기업 미선택 시 항상 주기업 하위 전체(신규 하위기업 포함) 허용
  const scopeMode = subCompanies.length > 0 ? "sub_only" : "all";
  return {
    visible: visible,
    role: role,
    scopeMode: scopeMode,
    subCompanies: subCompanies,
    allowedExts: allowedExts,
    nameKeywords: nameKeywords,
  };
}

function normalizeUserAccessScopes_(rawScopes) {
  const out = {};
  if (!rawScopes || typeof rawScopes !== "object") return out;
  Object.keys(rawScopes).forEach(function (emailKey) {
    const cleanEmail = String(emailKey || "").trim().toLowerCase();
    const item = rawScopes[emailKey];
    if (!cleanEmail || !item || typeof item !== "object") return;
    const legacyScopeMode = (String(item.scopeMode || "all").trim().toLowerCase() === "sub_only") ? "sub_only" : "all";
    const legacyRole = (String(item.role || "editor").trim().toLowerCase() === "viewer") ? "viewer" : "editor";
    const legacySubs = normalizeStringList_(item.subCompanies);
    const legacyExts = normalizeStringList_(item.allowedExts).map(function (x) { return x.replace(/^\./, "").toLowerCase(); });
    const legacyKws = normalizeStringList_(item.nameKeywords);
    const legacyHideDeploy = Boolean(item.hideDeploy);
    const validTabs = ["deploy", "buyer", "photo"];
    let legacyTabs;
    if (Array.isArray(item.visibleTabs)) {
      legacyTabs = [];
      item.visibleTabs.forEach(function (t) {
        const k = String(t || "").trim().toLowerCase();
        if (validTabs.indexOf(k) !== -1 && legacyTabs.indexOf(k) === -1) legacyTabs.push(k);
      });
      if (legacyTabs.length === 0) legacyTabs = ["deploy", "buyer", "photo"];
    } else {
      legacyTabs = legacyHideDeploy ? ["buyer", "photo"] : ["deploy", "buyer", "photo"];
    }

    const deployVisible = (item.deploy && typeof item.deploy.visible === "boolean") ? item.deploy.visible : (legacyTabs.indexOf("deploy") !== -1);
    const deployAllowedExts = (item.deploy && Array.isArray(item.deploy.allowedExts))
      ? item.deploy.allowedExts.map(function (x) { return String(x || "").trim().replace(/^\./, "").toLowerCase(); }).filter(function (v, idx, arr) { return Boolean(v) && arr.indexOf(v) === idx; })
      : [];
    const buyer = normalizeFolderScopeItem_(
      item.buyer,
      legacyTabs.indexOf("buyer") !== -1,
      legacyRole,
      legacyScopeMode === "sub_only" ? legacySubs : [],
      legacyExts,
      legacyKws
    );
    const photo = normalizeFolderScopeItem_(
      item.photo,
      legacyTabs.indexOf("photo") !== -1,
      legacyRole,
      legacyScopeMode === "sub_only" ? legacySubs : [],
      legacyExts,
      legacyKws
    );

    const hasCustomRule = !deployVisible || deployAllowedExts.length > 0 || !buyer.visible || !photo.visible
      || buyer.role === "viewer" || photo.role === "viewer"
      || buyer.subCompanies.length > 0 || photo.subCompanies.length > 0
      || buyer.allowedExts.length > 0 || photo.allowedExts.length > 0
      || buyer.nameKeywords.length > 0 || photo.nameKeywords.length > 0;
    const enabled = (typeof item.enabled === "boolean") ? item.enabled : hasCustomRule;

    const effDeploy = { visible: enabled ? deployVisible : true, role: "viewer", allowedExts: enabled ? deployAllowedExts : [] };
    const effBuyer = enabled ? buyer : { visible: true, role: "editor", scopeMode: "all", subCompanies: [], allowedExts: [], nameKeywords: [] };
    const effPhoto = enabled ? photo : { visible: true, role: "editor", scopeMode: "all", subCompanies: [], allowedExts: [], nameKeywords: [] };

    const visibleTabs = [];
    if (effDeploy.visible) visibleTabs.push("deploy");
    if (effBuyer.visible) visibleTabs.push("buyer");
    if (effPhoto.visible) visibleTabs.push("photo");
    if (visibleTabs.length === 0) visibleTabs.push("deploy", "buyer", "photo");

    const mergedSubs = normalizeStringList_(effBuyer.subCompanies.concat(effPhoto.subCompanies));
    out[cleanEmail] = {
      enabled: enabled,
      deploy: effDeploy,
      buyer: effBuyer,
      photo: effPhoto,
      scopeMode: mergedSubs.length > 0 ? "sub_only" : "all",
      subCompanies: mergedSubs,
      role: (effBuyer.role === "viewer" && effPhoto.role === "viewer") ? "viewer" : "editor",
      visibleTabs: visibleTabs,
      hideDeploy: visibleTabs.indexOf("deploy") === -1,
      allowedExts: effBuyer.allowedExts,
      nameKeywords: effBuyer.nameKeywords,
    };
  });
  return out;
}

function normalizeClientLinks_(rawLinks) {
  const out = {};
  if (!rawLinks || typeof rawLinks !== "object") return out;
  Object.keys(rawLinks).forEach(function (tokenKey) {
    const token = String(tokenKey || "").trim();
    const item = rawLinks[tokenKey];
    if (!token || !item || typeof item !== "object") return;
    const logoModeRaw = String(item.logoMode || "auto").trim().toLowerCase();
    const logoMode = (logoModeRaw === "url" || logoModeRaw === "data") ? logoModeRaw : "auto";
    out[token] = {
      token: token,
      mainCompany: String(item.mainCompany || "").trim(),
      subCompanies: normalizeStringList_(item.subCompanies),
      title: String(item.title || "").trim(),
      subtitle: String(item.subtitle || "").trim(),
      contactInfo: String(item.contactInfo || "").trim(),
      logoMode: logoMode,
      logoValue: String(item.logoValue || "").trim(),
      pin: String(item.pin || "").trim(),
      expiresAt: String(item.expiresAt || "").trim(),
      allowedExts: normalizeStringList_(item.allowedExts).map(function (x) { return x.replace(/^\./, "").toLowerCase(); }),
      nameKeywords: normalizeStringList_(item.nameKeywords),
      allowPhoto: Boolean(item.allowPhoto),
      active: item.active !== false,
      createdAt: String(item.createdAt || "").trim(),
      updatedAt: String(item.updatedAt || "").trim(),
    };
  });
  return out;
}

function gasSaveClientLinks(clientLinksObj, metaObj) {
  try {
    assertAdmin_();
    const prevMeta = readAuthMeta_();
    const merged = mergeAuthMeta_(prevMeta, metaObj || {});
    if (clientLinksObj && typeof clientLinksObj === "object") {
      merged.clientLinks = normalizeClientLinks_(clientLinksObj);
    }
    writeAuthMeta_(merged);
    return { ok: true, clientLinks: merged.clientLinks };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

function getUserMainCompanies_(email, csvMainCompany, metaObj) {
  const list = [];
  const seen = {};
  function pushName(raw) {
    const clean = normalizeCompanyNameClean_(raw || "");
    if (!clean) return;
    const k = normalizeCompanyKey_(clean);
    if (!k || seen[k]) return;
    seen[k] = true;
    list.push(clean);
  }
  pushName(csvMainCompany);
  const key = String(email || "").trim().toLowerCase();
  const uMeta = (metaObj && metaObj.userMeta && key) ? metaObj.userMeta[key] : null;
  if (uMeta && Array.isArray(uMeta.main_companies)) {
    uMeta.main_companies.forEach(pushName);
  } else if (uMeta && uMeta.main_company_name) {
    pushName(uMeta.main_company_name);
  }
  return list;
}

function getEffectiveUserCalendarMap_(email, mainCompany, suspended, metaObj, ownedCals) {
  const out = {};
  const key = String(email || "").trim().toLowerCase();
  if (!key) return out;
  const calById = {};
  (ownedCals || []).forEach(function (c) {
    if (c && c.id) calById[c.id] = c.summary || c.id;
  });

  // 세부적 설정(관리자 선택 격리 정책) 활성화 여부 확인
  const scopeObj = (metaObj && metaObj.userAccessScopes && metaObj.userAccessScopes[key]) ? metaObj.userAccessScopes[key] : null;
  const advancedEnabled = Boolean(scopeObj && scopeObj.enabled);
  const defaultRole = suspended ? "none" : (advancedEnabled ? getUserCalendarRole_(key, metaObj) : "writer");

  // 1) 소속 주기업(1~N개) 기본 매칭 캘린더 자동 연동
  const companies = getUserMainCompanies_(key, mainCompany, metaObj);
  companies.forEach(function (compName) {
    const compCal = resolveCompanyCalendar_(compName, metaObj, ownedCals);
    if (compCal && compCal.id) {
      out[compCal.id] = {
        role: defaultRole,
        summary: compCal.summary || calById[compCal.id] || compCal.id,
        company: compName,
        source: "company",
      };
    }
  });

  // 2) 세부적 설정이 활성화된 경우에만 사용자별 다중 캘린더 개별 지정 매트릭스 오버라이드 적용
  const matrix = (metaObj && metaObj.userCalendarMatrix && typeof metaObj.userCalendarMatrix === "object")
    ? metaObj.userCalendarMatrix
    : {};
  const userRow = matrix[key];
  if (userRow && typeof userRow === "object" && (advancedEnabled || !scopeObj)) {
    Object.keys(userRow).forEach(function (calId) {
      const cid = String(calId || "").trim();
      if (!cid) return;
      const role = suspended ? "none" : normalizeCalendarRole_(userRow[cid]);
      out[cid] = {
        role: role,
        summary: calById[cid] || cid,
        company: companies[0] || mainCompany || "",
        source: "matrix",
      };
    });
  }
  return out;
}

function setCalendarUserRole_(calendarId, email, desiredRole) {
  const role = normalizeCalendarRole_(desiredRole);
  if (role === "none") {
    return revokeCalendarWriter_(calendarId, email);
  }
  const targetEmail = String(email || "").trim().toLowerCase();
  if (!isValidEmail_(targetEmail)) return { ok: false, error: "유효하지 않은 이메일: " + email };
  if (!isCalendarApiReady_()) return { ok: false, error: "Google Calendar API 고급 서비스 미활성화" };

  const ownerEmail = getEffectiveOwnerEmail_();
  if (ownerEmail && targetEmail === ownerEmail) {
    return { ok: true, changed: false, reason: "소유자 계정", role: "owner" };
  }

  try {
    const aclList = Calendar.Acl.list(calendarId);
    const items = (aclList && aclList.items) ? aclList.items : [];
    for (let i = 0; i < items.length; i++) {
      const rule = items[i];
      if (rule && rule.scope && rule.scope.type === "user" && String(rule.scope.value || "").trim().toLowerCase() === targetEmail) {
        if (rule.role === "owner") {
          return { ok: true, changed: false, role: "owner", reason: "소유자 권한 보호" };
        }
        if (rule.role === role) {
          return { ok: true, changed: false, role: rule.role };
        }
        Calendar.Acl.update(
          { scope: { type: "user", value: targetEmail }, role: role },
          calendarId,
          rule.id
        );
        return { ok: true, changed: true, role: role };
      }
    }

    Calendar.Acl.insert(
      { scope: { type: "user", value: targetEmail }, role: role },
      calendarId,
      { sendNotifications: true }
    );
    return { ok: true, changed: true, role: role };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

function grantCalendarWriter_(calendarId, email) {
  return setCalendarUserRole_(calendarId, email, "writer");
}

function revokeCalendarWriter_(calendarId, email) {
  const targetEmail = String(email || "").trim().toLowerCase();
  if (!isValidEmail_(targetEmail)) return { ok: false, error: "유효하지 않은 이메일: " + email };
  if (!isCalendarApiReady_()) return { ok: false, error: "Google Calendar API 고급 서비스 미활성화" };

  const ownerEmail = getEffectiveOwnerEmail_();
  if (ownerEmail && targetEmail === ownerEmail) {
    return { ok: true, changed: false, reason: "소유자 계정 보호" };
  }

  try {
    const aclList = Calendar.Acl.list(calendarId);
    const items = (aclList && aclList.items) ? aclList.items : [];
    for (let i = 0; i < items.length; i++) {
      const rule = items[i];
      if (rule && rule.scope && rule.scope.type === "user" && String(rule.scope.value || "").trim().toLowerCase() === targetEmail) {
        if (rule.role === "owner") {
          return { ok: true, changed: false, reason: "소유자 권한 보호" };
        }
        Calendar.Acl.remove(calendarId, rule.id);
        return { ok: true, changed: true };
      }
    }
    return { ok: true, changed: false, reason: "기존 권한 없음" };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

function extractEmailUsersFromCsv_(csvText) {
  const out = [];
  if (!csvText || !String(csvText).trim()) return out;
  let rows = [];
  try {
    rows = Utilities.parseCsv(String(csvText).replace(/^\uFEFF/, ""));
  } catch (e) {
    return out;
  }
  let startIdx = 2;
  for (let h = 0; h < Math.min(rows.length, 30); h++) {
    const c0 = String((rows[h] && rows[h][0]) || "").trim().toLowerCase();
    const c1 = String((rows[h] && rows[h][1]) || "").trim().toLowerCase();
    if (c0 === "id" && c1 === "password") {
      startIdx = h + 1;
      break;
    }
  }
  for (let i = startIdx; i < rows.length; i++) {
    const r = rows[i];
    if (!r || !r[0]) continue;
    const uid = String(r[0] || "").trim();
    if (!isValidEmail_(uid)) continue;
    out.push({
      email: uid.toLowerCase(),
      main_company: normalizeCompanyNameClean_(r[1] || ""),
      suspended: isSuspendedStatus_(r[13] || ""),
    });
  }
  return out;
}

function syncCalendarPermissionsFromCsvDiff_(prevCsvText, nextCsvText, prevMetaObj, nextMetaObj) {
  const effectiveNextMeta = nextMetaObj || prevMetaObj || {};
  const effectivePrevMeta = prevMetaObj || effectiveNextMeta;
  const summary = {
    enabled: true,
    api_ready: isCalendarApiReady_(),
    granted: [],
    revoked: [],
    skipped: [],
    errors: [],
  };
  if (!summary.api_ready) {
    summary.errors.push({ error: "Google Calendar API 고급 서비스가 비활성화되어 있습니다." });
    return summary;
  }

  const prevList = extractEmailUsersFromCsv_(prevCsvText);
  const nextList = extractEmailUsersFromCsv_(nextCsvText);
  const prevMap = {};
  const nextMap = {};
  for (let i = 0; i < prevList.length; i++) prevMap[prevList[i].email] = prevList[i];
  for (let i = 0; i < nextList.length; i++) nextMap[nextList[i].email] = nextList[i];

  const allEmails = {};
  Object.keys(prevMap).forEach(function (k) { allEmails[k] = true; });
  Object.keys(nextMap).forEach(function (k) { allEmails[k] = true; });

  const ownedCals = listOwnedCalendars_();

  Object.keys(allEmails).forEach(function (email) {
    const before = prevMap[email] || null;
    const after = nextMap[email] || null;

    const prevCalMap = before
      ? getEffectiveUserCalendarMap_(email, before.main_company, before.suspended, effectivePrevMeta, ownedCals)
      : {};
    const nextCalMap = after
      ? getEffectiveUserCalendarMap_(email, after.main_company, after.suspended, effectiveNextMeta, ownedCals)
      : {};

    const allCalIds = {};
    Object.keys(prevCalMap).forEach(function (cid) { allCalIds[cid] = true; });
    Object.keys(nextCalMap).forEach(function (cid) { allCalIds[cid] = true; });

    Object.keys(allCalIds).forEach(function (cid) {
      const prevEntry = prevCalMap[cid] || null;
      const nextEntry = nextCalMap[cid] || null;
      const beforeRole = prevEntry ? prevEntry.role : "none";
      const afterRole = nextEntry ? nextEntry.role : "none";
      if (beforeRole === afterRole) return;

      const calName = (nextEntry && nextEntry.summary) || (prevEntry && prevEntry.summary) || cid;
      const compName = (after && after.main_company) || (before && before.main_company) || "";

      if (afterRole === "none") {
        const rv = revokeCalendarWriter_(cid, email);
        if (rv.ok && rv.changed) {
          summary.revoked.push({ email: email, company: compName, calendar: calName, role: "none" });
        } else if (!rv.ok) {
          summary.errors.push({ email: email, company: compName, calendar: calName, action: "revoke", error: rv.error });
        }
      } else {
        const gr = setCalendarUserRole_(cid, email, afterRole);
        if (gr.ok && gr.changed) {
          summary.granted.push({ email: email, company: compName, calendar: calName, role: afterRole });
        } else if (!gr.ok) {
          summary.errors.push({ email: email, company: compName, calendar: calName, action: "grant", error: gr.error });
        }
      }
    });
  });

  return summary;
}

function handleSingleCalendarAclSync_(body) {
  if (!isCalendarApiReady_()) {
    return { ok: false, api_ready: false, error: "Google Calendar API 고급 서비스 미활성화" };
  }
  const meta = readAuthMeta_();
  const ownedCals = listOwnedCalendars_();
  const email = String(body.email || "").trim().toLowerCase();
  const prevEmail = String(body.prev_email || "").trim().toLowerCase();
  const company = normalizeCompanyNameClean_(body.main_company || "");
  const prevCompany = normalizeCompanyNameClean_(body.prev_main_company || "");
  const suspended = Boolean(body.suspended) || isSuspendedStatus_(body.security_status || "");
  const deleted = Boolean(body.deleted);
  const hasExplicitRole = body.calendar_role !== undefined && body.calendar_role !== null && String(body.calendar_role).trim() !== "";
  const desiredRole = hasExplicitRole
    ? normalizeCalendarRole_(body.calendar_role)
    : getUserCalendarRole_(email, meta);
  const res = { ok: true, granted: [], revoked: [], skipped: [], errors: [], role: (deleted || suspended) ? "none" : desiredRole };

  if (hasExplicitRole && isValidEmail_(email)) {
    if (!meta.userCalendarRoles || typeof meta.userCalendarRoles !== "object") meta.userCalendarRoles = {};
    meta.userCalendarRoles[email] = desiredRole;
    try { writeAuthMeta_(meta); } catch (e) {}
  }

  // 이전 이메일 또는 이전 주기업 권한 회수
  if (prevEmail && isValidEmail_(prevEmail) && prevCompany && (prevEmail !== email || normalizeCompanyKey_(prevCompany) !== normalizeCompanyKey_(company) || deleted || suspended)) {
    const oldCal = resolveCompanyCalendar_(prevCompany, meta, ownedCals);
    if (oldCal) {
      const rv = revokeCalendarWriter_(oldCal.id, prevEmail);
      if (rv.ok && rv.changed) res.revoked.push({ email: prevEmail, company: prevCompany, calendar: oldCal.summary, role: "none" });
      else if (!rv.ok) res.errors.push({ email: prevEmail, company: prevCompany, error: rv.error });
    }
  }

  if (!isValidEmail_(email) || !company) return res;

  const cal = resolveCompanyCalendar_(company, meta, ownedCals);
  if (!cal) {
    res.skipped.push({ email: email, company: company, reason: "일치하는 주기업 캘린더 없음" });
    return res;
  }

  if (deleted || suspended || desiredRole === "none") {
    const rv2 = revokeCalendarWriter_(cal.id, email);
    if (rv2.ok && rv2.changed) res.revoked.push({ email: email, company: company, calendar: cal.summary, role: "none" });
    else if (!rv2.ok) res.errors.push({ email: email, company: company, error: rv2.error });
  } else {
    const gr = setCalendarUserRole_(cal.id, email, desiredRole);
    if (gr.ok && gr.changed) res.granted.push({ email: email, company: company, calendar: cal.summary, role: desiredRole });
    else if (!gr.ok) res.errors.push({ email: email, company: company, error: gr.error });
  }
  return res;
}

// =========================================================================
// 인앱 버전 표기 · 최신 버전 자동 확인 · 원클릭 업데이트 엔진
// =========================================================================

function compareSemver_(a, b) {
  const pa = String(a || "0").replace(/^v/i, "").split(".").map(function (n) { return parseInt(n, 10) || 0; });
  const pb = String(b || "0").replace(/^v/i, "").split(".").map(function (n) { return parseInt(n, 10) || 0; });
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

function readVersionManifest_() {
  const folderIds = [DEPLOY_INSTALL_FOLDER_ID, AUTH_SERVER_FOLDER_ID];
  for (let i = 0; i < folderIds.length; i++) {
    try {
      const folder = DriveApp.getFolderById(folderIds[i]);
      const it = folder.getFilesByName(VERSION_MANIFEST_FILENAME);
      if (it.hasNext()) {
        return JSON.parse(it.next().getBlob().getDataAsString("UTF-8"));
      }
    } catch (e) {}
  }
  return null;
}

function scanAuthServerReleaseFiles_() {
  const out = { zip_file: null, apk_file: null, exe_file: null };
  const folderIds = [DEPLOY_INSTALL_FOLDER_ID, AUTH_SERVER_FOLDER_ID];
  for (let i = 0; i < folderIds.length; i++) {
    try {
      const folder = DriveApp.getFolderById(folderIds[i]);
      const it = folder.getFiles();
      while (it.hasNext()) {
        const f = it.next();
        const name = String(f.getName() || "").trim();
        const fid = f.getId();
        const updated = Utilities.formatDate(f.getLastUpdated(), "Asia/Seoul", "yyyy-MM-dd HH:mm:ss");
        const info = {
          id: fid,
          name: name,
          size: f.getSize(),
          updated_at: updated,
          download_url: "https://drive.google.com/uc?export=download&id=" + fid,
          view_url: "https://drive.google.com/file/d/" + fid + "/view?usp=drivesdk",
        };
        if (name === "AuDoc_Auth_Server.zip" || /^AuDoc_Auth_Server_GitHub_v([\d.]+)\.zip$/i.test(name)) {
          if (!out.zip_file || updated > out.zip_file.updated_at) {
            out.zip_file = info;
          }
        } else if (/^AuDoc_Auth_Server_v([\d.]+)\.apk$/i.test(name)) {
          const m = name.match(/^AuDoc_Auth_Server_v([\d.]+)\.apk$/i);
          info.version = m ? m[1] : "1.0";
          if (!out.apk_file || compareSemver_(info.version, out.apk_file.version) > 0) {
            out.apk_file = info;
          }
        } else if (/^AuDoc_Auth_Server_v([\d.]+)\.exe$/i.test(name)) {
          const m = name.match(/^AuDoc_Auth_Server_v([\d.]+)\.exe$/i);
          info.version = m ? m[1] : "1.0";
          if (!out.exe_file || compareSemver_(info.version, out.exe_file.version) > 0) {
            out.exe_file = info;
          }
        }
      }
    } catch (e) {}
  }
  return out;
}

function gasCheckAppUpdate(clientVersion) {
  try {
    const cVer = String(clientVersion || "").trim() || APP_VERSION;
    const manifest = readVersionManifest_() || {};
    const files = scanAuthServerReleaseFiles_();
    const manifestVer = String(manifest.latest_version || "").trim();
    const latestVer = (manifestVer && compareSemver_(manifestVer, APP_VERSION) > 0) ? manifestVer : APP_VERSION;
    return {
      ok: true,
      client_version: cVer,
      server_version: APP_VERSION,
      latest_version: latestVer,
      build_date: String(manifest.build_date || APP_BUILD_DATE),
      updated_at: String(manifest.updated_at || (files.zip_file ? files.zip_file.updated_at : APP_BUILD_DATE)),
      has_ui_update: compareSemver_(APP_VERSION, cVer) > 0,
      has_pkg_update: compareSemver_(latestVer, cVer) > 0,
      release_notes: String(manifest.release_notes || "계정유형 다중선택(오독포탈·캠프로·오독Server), 소속주기업 다중선택, 주기업 기본값 자동연동·세부격리 관리자 선택 작동, 관리자 구글계정 동적 추가 지원"),
      zip_file: files.zip_file,
      apk_file: files.apk_file,
    };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

function handleDownloadUpdateZipChunk_(body) {
  const offset = Math.max(0, parseInt(body.offset || 0, 10) || 0);
  const chunkSize = Math.max(65536, Math.min(2097152, parseInt(body.chunk_size || 1572864, 10) || 1572864));
  const files = scanAuthServerReleaseFiles_();
  if (!files.zip_file || !files.zip_file.id) {
    return { ok: false, error: "13.AuDoc_Auth_Server 폴더에서 AuDoc_Auth_Server.zip을 찾을 수 없습니다." };
  }
  const file = DriveApp.getFileById(files.zip_file.id);
  const bytes = file.getBlob().getBytes();
  const totalSize = bytes.length;
  if (offset >= totalSize) {
    return { ok: true, eof: true, total_size: totalSize, offset: offset, data_b64: "" };
  }
  const end = Math.min(totalSize, offset + chunkSize);
  const slice = bytes.slice(offset, end);
  return {
    ok: true,
    eof: end >= totalSize,
    total_size: totalSize,
    offset: offset,
    next_offset: end,
    file_name: files.zip_file.name,
    data_b64: Utilities.base64Encode(slice),
  };
}


// =========================================================================
// GitHub Actions 자동 빌드 릴리스 -> 13.AuDoc_Auth_Server 자동 동기화 & PC .exe 패치
// =========================================================================

function getPatchWebhookSecret_() {
  try {
    const prop = PropertiesService.getScriptProperties().getProperty("PATCH_WEBHOOK_SECRET");
    if (prop && String(prop).trim()) return String(prop).trim();
  } catch (e) {}
  return BOT_API_KEY;
}

function readPatchManifest_() {
  const folderIds = [DEPLOY_INSTALL_FOLDER_ID, AUTH_SERVER_FOLDER_ID];
  for (let i = 0; i < folderIds.length; i++) {
    try {
      const folder = DriveApp.getFolderById(folderIds[i]);
      const it = folder.getFilesByName(PATCH_MANIFEST_FILENAME);
      if (it.hasNext()) {
        return JSON.parse(it.next().getBlob().getDataAsString("UTF-8"));
      }
    } catch (e) {}
  }
  return null;
}

function writeJsonToFolderById_(folderId, filename, obj) {
  const folder = DriveApp.getFolderById(folderId);
  const it = folder.getFilesByName(filename);
  const text = JSON.stringify(obj, null, 2);
  if (it.hasNext()) {
    it.next().setContent(text);
  } else {
    folder.createFile(filename, text, MimeType.PLAIN_TEXT);
  }
}

function writeJsonToAuthFolder_(filename, obj) {
  writeJsonToFolderById_(DEPLOY_INSTALL_FOLDER_ID, filename, obj);
  try {
    writeJsonToFolderById_(AUTH_SERVER_FOLDER_ID, filename, obj);
  } catch (e) {}
}

function handleSyncPatchFromRelease_(body) {
  const expected = String(getPatchWebhookSecret_() || "").trim();
  const provided = String((body && (body.secret || body.api_key)) || "").trim();
  if (expected && expected !== "LOTUSBOT_SECRET_CHANGE_ME" && provided !== expected) {
    throw new Error("PATCH_WEBHOOK_SECRET 인증 실패");
  }
  const version = String((body && body.version) || "").replace(/^v/i, "").trim();
  const downloadUrl = String((body && body.downloadUrl) || "").trim();
  const fileName = String((body && body.fileName) || ("AuDoc_Auth_Server_v" + version + ".exe")).trim();
  const releaseNotes = String((body && body.releaseNotes) || "자동 빌드 최신 버전").trim();

  if (!version || !downloadUrl || !/\.exe$/i.test(fileName)) {
    return { ok: false, error: "version, downloadUrl, .exe fileName이 필요합니다." };
  }

  const resp = UrlFetchApp.fetch(downloadUrl, { followRedirects: true, muteHttpExceptions: true });
  if (resp.getResponseCode() !== 200) {
    return { ok: false, error: "GitHub 릴리스 다운로드 실패 (HTTP " + resp.getResponseCode() + ")" };
  }
  const blob = resp.getBlob().setName(fileName);
  const bytes = blob.getBytes();
  // PE 실행 파일 매직 헤더('MZ') 검증
  if (!bytes || bytes.length < 1024 || bytes[0] !== 77 || bytes[1] !== 90) {
    return { ok: false, error: "다운로드된 파일이 유효한 Windows 실행파일(MZ)이 아닙니다." };
  }

  // 최종 설치 파일은 G:\내 드라이브\10.Program\13.AuDoc_Auth_Server(DEPLOY_INSTALL_FOLDER_ID)에서 일원 관리
  const folder = DriveApp.getFolderById(DEPLOY_INSTALL_FOLDER_ID);
  const allIt = folder.getFiles();
  while (allIt.hasNext()) {
    const oldF = allIt.next();
    if (/^AuDoc_Auth_Server_v[\d.]+\.exe$/i.test(String(oldF.getName() || ""))) {
      try { oldF.setTrashed(true); } catch (e) {}
    }
  }
  const savedFile = folder.createFile(blob);

  // Android APK도 함께 전달된 경우 같은 폴더(10.Program/13.AuDoc_Auth_Server)에 자동 동기화
  let savedApk = null;
  let apkBytesLen = 0;
  const apkDownloadUrl = String((body && body.apkDownloadUrl) || "").trim();
  const apkFileName = String((body && body.apkFileName) || ("AuDoc_Auth_Server_v" + version + ".apk")).trim();
  if (apkDownloadUrl && /\.apk$/i.test(apkFileName)) {
    const apkResp = UrlFetchApp.fetch(apkDownloadUrl, { followRedirects: true, muteHttpExceptions: true });
    if (apkResp.getResponseCode() === 200) {
      const apkBlob = apkResp.getBlob().setName(apkFileName);
      const apkBytes = apkBlob.getBytes();
      // APK(ZIP) 매직 헤더('PK') 검증
      if (apkBytes && apkBytes.length > 1024 && apkBytes[0] === 80 && apkBytes[1] === 75) {
        const apkIt = folder.getFiles();
        while (apkIt.hasNext()) {
          const oldA = apkIt.next();
          if (/^AuDoc_Auth_Server_v[\d.]+\.apk$/i.test(String(oldA.getName() || ""))) {
            try { oldA.setTrashed(true); } catch (e) {}
          }
        }
        savedApk = folder.createFile(apkBlob);
        apkBytesLen = apkBytes.length;
      }
    }
  }

  const nowText = Utilities.formatDate(new Date(), "Asia/Seoul", "yyyy-MM-dd HH:mm:ss");
  const patchManifest = {
    version: version,
    fileName: fileName,
    fileId: savedFile.getId(),
    fileSize: bytes.length,
    directDownloadUrl: downloadUrl,
    apkFileName: savedApk ? apkFileName : "",
    apkFileId: savedApk ? savedApk.getId() : "",
    apkFileSize: apkBytesLen,
    apkDownloadUrl: apkDownloadUrl,
    releaseNotes: releaseNotes,
    updatedAt: nowText,
  };
  writeJsonToAuthFolder_(PATCH_MANIFEST_FILENAME, patchManifest);

  // version_manifest.json도 함께 최신 버전으로 자동 갱신
  const vManifest = readVersionManifest_() || {};
  vManifest.latest_version = version;
  vManifest.release_notes = releaseNotes;
  vManifest.updated_at = nowText;
  vManifest.exe_file_id = savedFile.getId();
  vManifest.exe_file_name = fileName;
  vManifest.exe_download_url = downloadUrl;
  if (savedApk) {
    vManifest.apk_file_id = savedApk.getId();
    vManifest.apk_file_name = apkFileName;
    vManifest.apk_download_url = apkDownloadUrl;
  }
  writeJsonToAuthFolder_(VERSION_MANIFEST_FILENAME, vManifest);

  return {
    ok: true,
    version: version,
    fileId: savedFile.getId(),
    fileName: fileName,
    fileSize: bytes.length,
    apkFileId: savedApk ? savedApk.getId() : "",
    apkFileName: savedApk ? apkFileName : "",
    apkFileSize: apkBytesLen,
    updatedAt: nowText,
  };
}

function handleCheckPcAppUpdate_(currentVersion) {
  const cur = String(currentVersion || "0.0.0").replace(/^v/i, "").trim();
  const pm = readPatchManifest_();
  if (!pm || !pm.version) {
    return {
      ok: true,
      currentVersion: cur,
      latestVersion: APP_VERSION,
      hasUpdate: compareSemver_(APP_VERSION, cur) > 0,
      directDownloadUrl: "",
      fileId: "",
      fileName: "",
      releaseNotes: "최신 패치 매니페스트 대기 중",
      updatedAt: APP_BUILD_DATE,
    };
  }
  return {
    ok: true,
    currentVersion: cur,
    latestVersion: String(pm.version),
    hasUpdate: compareSemver_(pm.version, cur) > 0,
    directDownloadUrl: String(pm.directDownloadUrl || ""),
    fileId: String(pm.fileId || ""),
    fileName: String(pm.fileName || ""),
    fileSize: Number(pm.fileSize || 0),
    releaseNotes: String(pm.releaseNotes || ""),
    updatedAt: String(pm.updatedAt || ""),
  };
}

function handleDownloadPatchChunk_(body) {
  const reqFileId = String((body && body.fileId) || "").trim();
  const offset = Math.max(0, parseInt((body && body.offset) || 0, 10) || 0);
  const chunkSize = Math.max(65536, Math.min(2097152, parseInt((body && body.chunkSize) || 1572864, 10) || 1572864));

  // 보안: 반드시 13.3AuDoc_Auth_Server(최우선) 또는 13.AuDoc_Auth_Server 직하 .exe 파일만 허용
  const searchFolderIds = [DEPLOY_INSTALL_FOLDER_ID, AUTH_SERVER_FOLDER_ID];
  let targetFile = null;
  for (let fi = 0; fi < searchFolderIds.length && !targetFile; fi++) {
    try {
      const folder = DriveApp.getFolderById(searchFolderIds[fi]);
      const it = folder.getFiles();
      while (it.hasNext()) {
        const f = it.next();
        if (!/\.exe$/i.test(String(f.getName() || ""))) continue;
        if (reqFileId && f.getId() === reqFileId) {
          targetFile = f;
          break;
        }
        if (!reqFileId) {
          targetFile = f;
        }
      }
    } catch (e) {}
  }
  if (!targetFile) {
    return { ok: false, error: "10.Program > 13.AuDoc_Auth_Server 폴더에서 .exe 패치 파일을 찾을 수 없습니다." };
  }
  const bytes = targetFile.getBlob().getBytes();
  const totalSize = bytes.length;
  if (offset >= totalSize) {
    return { ok: true, eof: true, totalSize: totalSize, offset: offset, dataBase64: "" };
  }
  const end = Math.min(totalSize, offset + chunkSize);
  const slice = bytes.slice(offset, end);
  return {
    ok: true,
    eof: end >= totalSize,
    totalSize: totalSize,
    offset: offset,
    nextOffset: end,
    fileName: targetFile.getName(),
    dataBase64: Utilities.base64Encode(slice),
  };
}

// =========================================================================
// 내부 유틸리티 · 메타데이터 · CSV 백업/저장
// =========================================================================

function getCurrentActiveUserEmail_() {
  try {
    return String(Session.getActiveUser().getEmail() || "").trim().toLowerCase();
  } catch (e) {
    return "";
  }
}

function normalizeAdminEmailList_(rawList) {
  const out = [];
  const seen = {};
  const arr = Array.isArray(rawList)
    ? rawList
    : (typeof rawList === "string" ? rawList.split(/[\s,;]+/) : []);
  arr.forEach(function (v) {
    const clean = String(v || "").trim().toLowerCase();
    if (!clean || !isValidEmail_(clean) || seen[clean]) return;
    seen[clean] = true;
    out.push(clean);
  });
  return out;
}

function getDynamicAdminEmails_(metaObj) {
  const meta = metaObj || readAuthMeta_();
  return normalizeAdminEmailList_(meta && meta.adminEmails);
}

function getAllowedAdminEmails_(metaObj) {
  const list = [];
  const owner = getEffectiveOwnerEmail_();
  if (owner) list.push(owner);
  normalizeAdminEmailList_(ADMIN_EMAILS).forEach(function (e) { list.push(e); });
  getDynamicAdminEmails_(metaObj).forEach(function (e) { list.push(e); });
  return normalizeAdminEmailList_(list);
}

function assertAdmin_() {
  const email = getCurrentActiveUserEmail_();
  if (!email) return;
  const meta = readAuthMeta_();
  const staticList = normalizeAdminEmailList_(ADMIN_EMAILS);
  const dynamicList = getDynamicAdminEmails_(meta);
  if (staticList.length === 0 && dynamicList.length === 0) return;
  const allowed = getAllowedAdminEmails_(meta);
  if (allowed.indexOf(email) === -1) {
    throw new Error("오독인증서버 관리자 권한이 없는 구글 계정입니다: " + email);
  }
}

function getMasterParentFolder_() {
  const file = DriveApp.getFileById(MASTER_CSV_FILE_ID);
  const parents = file.getParents();
  return parents.hasNext() ? parents.next() : DriveApp.getRootFolder();
}

function pruneActivitiesByDays_(list, retentionDays) {
  if (!Array.isArray(list)) return [];
  const days = Math.max(7, Math.min(365, Number(retentionDays || ACTIVITY_RETENTION_DAYS) || 90));
  const cutoff = new Date(new Date().getTime() - days * 86400000);
  const cutStr = Utilities.formatDate(cutoff, "Asia/Seoul", "yyyy-MM-dd HH:mm:ss");
  return list
    .filter(function (a) { return a && (!a.time || String(a.time) >= cutStr); })
    .sort(function (a, b) { return String(b.time || "").localeCompare(String(a.time || "")); })
    .slice(0, 5000);
}

function withScriptLock_(fn, waitMs) {
  const lock = LockService.getScriptLock();
  const locked = lock.tryLock(Number(waitMs || 8000));
  if (!locked) {
    throw new Error("다른 요청이 처리 중입니다. 잠시 후 다시 시도해 주세요.");
  }
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

function normalizeActivityRecord_(a) {
  if (!a || typeof a !== "object") return null;
  const rawTime = String(a.time || a.timestamp || "").trim();
  const rawApp = String(a.client_app || a.app || "audoc_pc").trim();
  const rawType = String(a.activity_type || a.action || "other").trim();
  const rawTarget = String(a.target_name || a.target || "").trim();
  const rawCount = Number(a.item_count != null ? a.item_count : (a.count != null ? a.count : 1)) || 1;
  return {
    id: String(a.id || ("act_" + rawTime + "_" + rawTarget)),
    time: rawTime,
    username: String(a.username || "").trim(),
    main_company: String(a.main_company || "").trim(),
    activity_type: rawType,
    client_app: rawApp,
    target_name: rawTarget,
    item_count: rawCount,
    detail: String(a.detail || "").trim(),
  };
}

function readActivityDb_() {
  const parent = getMasterParentFolder_();
  const it = parent.getFilesByName(ACTIVITY_DB_FILENAME);
  if (!it.hasNext()) return { activities: [], downloadLinks: null };
  try {
    const parsed = JSON.parse(it.next().getBlob().getDataAsString("UTF-8"));
    if (parsed && Array.isArray(parsed.activities)) {
      const normalized = parsed.activities.map(normalizeActivityRecord_).filter(Boolean);
      parsed.activities = pruneActivitiesByDays_(normalized, parsed.retentionDays || ACTIVITY_RETENTION_DAYS);
    }
    return parsed;
  } catch (e) {
    return { activities: [], downloadLinks: null };
  }
}

function readAuthMeta_() {
  const parent = getMasterParentFolder_();
  const it = parent.getFilesByName(AUTH_META_FILENAME);
  const fallback = {
    groups: null,
    userMeta: {},
    companyCalendars: {},
    userCalendarRoles: {},
    userCalendarMatrix: {},
    calendarSyncEnabled: true,
    calendarAutoCreate: false,
    userAccessScopes: {},
    clientLinks: {},
    adminEmails: [],
    storageSnapshot: null,
  };
  if (!it.hasNext()) return fallback;
  try {
    const parsed = JSON.parse(it.next().getBlob().getDataAsString("UTF-8"));
    if (parsed && typeof parsed === "object") {
      return {
        groups: Array.isArray(parsed.groups) ? parsed.groups : null,
        userMeta: (parsed.userMeta && typeof parsed.userMeta === "object") ? parsed.userMeta : {},
        companyCalendars: (parsed.companyCalendars && typeof parsed.companyCalendars === "object") ? parsed.companyCalendars : {},
        userCalendarRoles: (parsed.userCalendarRoles && typeof parsed.userCalendarRoles === "object") ? parsed.userCalendarRoles : {},
        userCalendarMatrix: normalizeUserCalendarMatrix_(parsed.userCalendarMatrix),
        calendarSyncEnabled: parsed.calendarSyncEnabled !== false,
        calendarAutoCreate: Boolean(parsed.calendarAutoCreate),
        userAccessScopes: normalizeUserAccessScopes_(parsed.userAccessScopes),
        clientLinks: normalizeClientLinks_(parsed.clientLinks),
        adminEmails: normalizeAdminEmailList_(parsed.adminEmails),
        storageSnapshot: (parsed.storageSnapshot && typeof parsed.storageSnapshot === "object") ? parsed.storageSnapshot : null,
      };
    }
    return fallback;
  } catch (e) {
    return fallback;
  }
}

function mergeAuthMeta_(prevMeta, nextObj) {
  const base = prevMeta || {
    groups: null,
    userMeta: {},
    companyCalendars: {},
    userCalendarRoles: {},
    userCalendarMatrix: {},
    calendarSyncEnabled: true,
    calendarAutoCreate: false,
    userAccessScopes: {},
    clientLinks: {},
    adminEmails: [],
    storageSnapshot: null,
  };
  if (!nextObj || typeof nextObj !== "object") return base;
  return {
    groups: Array.isArray(nextObj.groups) ? nextObj.groups : base.groups,
    userMeta: (nextObj.userMeta && typeof nextObj.userMeta === "object") ? nextObj.userMeta : base.userMeta,
    companyCalendars: (nextObj.companyCalendars && typeof nextObj.companyCalendars === "object")
      ? nextObj.companyCalendars
      : (base.companyCalendars || {}),
    userCalendarRoles: (nextObj.userCalendarRoles && typeof nextObj.userCalendarRoles === "object")
      ? nextObj.userCalendarRoles
      : (base.userCalendarRoles || {}),
    userCalendarMatrix: (nextObj.userCalendarMatrix && typeof nextObj.userCalendarMatrix === "object")
      ? normalizeUserCalendarMatrix_(nextObj.userCalendarMatrix)
      : normalizeUserCalendarMatrix_(base.userCalendarMatrix),
    calendarSyncEnabled: (typeof nextObj.calendarSyncEnabled === "boolean")
      ? nextObj.calendarSyncEnabled
      : (base.calendarSyncEnabled !== false),
    calendarAutoCreate: (typeof nextObj.calendarAutoCreate === "boolean")
      ? nextObj.calendarAutoCreate
      : Boolean(base.calendarAutoCreate),
    userAccessScopes: (nextObj.userAccessScopes && typeof nextObj.userAccessScopes === "object")
      ? normalizeUserAccessScopes_(nextObj.userAccessScopes)
      : normalizeUserAccessScopes_(base.userAccessScopes),
    clientLinks: (nextObj.clientLinks && typeof nextObj.clientLinks === "object")
      ? normalizeClientLinks_(nextObj.clientLinks)
      : normalizeClientLinks_(base.clientLinks),
    adminEmails: Array.isArray(nextObj.adminEmails)
      ? normalizeAdminEmailList_(nextObj.adminEmails)
      : normalizeAdminEmailList_(base.adminEmails),
    storageSnapshot: (nextObj.storageSnapshot && typeof nextObj.storageSnapshot === "object")
      ? nextObj.storageSnapshot
      : (base.storageSnapshot || null),
  };
}

function writeAuthMeta_(obj) {
  const parent = getMasterParentFolder_();
  const it = parent.getFilesByName(AUTH_META_FILENAME);
  const safeObj = {
    updated_at: Utilities.formatDate(new Date(), "Asia/Seoul", "yyyy-MM-dd HH:mm:ss"),
    groups: Array.isArray(obj && obj.groups) ? obj.groups : null,
    userMeta: (obj && obj.userMeta && typeof obj.userMeta === "object") ? obj.userMeta : {},
    companyCalendars: (obj && obj.companyCalendars && typeof obj.companyCalendars === "object") ? obj.companyCalendars : {},
    userCalendarRoles: (obj && obj.userCalendarRoles && typeof obj.userCalendarRoles === "object") ? obj.userCalendarRoles : {},
    userCalendarMatrix: normalizeUserCalendarMatrix_(obj && obj.userCalendarMatrix),
    calendarSyncEnabled: (obj && typeof obj.calendarSyncEnabled === "boolean") ? obj.calendarSyncEnabled : true,
    calendarAutoCreate: Boolean(obj && obj.calendarAutoCreate),
    userAccessScopes: normalizeUserAccessScopes_(obj && obj.userAccessScopes),
    clientLinks: normalizeClientLinks_(obj && obj.clientLinks),
    adminEmails: normalizeAdminEmailList_(obj && obj.adminEmails),
    storageSnapshot: (obj && obj.storageSnapshot && typeof obj.storageSnapshot === "object") ? obj.storageSnapshot : null,
  };
  const text = JSON.stringify(safeObj, null, 2);
  if (it.hasNext()) {
    it.next().setContent(text);
  } else {
    parent.createFile(AUTH_META_FILENAME, text, MimeType.PLAIN_TEXT);
  }
}

function writeActivityDb_(obj) {
  const parent = getMasterParentFolder_();
  const it = parent.getFilesByName(ACTIVITY_DB_FILENAME);
  if (obj && Array.isArray(obj.activities)) obj.activities = pruneActivitiesByDays_(obj.activities, obj.retentionDays || ACTIVITY_RETENTION_DAYS);
  const text = JSON.stringify(obj, null, 2);
  if (it.hasNext()) {
    it.next().setContent(text);
  } else {
    parent.createFile(ACTIVITY_DB_FILENAME, text, MimeType.PLAIN_TEXT);
  }
}

function readMasterCsvText_() {
  const file = DriveApp.getFileById(MASTER_CSV_FILE_ID);
  const blob = file.getBlob();
  let text = "";
  try {
    text = blob.getDataAsString("UTF-8");
    if (text.indexOf("\uFFFD") >= 0) text = blob.getDataAsString("EUC-KR");
  } catch (e) {
    text = blob.getDataAsString("EUC-KR");
  }
  return text.replace(/^\uFEFF/, "");
}

function backupMasterCsv_() {
  try {
    const file = DriveApp.getFileById(MASTER_CSV_FILE_ID);
    const parent = getMasterParentFolder_();
    const it = parent.getFoldersByName("_auth_server_backup");
    const bakFolder = it.hasNext() ? it.next() : parent.createFolder("_auth_server_backup");
    const ts = Utilities.formatDate(new Date(), "Asia/Seoul", "yyyyMMdd_HHmmss");
    file.makeCopy("password_" + ts + ".csv", bakFolder);
  } catch (e) {}
}

function saveMasterCsvText_(csvText) {
  const file = DriveApp.getFileById(MASTER_CSV_FILE_ID);
  file.setContent("\uFEFF" + csvText.replace(/^\uFEFF/, ""));
}

function jsonOut_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}


// =========================================================================
// v4.7.0: 주기업 전체 스토리지 사용량 집계 엔진 (서류 + 사진 통합, 타임아웃 방어)
// =========================================================================

function getDriveAccountQuotaSafe_() {
  let used = 0;
  let limit = 0;
  try { used = Number(DriveApp.getStorageUsed() || 0); } catch (e) {}
  try { limit = Number(DriveApp.getStorageLimit() || 0); } catch (e) {}
  return { usedBytes: used, limitBytes: limit };
}

function listTopCompanyFolders_(rootFolderId) {
  const result = [];
  const seen = {};
  try {
    // 반드시 구글 드라이브 폴더 ID로만 조회 (폴더명 변경에 영향 없음)
    const root = DriveApp.getFolderById(rootFolderId);

    // 1) 일반 폴더 (숫자로 시작하고 한글 주기업명이 있는 폴더만)
    const fIt = root.getFolders();
    while (fIt.hasNext()) {
      const f = fIt.next();
      const rawName = String(f.getName() || "").trim();
      const parsed = parseNumericMainCompanyName_(rawName);
      if (!parsed) continue;
      const fid = f.getId();
      if (seen[fid]) continue;
      seen[fid] = true;
      result.push({
        sortNum: parsed.sortNum,
        rawName: parsed.rawName,
        cleanName: parsed.cleanName,
        key: parsed.key,
        folder: f,
        folderId: fid,
        isShortcut: false,
      });
    }

    // 2) 폴더 바로가기만 허용 (일반 파일은 완전 제외)
    const scIt = root.getFiles();
    while (scIt.hasNext()) {
      const f = scIt.next();
      if (f.getMimeType() !== "application/vnd.google-apps.shortcut") continue;
      const tMime = f.getTargetMimeType ? f.getTargetMimeType() : "";
      if (tMime && tMime !== "application/vnd.google-apps.folder") continue;
      const rawName = String(f.getName() || "").trim();
      const parsed = parseNumericMainCompanyName_(rawName);
      if (!parsed) continue;
      try {
        const targetId = f.getTargetId();
        if (!targetId || seen[targetId]) continue;
        const tf = DriveApp.getFolderById(targetId);
        seen[targetId] = true;
        result.push({
          sortNum: parsed.sortNum,
          rawName: parsed.rawName,
          cleanName: parsed.cleanName,
          key: parsed.key,
          folder: tf,
          folderId: targetId,
          isShortcut: true,
        });
      } catch (scErr) {}
    }
  } catch (err) {}

  result.sort(function (a, b) {
    if (a.sortNum !== b.sortNum) return a.sortNum - b.sortNum;
    return a.cleanName.localeCompare(b.cleanName, "ko");
  });
  return result;
}

// 초고속 Drive REST API v3 병렬 배치 스토리지 스캔 (폴더 15개 동시 조회, pageSize=1000)
function scanFolderStorageFastV3_(rootFolderId, deadlineMs, visitedIds) {
  let bytes = 0;
  let files = 0;
  let folders = 0;
  let truncated = false;

  const token = ScriptApp.getOAuthToken();
  const headers = { Authorization: "Bearer " + token };
  let currentLevel = [{ id: String(rootFolderId), depth: 0 }];
  const BATCH_SIZE = 25;

  while (currentLevel.length > 0) {
    if (new Date().getTime() >= deadlineMs) {
      truncated = true;
      break;
    }
    const nextLevel = [];
    // 중복 방문 제거
    const batchQueue = [];
    for (let i = 0; i < currentLevel.length; i++) {
      const item = currentLevel[i];
      if (!item || !item.id || visitedIds[item.id]) continue;
      visitedIds[item.id] = true;
      batchQueue.push(item);
    }

    // 페이지네이션 처리용 작업 목록
    let pending = batchQueue.map(function (it) {
      return { id: it.id, depth: it.depth, pageToken: "" };
    });

    while (pending.length > 0) {
      if (new Date().getTime() >= deadlineMs) {
        truncated = true;
        break;
      }
      const chunk = pending.splice(0, BATCH_SIZE);
      const reqs = chunk.map(function (job) {
        const q = "'" + job.id.replace(/'/g, "\\'") + "' in parents and trashed = false";
        let url = "https://www.googleapis.com/drive/v3/files?q=" + encodeURIComponent(q)
          + "&fields=" + encodeURIComponent("nextPageToken,files(id,mimeType,size,shortcutDetails(targetId,targetMimeType))")
          + "&pageSize=1000&includeItemsFromAllDrives=true&supportsAllDrives=true";
        if (job.pageToken) {
          url += "&pageToken=" + encodeURIComponent(job.pageToken);
        }
        return { url: url, method: "get", headers: headers, muteHttpExceptions: true };
      });

      const resps = UrlFetchApp.fetchAll(reqs);
      for (let rIdx = 0; rIdx < resps.length; rIdx++) {
        const resp = resps[rIdx];
        const job = chunk[rIdx];
        if (!resp || resp.getResponseCode() !== 200) {
          throw new Error("Drive v3 HTTP " + (resp ? resp.getResponseCode() : "ERR"));
        }
        const data = JSON.parse(resp.getContentText() || "{}");
        const items = Array.isArray(data.files) ? data.files : [];
        for (let k = 0; k < items.length; k++) {
          const it = items[k];
          const mime = String(it.mimeType || "");
          if (mime === "application/vnd.google-apps.folder") {
            folders++;
            if (job.depth < STORAGE_MAX_DEPTH && !visitedIds[it.id]) {
              nextLevel.push({ id: it.id, depth: job.depth + 1 });
            }
          } else if (mime === "application/vnd.google-apps.shortcut") {
            const sd = it.shortcutDetails || {};
            if (sd.targetMimeType === "application/vnd.google-apps.folder" && sd.targetId) {
              folders++;
              if (job.depth < STORAGE_MAX_DEPTH && !visitedIds[sd.targetId]) {
                nextLevel.push({ id: sd.targetId, depth: job.depth + 1 });
              }
            }
          } else {
            files++;
            bytes += Number(it.size || 0);
          }
        }
        if (data.nextPageToken) {
          pending.push({ id: job.id, depth: job.depth, pageToken: data.nextPageToken });
        }
      }
    }

    currentLevel = nextLevel;
  }

  return { bytes: bytes, files: files, folders: folders, truncated: truncated };
}

function scanFolderStorageRecursive_(rootFolder, deadlineMs, visitedIds) {
  // 1순위: Drive REST API v3 초고속 병렬 배치 엔진
  try {
    const fid = rootFolder.getId();
    return scanFolderStorageFastV3_(fid, deadlineMs, visitedIds);
  } catch (v3Err) {
    // 2순위: DriveApp 안전 폴백
  }

  let bytes = 0;
  let files = 0;
  let folders = 0;
  let truncated = false;
  const queue = [{ folder: rootFolder, depth: 0 }];

  while (queue.length > 0) {
    if (new Date().getTime() >= deadlineMs) {
      truncated = true;
      break;
    }
    const cur = queue.shift();
    if (!cur || !cur.folder) continue;
    let fid = "";
    try { fid = cur.folder.getId(); } catch (e) { continue; }
    if (visitedIds[fid]) continue;
    visitedIds[fid] = true;

    try {
      const fIt = cur.folder.getFiles();
      while (fIt.hasNext()) {
        if (new Date().getTime() >= deadlineMs) {
          truncated = true;
          break;
        }
        const file = fIt.next();
        const mime = file.getMimeType();
        if (mime === "application/vnd.google-apps.shortcut") {
          if (cur.depth < STORAGE_MAX_DEPTH) {
            try {
              const tMime = file.getTargetMimeType ? file.getTargetMimeType() : "";
              const tId = file.getTargetId();
              if (tId && !visitedIds[tId] && tMime === "application/vnd.google-apps.folder") {
                queue.push({ folder: DriveApp.getFolderById(tId), depth: cur.depth + 1 });
                folders++;
              }
            } catch (se) {}
          }
          continue;
        }
        files++;
        try {
          bytes += Number(file.getSize() || 0);
        } catch (szErr) {}
      }
    } catch (fErr) {}

    if (truncated) break;
    if (cur.depth >= STORAGE_MAX_DEPTH) continue;

    try {
      const subIt = cur.folder.getFolders();
      while (subIt.hasNext()) {
        if (new Date().getTime() >= deadlineMs) {
          truncated = true;
          break;
        }
        const sf = subIt.next();
        const sfid = sf.getId();
        if (!visitedIds[sfid]) {
          queue.push({ folder: sf, depth: cur.depth + 1 });
          folders++;
        }
      }
    } catch (dErr) {}
  }

  return { bytes: bytes, files: files, folders: folders, truncated: truncated };
}

function gasGetCompanyStorageSummary() {
  try {
    assertAdmin_();
    const meta = readAuthMeta_();
    const quota = getDriveAccountQuotaSafe_();
    const snap = (meta && meta.storageSnapshot && typeof meta.storageSnapshot === "object") ? meta.storageSnapshot : null;
    return {
      ok: true,
      hasSnapshot: Boolean(snap && Array.isArray(snap.companies)),
      driveQuota: quota,
      snapshot: snap,
    };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

function gasCalculateCompanyStorage(forceRefresh, targetCompanyName) {
  try {
    assertAdmin_();
    const targetKey = targetCompanyName ? normalizeCompanyKey_(targetCompanyName) : "";
    const startedMs = new Date().getTime();
    const deadlineMs = startedMs + STORAGE_MAX_SCAN_MS;
    const quota = getDriveAccountQuotaSafe_();

    // 반드시 구글 드라이브 폴더 ID로만 조회 (폴더명 변경 무관)
    // 1) 마스터 주기업 목록은 오직 BUYER_ROOT_FOLDER_ID (1.1.AuDoc 구매업체)에서만 추출
    const buyerEntries = listTopCompanyFolders_(BUYER_ROOT_FOLDER_ID);
    // 2) 사진폴더는 PHOTO_ROOT_FOLDER_ID (5.1.PHOTO(기업체))에서 숫자 접두사 주기업 폴더만 추출
    const photoEntries = listTopCompanyFolders_(PHOTO_ROOT_FOLDER_ID);

    const compMap = {};
    const compBySortNum = {};

    buyerEntries.forEach(function (e) {
      const k = e.key || e.cleanName;
      if (!compMap[k]) {
        compMap[k] = {
          key: k,
          sortNum: e.sortNum,
          name: e.cleanName,
          rawName: e.rawName,
          buyerFolders: [],
          photoFolders: [],
        };
      }
      compMap[k].buyerFolders.push(e.folder);
      if (e.sortNum && !compBySortNum[e.sortNum]) {
        compBySortNum[e.sortNum] = compMap[k];
      }
    });

    // 사진폴더 매칭: 1순위 정규화 기업명((사진) 제거 후) 일치, 2순위 앞 번호(sortNum) 일치
    // 구매업체(BUYER_ROOT_FOLDER_ID)에 없는 별도 주기업은 생성하지 않음
    photoEntries.forEach(function (e) {
      const matched = compMap[e.key] || (e.sortNum ? compBySortNum[e.sortNum] : null);
      if (matched) {
        matched.photoFolders.push(e.folder);
      }
    });

    const prevMeta = readAuthMeta_();
    const prevSnap = (prevMeta && prevMeta.storageSnapshot && Array.isArray(prevMeta.storageSnapshot.companies))
      ? prevMeta.storageSnapshot
      : null;
    const prevByKey = {};
    if (prevSnap) {
      prevSnap.companies.forEach(function (c) {
        if (c && c.key) prevByKey[c.key] = c;
      });
    }

    const keys = Object.keys(compMap).sort(function (a, b) {
      return (compMap[a].sortNum || 999) - (compMap[b].sortNum || 999);
    });
    const results = [];
    let anyTruncated = false;

    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const info = compMap[k];

      // 특정 주기업 단독 갱신 모드인 경우 다른 주기업은 기존 캐시 유지
      if (targetKey && k !== targetKey) {
        if (prevByKey[k]) {
          results.push(prevByKey[k]);
        } else {
          results.push({
            key: k,
            sortNum: info.sortNum,
            name: info.name,
            buyerBytes: 0,
            buyerFiles: 0,
            photoBytes: 0,
            photoFiles: 0,
            totalBytes: 0,
            totalFiles: 0,
            subFolderCount: 0,
            truncated: false,
            scannedAt: "",
          });
        }
        continue;
      }

      const visitedBuyer = {};
      const visitedPhoto = {};
      let buyerBytes = 0, buyerFiles = 0, photoBytes = 0, photoFiles = 0, subFolders = 0;
      let compTruncated = false;

      // 서류폴더(1.1.AuDoc 구매업체)와 사진폴더(5.1.PHOTO)에 독립 시간 예산(50%/50%) 배정
      // 서류폴더가 커도 사진폴더 스캔이 절대 0ms로 굶지 않도록 보장
      const compStartMs = new Date().getTime();
      const totalRemainMs = Math.max(10000, deadlineMs - compStartMs);
      const remainCompanies = targetKey ? 1 : Math.max(1, keys.length - i);
      const compBudgetMs = targetKey ? totalRemainMs : Math.max(10000, Math.floor(totalRemainMs / remainCompanies));
      const hasPhotoFolders = info.photoFolders.length > 0;
      const buyerDeadlineMs = compStartMs + (hasPhotoFolders ? Math.floor(compBudgetMs * 0.45) : compBudgetMs);
      // 서류폴더가 일찍 끝나면 남은 전체 시간을 사진폴더(5.1.PHOTO)에 모두 부여!
      const photoDeadlineMs = compStartMs + compBudgetMs;

      for (let b = 0; b < info.buyerFolders.length; b++) {
        const r = scanFolderStorageRecursive_(info.buyerFolders[b], buyerDeadlineMs, visitedBuyer);
        buyerBytes += r.bytes;
        buyerFiles += r.files;
        subFolders += r.folders;
        if (r.truncated) compTruncated = true;
      }
      for (let p = 0; p < info.photoFolders.length; p++) {
        const r = scanFolderStorageRecursive_(info.photoFolders[p], photoDeadlineMs, visitedPhoto);
        photoBytes += r.bytes;
        photoFiles += r.files;
        subFolders += r.folders;
        if (r.truncated) compTruncated = true;
      }

      if (compTruncated) anyTruncated = true;
      results.push({
        key: k,
        sortNum: info.sortNum,
        name: info.name,
        buyerBytes: buyerBytes,
        buyerFiles: buyerFiles,
        photoBytes: photoBytes,
        photoFiles: photoFiles,
        totalBytes: buyerBytes + photoBytes,
        totalFiles: buyerFiles + photoFiles,
        subFolderCount: subFolders,
        buyerFolderCount: info.buyerFolders.length,
        photoFolderCount: info.photoFolders.length,
        truncated: compTruncated,
        scannedAt: Utilities.formatDate(new Date(), "Asia/Seoul", "yyyy-MM-dd HH:mm:ss"),
      });
    }

    results.sort(function (a, b) { return (b.totalBytes || 0) - (a.totalBytes || 0); });

    const totalBuyerBytes = results.reduce(function (s, c) { return s + (c.buyerBytes || 0); }, 0);
    const totalPhotoBytes = results.reduce(function (s, c) { return s + (c.photoBytes || 0); }, 0);
    const totalBytes = totalBuyerBytes + totalPhotoBytes;
    const totalFiles = results.reduce(function (s, c) { return s + (c.totalFiles || 0); }, 0);

    const snapshot = {
      scannedAt: Utilities.formatDate(new Date(), "Asia/Seoul", "yyyy-MM-dd HH:mm:ss"),
      elapsedMs: new Date().getTime() - startedMs,
      truncated: anyTruncated,
      totalBytes: totalBytes,
      totalBuyerBytes: totalBuyerBytes,
      totalPhotoBytes: totalPhotoBytes,
      totalFiles: totalFiles,
      companies: results,
    };

    try {
      withScriptLock_(function () {
        const freshMeta = readAuthMeta_();
        freshMeta.storageSnapshot = snapshot;
        writeAuthMeta_(freshMeta);
      }, 6000);
    } catch (saveErr) {}

    return {
      ok: true,
      driveQuota: quota,
      snapshot: snapshot,
    };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

// =========================================================================
// GitHub Pages PWA / Windows PC(.exe) 프론트엔드 RPC 브릿지 (화이트리스트)
// =========================================================================
function handleFrontendRpc_(body) {
  const fn = String((body && body.fn) || "").trim();
  const args = Array.isArray(body && body.args) ? body.args : [];
  const allowed = {
    gasCheckAppUpdate: function (a) { return gasCheckAppUpdate(a[0]); },
    gasGetAuthConfig: function () { return gasGetAuthConfig(); },
    gasRequestAdminOtp: function (a) { return gasRequestAdminOtp(a[0]); },
    gasVerifyAdminOtp: function (a) { return gasVerifyAdminOtp(a[0], a[1], a[2]); },
    gasVerifyAdminSession: function (a) { return gasVerifyAdminSession(a[0]); },
    gasLogoutAdminSession: function (a) { return gasLogoutAdminSession(a[0]); },
    gasVerifyAdminPassword: function (a) { return gasVerifyAdminPassword(a[0]); },
    gasLoadMasterCsv: function () { return gasLoadMasterCsv(); },
    gasSaveMasterCsv: function (a) { return gasSaveMasterCsv(a[0], a[1]); },
    gasListGoogleCalendars: function () { return gasListGoogleCalendars(); },
    gasSyncAllCalendarPermissions: function (a) { return gasSyncAllCalendarPermissions(a[0], a[1]); },
    gasSyncUserCalendarMatrix: function (a) { return gasSyncUserCalendarMatrix(a[0], a[1]); },
    gasLoadActivityData: function () { return gasLoadActivityData(); },
    gasSaveActivityData: function (a) { return gasSaveActivityData(a[0]); },
    gasScanDriveActivity: function () { return gasScanDriveActivity(); },
    gasSaveAdminAccounts: function (a) { return gasSaveAdminAccounts(a[0], a[1]); },
    gasSaveClientLinks: function (a) { return gasSaveClientLinks(a[0]); },
    gasLoadCompaniesFromDrive: function (a) { return gasLoadCompaniesFromDrive(a[0]); },
    gasGetCompanyStorageSummary: function () { return gasGetCompanyStorageSummary(); },
    gasCalculateCompanyStorage: function (a) { return gasCalculateCompanyStorage(a[0], a[1]); },
    gasGetFirestoreStatus: function () { return gasGetFirestoreStatus(); },
    gasMigrateCsvToFirestore: function () { return gasMigrateCsvToFirestore(); },
  };
  if (!allowed[fn]) {
    return { ok: false, error: "허용되지 않은 RPC 함수입니다: " + fn };
  }
  try {
    const result = allowed[fn](args);
    return { ok: true, result: result };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
}

// =========================================================================
// v5.1.0: Google Firebase Firestore 주 DB + 구글 드라이브 CSV 실시간 백업/장애 전환 엔진
// =========================================================================
// [Apps Script 프로젝트 설정 > 스크립트 속성]에 아래 3개 등록:
//   1. FIREBASE_PROJECT_ID   : 예) firtstdh
//   2. FIREBASE_CLIENT_EMAIL : serviceAccountKey.json의 client_email 값
//   3. FIREBASE_PRIVATE_KEY  : serviceAccountKey.json의 private_key 값 (-----BEGIN PRIVATE KEY-----... 전체)
// =========================================================================

const FS_SYSTEM_COLLECTION = "audoc_system";
const FS_SNAPSHOT_DOC_ID = "auth_snapshot";
const FS_USERS_COLLECTION = "audoc_users";
const FS_TOKEN_CACHE_KEY = "audoc_fs_oauth_token_v1";

function sanitizeScriptPropVal_(raw) {
  let s = String(raw || "").trim();
  if (s.endsWith(",")) s = s.slice(0, -1).trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function getFirestoreConfig_() {
  const props = PropertiesService.getScriptProperties();
  const projectId = sanitizeScriptPropVal_(props.getProperty("FIREBASE_PROJECT_ID"));
  const clientEmail = sanitizeScriptPropVal_(props.getProperty("FIREBASE_CLIENT_EMAIL"));
  let privateKey = sanitizeScriptPropVal_(props.getProperty("FIREBASE_PRIVATE_KEY"));
  if (privateKey) {
    privateKey = privateKey.replace(/\\n/g, "\n").replace(/\r\n/g, "\n").trim();
  }
  return {
    projectId: projectId,
    clientEmail: clientEmail,
    privateKey: privateKey,
    configured: Boolean(projectId && clientEmail && privateKey && privateKey.indexOf("BEGIN PRIVATE KEY") >= 0),
  };
}

function isFirestoreConfigured_() {
  try {
    return getFirestoreConfig_().configured;
  } catch (e) {
    return false;
  }
}

function base64UrlEncodeBytes_(bytes) {
  return Utilities.base64EncodeWebSafe(bytes).replace(/=+$/, "");
}

function getFirestoreAccessToken_() {
  const cache = CacheService.getScriptCache();
  const cached = cache.get(FS_TOKEN_CACHE_KEY);
  if (cached) return cached;

  const cfg = getFirestoreConfig_();
  if (!cfg.configured) {
    throw new Error("Firestore 스크립트 속성(FIREBASE_PROJECT_ID / FIREBASE_CLIENT_EMAIL / FIREBASE_PRIVATE_KEY)이 설정되지 않았습니다.");
  }

  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT" };
  const claim = {
    iss: cfg.clientEmail,
    scope: "https://www.googleapis.com/auth/datastore",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  };

  const unsigned =
    base64UrlEncodeBytes_(Utilities.newBlob(JSON.stringify(header)).getBytes()) +
    "." +
    base64UrlEncodeBytes_(Utilities.newBlob(JSON.stringify(claim)).getBytes());

  const sigBytes = Utilities.computeRsaSha256Signature(unsigned, cfg.privateKey);
  const jwt = unsigned + "." + base64UrlEncodeBytes_(sigBytes);

  const resp = UrlFetchApp.fetch("https://oauth2.googleapis.com/token", {
    method: "post",
    contentType: "application/x-www-form-urlencoded",
    payload: {
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt,
    },
    muteHttpExceptions: true,
  });

  const code = resp.getResponseCode();
  const body = JSON.parse(resp.getContentText() || "{}");
  if (code !== 200 || !body.access_token) {
    throw new Error("Firestore OAuth 토큰 발급 실패(" + code + "): " + (body.error_description || body.error || resp.getContentText()));
  }

  cache.put(FS_TOKEN_CACHE_KEY, body.access_token, 3000);
  return body.access_token;
}

function fsBaseUrl_(cfg) {
  return "https://firestore.googleapis.com/v1/projects/" + encodeURIComponent(cfg.projectId) + "/databases/(default)/documents";
}

function fsFetch_(method, url, payloadObj) {
  const token = getFirestoreAccessToken_();
  const opts = {
    method: method,
    headers: {
      Authorization: "Bearer " + token,
    },
    muteHttpExceptions: true,
  };
  if (payloadObj !== undefined && payloadObj !== null) {
    opts.contentType = "application/json; charset=UTF-8";
    opts.payload = JSON.stringify(payloadObj);
  }
  const resp = UrlFetchApp.fetch(url, opts);
  const code = resp.getResponseCode();
  const text = resp.getContentText() || "";
  let json = null;
  try {
    json = text ? JSON.parse(text) : {};
  } catch (e) {
    json = { raw: text };
  }
  return { code: code, json: json, text: text };
}

function fsStr_(v) {
  return { stringValue: String(v === undefined || v === null ? "" : v) };
}

function fsBool_(v) {
  return { booleanValue: Boolean(v) };
}

function fsInt_(v) {
  return { integerValue: String(Math.floor(Number(v || 0))) };
}

function fsReadFieldVal_(fieldObj) {
  if (!fieldObj || typeof fieldObj !== "object") return "";
  if ("stringValue" in fieldObj) return String(fieldObj.stringValue);
  if ("booleanValue" in fieldObj) return Boolean(fieldObj.booleanValue);
  if ("integerValue" in fieldObj) return Number(fieldObj.integerValue);
  if ("doubleValue" in fieldObj) return Number(fieldObj.doubleValue);
  return "";
}

function fsDocIdForUser_(username) {
  return String(username || "").trim().toLowerCase().replace(/[\/\s]+/g, "_");
}

function fsReadSnapshot_() {
  const cfg = getFirestoreConfig_();
  if (!cfg.configured) return null;
  const url = fsBaseUrl_(cfg) + "/" + FS_SYSTEM_COLLECTION + "/" + FS_SNAPSHOT_DOC_ID;
  const res = fsFetch_("get", url);
  if (res.code === 404) return null;
  if (res.code !== 200 || !res.json || !res.json.fields) {
    throw new Error("Firestore 스냅샷 읽기 실패(" + res.code + "): " + res.text.slice(0, 300));
  }
  const f = res.json.fields;
  const csvText = fsReadFieldVal_(f.csv_text);
  const metaJson = fsReadFieldVal_(f.meta_json);
  const updatedAt = fsReadFieldVal_(f.updated_at);
  let metaObj = null;
  if (metaJson) {
    try {
      metaObj = JSON.parse(metaJson);
    } catch (e) {
      metaObj = null;
    }
  }
  return {
    csv_text: csvText,
    meta: metaObj,
    updated_at: updatedAt,
    user_count: fsReadFieldVal_(f.user_count),
  };
}

function loadMasterCsvAndMetaDual_() {
  if (isFirestoreConfigured_()) {
    try {
      const snap = fsReadSnapshot_();
      if (snap && snap.csv_text && snap.csv_text.trim() && snap.csv_text.indexOf("\uFFFD") < 0) {
        const metaMerged = snap.meta ? mergeAuthMeta_(null, snap.meta) : readAuthMeta_();
        return {
          csv_text: snap.csv_text,
          meta: metaMerged,
          updated_at: snap.updated_at || "",
          db_source: "firestore",
        };
      }
    } catch (fsErr) {
      Logger.log("[Firestore Fallback -> Drive CSV] " + String(fsErr));
    }
    return {
      csv_text: readMasterCsvText_(),
      meta: readAuthMeta_(),
      updated_at: "",
      db_source: "drive_csv_fallback",
    };
  }
  return {
    csv_text: readMasterCsvText_(),
    meta: readAuthMeta_(),
    updated_at: "",
    db_source: "drive_csv",
  };
}

function verifyClientFromFirestoreSafe_(uid) {
  if (!isFirestoreConfigured_()) return null;
  try {
    const cfg = getFirestoreConfig_();
    const docId = fsDocIdForUser_(uid);
    if (!docId) return null;
    const url = fsBaseUrl_(cfg) + "/" + FS_USERS_COLLECTION + "/" + encodeURIComponent(docId);
    const res = fsFetch_("get", url);
    if (res.code !== 200 || !res.json || !res.json.fields) return null;

    const f = res.json.fields;
    const snap = fsReadSnapshot_();
    const metaNow = (snap && snap.meta) ? mergeAuthMeta_(null, snap.meta) : readAuthMeta_();
    const uMetaNow = (metaNow.userMeta && metaNow.userMeta[uid]) ? metaNow.userMeta[uid] : {};
    const username = fsReadFieldVal_(f.username) || uid;
    const col1 = fsReadFieldVal_(f.col1_pw_or_company);
    const csvComp = uid.indexOf("@") >= 0 ? String(col1 || "").trim() : "";
    const multiComps = getUserMainCompanies_(uid, csvComp, metaNow);
    const acctTypes = Array.isArray(uMetaNow.account_types) && uMetaNow.account_types.length
      ? uMetaNow.account_types
      : (uid.indexOf("@") >= 0 ? ["portal", "campro"] : ["audoc_server"]);
    const scopeNow = (metaNow.userAccessScopes && metaNow.userAccessScopes[uid])
      ? metaNow.userAccessScopes[uid]
      : { enabled: false, scopeMode: "all", subCompanies: [], role: "editor", hideDeploy: false, allowedExts: [], nameKeywords: [] };
    const secStatus = String(fsReadFieldVal_(f.security_status) || "").trim();

    return {
      ok: true,
      db_source: "firestore",
      username: username,
      account_types: acctTypes,
      main_company: multiComps[0] || csvComp,
      main_companies: multiComps,
      access_scope: scopeNow,
      security_status: secStatus,
      suspended: isSuspendedStatus_(secStatus),
      limit_days: String(fsReadFieldVal_(f.limit_days) || "").trim(),
      expiry_info: String(fsReadFieldVal_(f.expiry_info) || "").trim(),
      perm_admin: Boolean(fsReadFieldVal_(f.perm_admin)),
      perm_auto: Boolean(fsReadFieldVal_(f.perm_auto)),
      perm_user: Boolean(fsReadFieldVal_(f.perm_user)),
      perm_bookbinding: Boolean(fsReadFieldVal_(f.perm_bookbinding)),
    };
  } catch (e) {
    Logger.log("[verify_client Firestore Fallback] " + String(e));
    return null;
  }
}

function listExistingFirestoreUserDocIds_(cfg) {
  const ids = [];
  let pageToken = "";
  for (let page = 0; page < 10; page++) {
    let url = fsBaseUrl_(cfg) + "/" + FS_USERS_COLLECTION + "?pageSize=300&mask.fieldPaths=username";
    if (pageToken) url += "&pageToken=" + encodeURIComponent(pageToken);
    const res = fsFetch_("get", url);
    if (res.code !== 200 || !res.json) break;
    const docs = Array.isArray(res.json.documents) ? res.json.documents : [];
    docs.forEach(function (d) {
      if (d && d.name) {
        const parts = String(d.name).split("/");
        ids.push(parts[parts.length - 1]);
      }
    });
    if (!res.json.nextPageToken) break;
    pageToken = res.json.nextPageToken;
  }
  return ids;
}

function syncSnapshotToFirestore_(csvText, metaObj) {
  const cfg = getFirestoreConfig_();
  if (!cfg.configured) {
    return { configured: false, ok: false, error: "not_configured" };
  }
  const nowStr = Utilities.formatDate(new Date(), "Asia/Seoul", "yyyy-MM-dd HH:mm:ss");
  const rows = Utilities.parseCsv(String(csvText || ""));
  const docPrefix = "projects/" + cfg.projectId + "/databases/(default)/documents";

  const writes = [];
  const activeDocIdSet = {};
  let userCount = 0;

  for (let i = 2; i < rows.length; i++) {
    const r = rows[i];
    if (!r || !r.length) continue;
    const uname = String(r[0] || "").trim();
    if (!uname) continue;
    const docId = fsDocIdForUser_(uname);
    if (!docId) continue;

    activeDocIdSet[docId] = true;
    userCount++;

    const pad = function (idx) { return String(r[idx] !== undefined && r[idx] !== null ? r[idx] : "").trim(); };
    const isEmail = uname.indexOf("@") >= 0;
    const col1 = pad(1);
    const secStatus = pad(13);

    writes.push({
      update: {
        name: docPrefix + "/" + FS_USERS_COLLECTION + "/" + docId,
        fields: {
          username: fsStr_(uname),
          col1_pw_or_company: fsStr_(col1),
          main_company: fsStr_(isEmail ? col1 : ""),
          limit_days: fsStr_(pad(2)),
          expiry_info: fsStr_(pad(3)),
          col4: fsStr_(pad(4)),
          col5: fsStr_(pad(5)),
          col6: fsStr_(pad(6)),
          col7: fsStr_(pad(7)),
          perm_admin: fsBool_(pad(8) === "1"),
          perm_auto: fsBool_(pad(9) === "1"),
          perm_user: fsBool_(pad(10) === "1"),
          col11: fsStr_(pad(11)),
          perm_bookbinding: fsBool_(pad(12) === "1"),
          security_status: fsStr_(secStatus),
          suspended: fsBool_(isSuspendedStatus_(secStatus)),
          row_index: fsInt_(i),
          updated_at: fsStr_(nowStr),
        },
      },
    });
  }

  // 기존에 있었으나 CSV에서 삭제된 사용자는 Firestore에서도 정리
  try {
    const existingIds = listExistingFirestoreUserDocIds_(cfg);
    existingIds.forEach(function (oldId) {
      if (!activeDocIdSet[oldId]) {
        writes.push({
          delete: docPrefix + "/" + FS_USERS_COLLECTION + "/" + oldId,
        });
      }
    });
  } catch (e) {}

  // 마스터 스냅샷 문서 (1회 읽기로 전체 콘솔 로드 가능 -> Spark 무료 한도 절약)
  const safeMetaJson = JSON.stringify(metaObj && typeof metaObj === "object" ? metaObj : readAuthMeta_());
  writes.unshift({
    update: {
      name: docPrefix + "/" + FS_SYSTEM_COLLECTION + "/" + FS_SNAPSHOT_DOC_ID,
      fields: {
        csv_text: fsStr_(String(csvText || "")),
        meta_json: fsStr_(safeMetaJson),
        user_count: fsInt_(userCount),
        app_version: fsStr_(APP_VERSION),
        updated_at: fsStr_(nowStr),
      },
    },
  });

  // Firestore commit은 1회 최대 500건 -> 400건 단위로 분할 커밋
  const commitUrl = fsBaseUrl_(cfg) + ":commit";
  const CHUNK_SIZE = 400;
  for (let start = 0; start < writes.length; start += CHUNK_SIZE) {
    const chunk = writes.slice(start, start + CHUNK_SIZE);
    const res = fsFetch_("post", commitUrl, { writes: chunk });
    if (res.code !== 200) {
      throw new Error("Firestore 배치 커밋 실패(" + res.code + "): " + res.text.slice(0, 300));
    }
  }

  return {
    configured: true,
    ok: true,
    project_id: cfg.projectId,
    user_count: userCount,
    total_ops: writes.length,
    updated_at: nowStr,
  };
}

function syncMetaOnlyToFirestore_(metaObj) {
  const cfg = getFirestoreConfig_();
  if (!cfg.configured) return { configured: false, ok: false, error: "not_configured" };
  const nowStr = Utilities.formatDate(new Date(), "Asia/Seoul", "yyyy-MM-dd HH:mm:ss");
  const url =
    fsBaseUrl_(cfg) +
    "/" +
    FS_SYSTEM_COLLECTION +
    "/" +
    FS_SNAPSHOT_DOC_ID +
    "?updateMask.fieldPaths=meta_json&updateMask.fieldPaths=updated_at";
  const res = fsFetch_("patch", url, {
    fields: {
      meta_json: fsStr_(JSON.stringify(metaObj || {})),
      updated_at: fsStr_(nowStr),
    },
  });
  if (res.code !== 200) {
    throw new Error("Firestore 메타 동기화 실패(" + res.code + "): " + res.text.slice(0, 300));
  }
  return { configured: true, ok: true, updated_at: nowStr };
}

/**
 * [Apps Script 편집기 상단에서 바로 실행 가능]
 * 1단계 테스트: 스크립트 속성 및 Firestore 연결 확인
 */
function testFirestoreConnection() {
  const cfg = getFirestoreConfig_();
  if (!cfg.configured) {
    Logger.log("❌ 실패: 프로젝트 설정 > 스크립트 속성에 FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY 3개를 먼저 등록해 주세요.");
    return { ok: false, error: "not_configured" };
  }
  const token = getFirestoreAccessToken_();
  const snap = fsReadSnapshot_();
  const msg = "✅ Firestore 연결 성공! 프로젝트=" + cfg.projectId + ", 기존 스냅샷=" + (snap ? ("있음 (" + snap.user_count + "명, " + snap.updated_at + ")") : "없음 (migrateCsvToFirestore 실행 필요)");
  Logger.log(msg);
  return { ok: true, project_id: cfg.projectId, token_ready: Boolean(token), has_snapshot: Boolean(snap), user_count: snap ? snap.user_count : 0 };
}

/**
 * [Apps Script 편집기 상단에서 바로 실행 가능]
 * 2단계 초기 이전: 현재 구글 드라이브 password.csv + audoc_auth_meta.json 전체를 Firestore로 일괄 복사
 */
function migrateCsvToFirestore() {
  const csvText = readMasterCsvText_();
  const metaObj = readAuthMeta_();
  const result = syncSnapshotToFirestore_(csvText, metaObj);
  Logger.log("✅ CSV -> Firestore 초기 이전 완료! " + JSON.stringify(result));
  return result;
}

/**
 * [Apps Script 편집기 상단에서 바로 실행 가능]
 * 비상 복구용: Firestore의 최신 데이터를 구글 드라이브 password.csv / audoc_auth_meta.json으로 역복원
 */
function restoreCsvFromFirestore() {
  const snap = fsReadSnapshot_();
  if (!snap || !snap.csv_text || !snap.csv_text.trim()) {
    throw new Error("Firestore에 복원할 스냅샷이 없습니다.");
  }
  withScriptLock_(function () {
    backupMasterCsv_();
    saveMasterCsvText_(snap.csv_text);
    if (snap.meta && typeof snap.meta === "object") {
      writeAuthMeta_(mergeAuthMeta_(readAuthMeta_(), snap.meta));
    }
  }, 10000);
  const msg = "✅ Firestore -> Drive CSV 역복원 완료! (사용자 " + snap.user_count + "명, 기준시각: " + snap.updated_at + ")";
  Logger.log(msg);
  return { ok: true, user_count: snap.user_count, updated_at: snap.updated_at };
}

function gasGetFirestoreStatus() {
  try {
    assertAdmin_();
    const cfg = getFirestoreConfig_();
    if (!cfg.configured) {
      return { ok: true, configured: false, db_source: "drive_csv" };
    }
    const snap = fsReadSnapshot_();
    return {
      ok: true,
      configured: true,
      project_id: cfg.projectId,
      has_snapshot: Boolean(snap),
      user_count: snap ? snap.user_count : 0,
      updated_at: snap ? snap.updated_at : "",
      db_source: snap ? "firestore" : "drive_csv_fallback",
    };
  } catch (err) {
    return { ok: false, configured: isFirestoreConfigured_(), error: String(err) };
  }
}

function gasMigrateCsvToFirestore() {
  try {
    assertAdmin_();
    return migrateCsvToFirestore();
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}
