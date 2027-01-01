/**
 * DriveCam Pro (오독캠프로) 전용 초경량 활동 보고 모듈
 * - 현장 카메라 촬영·셔터·오프라인 대기열에 0ms 영향 (완전 비동기 배치 전송)
 * - 사진 1장마다 호출하지 않고 폴더별 업로드 완료 후 15초 디바운스로 1회만 묶어 전송
 * - 지하실 오프라인/타임아웃 시 조용히 무시 (촬영 흐름 차단 없음)
 */
const AuDocCamProReporter = (() => {
  let SERVER_URL = "https://script.google.com/macros/s/AKfycbz74u4FyfmkkqxtWwmrdr2qPMoHWi_hyZTpydBv3A2Q2CVSZYksgPciFvTg7-1Y4yfZ/exec"; // 오독인증서버 실배포 URL 자동 연결됨
  const pendingByFolder = new Map();
  let flushTimer = null;

  function configure(serverUrl) {
    SERVER_URL = String(serverUrl || "").trim();
  }

  function sendFireAndForget(payload) {
    if (!SERVER_URL) return;
    try {
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), 2500);
      fetch(SERVER_URL, {
        method: "POST",
        mode: "no-cors",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify({ action: "record_activity", client_app: "campro", ...payload }),
        signal: controller.signal,
        keepalive: true,
      }).finally(() => clearTimeout(t));
    } catch (_) {
      // 오프라인/지하실 환경에서는 조용히 무시
    }
  }

  function reportLogin(email, mainCompany) {
    sendFireAndForget({
      username: email,
      main_company: mainCompany || "",
      activity_type: "login",
      target_name: "DriveCam Pro 로그인",
      item_count: 1,
      detail: "구글 인증 통과",
    });
  }

  // 사진 업로드 성공 직후 호출 (셔터 시점이 아닌 백그라운드 업로드 완료 시점)
  function queuePhotoUploaded(email, mainCompany, folderName, count = 1) {
    if (!SERVER_URL) return;
    const key = `${email}::${mainCompany}::${folderName}`;
    pendingByFolder.set(key, (pendingByFolder.get(key) || 0) + (Number(count) || 1));
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = setTimeout(flushPending, 15000);
  }

  function flushPending() {
    flushTimer = null;
    if (!SERVER_URL || pendingByFolder.size === 0) return;
    for (const [key, count] of pendingByFolder.entries()) {
      const [email, mainCompany, folderName] = key.split("::");
      sendFireAndForget({
        username: email,
        main_company: mainCompany,
        activity_type: "photo_upload",
        target_name: folderName,
        item_count: count,
        detail: `현장 사진 ${count}장 업로드 완료`,
      });
    }
    pendingByFolder.clear();
  }

  return { configure, reportLogin, queuePhotoUploaded, flushPending };
})();
