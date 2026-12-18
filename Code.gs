// ================= CẤU HÌNH HỆ THỐNG =================
// Các giá trị nhạy cảm (bot token, secret token, salt, tài khoản admin mặc định)
// KHÔNG hard-code trong file này. Xem secrets.gs.example và README.md:
// - Ưu tiên đọc từ Google Apps Script → Project Settings → Script properties.
// - Hoặc khai báo trong file cục bộ secrets.gs (đã được .gitignore bỏ qua).
function _getRuntimeSecret(name) {
  const key = String(name || "").trim();
  if (!key) return "";
  try {
    const prop = PropertiesService.getScriptProperties().getProperty(key);
    if (prop) return String(prop).trim();
  } catch (e) {}
  try {
    if (typeof LOCAL_SECRETS !== "undefined" && LOCAL_SECRETS && LOCAL_SECRETS[key]) {
      return String(LOCAL_SECRETS[key]).trim();
    }
  } catch (e2) {}
  return "";
}

function getBotToken() { return _getRuntimeSecret("ZALO_BOT_TOKEN"); }
function getBaseUrl() { return "https://bot-api.zaloplatforms.com/bot" + getBotToken(); }
function getSignatureSecret() { return _getRuntimeSecret("SIGNATURE_SECRET"); }
function getAuthHashSalt() { return _getRuntimeSecret("AUTH_HASH_SALT"); }

const WEBHOOK_URL = "https://script.google.com/macros/s/AKfycbw4H-lAQzT20jW423s-wUgTOUSyP5hEOExmX5QaNpe1cWAjkF-Qj6l26bg1Awyf7HwGvA/exec";

const SHEET_HOSO = "HoSo";
const SHEET_TRAODOI = "TraoDoi";
const SHEET_CAULENH = "CauLenh";
const SHEET_SUKIEN = "SuKien";
const SHEET_TAIKHOAN = "TaiKhoan";

// Dán Link Google Docs mẫu Giấy tiếp nhận chung vào đây (hoặc dán trực tiếp trên Web ở mục Cấu hình Bot)
const DEFAULT_RECEIPT_DOC_URL = "https://docs.google.com/document/d/1hlnbpZlDyWft3jT-A99VNVj9pUSgW-MRr0pGO84NLHI/edit?usp=sharing";

const _MEM_CACHE = {
  mainSS: null,
  ssById: {},
  initedSS: {},
  events: null,
  botSettings: null
};

function withScriptLock(fn) {
  const lock = LockService.getScriptLock();
  if (lock.tryLock(15000)) {
    try {
      return fn();
    } finally {
      lock.releaseLock();
    }
  }
  return fn();
}

function invalidateEventsCache() {
  _MEM_CACHE.events = null;
  _removeLargeCache("EVENTS_JSON_V2");
}

function invalidateBotSettingsCache() {
  _MEM_CACHE.botSettings = null;
  try { CacheService.getScriptCache().remove("BOT_SETTINGS_V1"); } catch (e) {}
}

function _hashPassword(password) {
  const raw = getAuthHashSalt() + ":" + String(password || "");
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, raw, Utilities.Charset.UTF_8);
  return digest.map(function(b) {
    const v = (b < 0 ? b + 256 : b).toString(16);
    return v.length === 1 ? ("0" + v) : v;
  }).join("");
}

function computeDocumentViewToken(fileId) {
  const raw = getAuthHashSalt() + ":VIEW:" + String(fileId || "").trim();
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, raw, Utilities.Charset.UTF_8);
  return digest.slice(0, 10).map(function(b) {
    const v = (b < 0 ? b + 256 : b).toString(16);
    return v.length === 1 ? ("0" + v) : v;
  }).join("");
}

function buildPrivateDocumentUrl(fileId) {
  const fid = String(fileId || "").trim();
  if (!fid) return "";
  return WEBHOOK_URL + "?page=tai-lieu&f=" + encodeURIComponent(fid) + "&t=" + computeDocumentViewToken(fid);
}

function buildShortPrivateDocUrl(fileId) {
  const u = buildPrivateDocumentUrl(fileId);
  return u ? shortenUrlWithIsGd(u) : "";
}

function getPublicDocumentMeta(fileId, token) {
  const fid = String(fileId || "").trim();
  const tok = String(token || "").trim();
  if (!fid || tok !== computeDocumentViewToken(fid)) {
    return { ok: false, error: "Liên kết xem tài liệu không hợp lệ hoặc mã xác thực không khớp." };
  }
  try {
    const file = DriveApp.getFileById(fid);
    if (file.isTrashed()) {
      return { ok: false, error: "Tài liệu này đã bị xóa hoặc thu hồi." };
    }
    const name = String(file.getName() || "tai_lieu");
    const mime = String(file.getMimeType() || "application/octet-stream");
    const sizeBytes = Number(file.getSize() || 0);
    return {
      ok: true,
      fileId: fid,
      token: tok,
      name: name,
      mimeType: mime,
      sizeBytes: sizeBytes,
      isImage: mime.indexOf("image/") === 0 || /\.(jpg|jpeg|png|gif|webp|bmp)$/i.test(name),
      isPdf: mime === "application/pdf" || /\.pdf$/i.test(name),
      isVideo: mime.indexOf("video/") === 0 || /\.(mp4|mov|avi|mkv|webm)$/i.test(name),
      isText: mime.indexOf("text/") === 0 || /\.(txt|csv|json|log)$/i.test(name)
    };
  } catch (e) {
    return { ok: false, error: "Không tìm thấy tài liệu hoặc bạn không có quyền truy cập." };
  }
}

function getPublicDocumentChunk(fileId, token, offsetBytes, maxLenBytes) {
  const fid = String(fileId || "").trim();
  const tok = String(token || "").trim();
  if (!fid || tok !== computeDocumentViewToken(fid)) {
    return { ok: false, error: "Phiên truy cập tài liệu không hợp lệ." };
  }
  try {
    const file = DriveApp.getFileById(fid);
    const bytes = file.getBlob().getBytes();
    const total = bytes.length;
    if (total > 35 * 1024 * 1024) {
      return { ok: false, error: "Tệp vượt quá giới hạn xem trực tuyến (35 MB)." };
    }
    const off = Math.max(0, Number(offsetBytes) || 0);
    const len = Math.min(8 * 1024 * 1024, Math.max(1024 * 1024, Number(maxLenBytes) || (6 * 1024 * 1024)));
    const end = Math.min(total, off + len);
    const slice = bytes.slice(off, end);
    return {
      ok: true,
      base64: Utilities.base64Encode(slice),
      totalBytes: total,
      offset: off,
      nextOffset: end
    };
  } catch (e) {
    return { ok: false, error: "Không đọc được nội dung tài liệu: " + e.message };
  }
}

function _getOrCreateAccountsSheet() {
  const ss = getOrCreateSpreadsheet();
  let sheet = ss.getSheetByName(SHEET_TAIKHOAN);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_TAIKHOAN);
  }
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(["Tài khoản", "Mật khẩu (Hash)", "Họ và tên", "Vai trò", "Trạng thái", "Ngày tạo", "Đăng nhập cuối", "Ghi chú"]);
    sheet.getRange(1, 1, 1, 8).setFontWeight("bold").setBackground("#f0f0f0");
  }
  if (sheet.getLastRow() <= 1) {
    const defUser = _getRuntimeSecret("DEFAULT_ADMIN_USER").toLowerCase();
    const defPass = _getRuntimeSecret("DEFAULT_ADMIN_PASS");
    if (defUser && defPass) {
      const now = Utilities.formatDate(new Date(), "GMT+7", "dd/MM/yyyy HH:mm:ss");
      sheet.appendRow([defUser, _hashPassword(defPass), "Quản trị viên Hệ thống", "ADMIN", "Hoạt động", now, "", "Tài khoản Admin mặc định"]);
    } else {
      logDebug("ADMIN_SEED_SKIP", "Thiếu DEFAULT_ADMIN_USER / DEFAULT_ADMIN_PASS trong Script Properties hoặc secrets.gs");
    }
  }
  return sheet;
}

function loginWithAccount(username, password) {
  const u = String(username || "").trim().toLowerCase();
  const p = String(password || "");
  if (!u || !p) return { ok: false, error: "Vui lòng nhập đầy đủ tài khoản và mật khẩu." };

  const sheet = _getOrCreateAccountsSheet();
  const lastRow = sheet.getLastRow();
  const data = sheet.getRange(1, 1, lastRow, 8).getValues();
  const passHash = _hashPassword(p);

  for (let i = 1; i < data.length; i++) {
    const rowUser = String(data[i][0] || "").trim().toLowerCase();
    if (rowUser !== u) continue;
    const rowHash = String(data[i][1] || "");
    if (rowHash !== passHash) {
      return { ok: false, error: "Tài khoản hoặc mật khẩu không chính xác." };
    }
    const status = String(data[i][4] || "Hoạt động").trim();
    if (status === "Chờ duyệt") {
      return { ok: false, error: "Tài khoản đang chờ Admin phê duyệt. Vui lòng liên hệ Quản trị viên." };
    }
    if (status === "Bị khóa") {
      return { ok: false, error: "Tài khoản đã bị khóa. Vui lòng liên hệ Quản trị viên." };
    }

    const now = Utilities.formatDate(new Date(), "GMT+7", "dd/MM/yyyy HH:mm:ss");
    try { sheet.getRange(i + 1, 7).setNumberFormat("@").setValue(now); } catch (e) {}

    const userObj = {
      username: rowUser,
      fullName: String(data[i][2] || rowUser),
      role: String(data[i][3] || "CAN_BO").toUpperCase()
    };
    const token = Utilities.getUuid();
    try {
      CacheService.getScriptCache().put("ADMIN_SESS_" + token, JSON.stringify(userObj), 21600);
    } catch (ce) {}
    return { ok: true, token: token, user: userObj };
  }
  return { ok: false, error: "Tài khoản hoặc mật khẩu không chính xác." };
}

function verifyLogin(username, password) {
  const res = loginWithAccount(username, password);
  return Boolean(res && res.ok);
}

function verifyAdminSessionToken(token) {
  const tok = String(token || "").trim();
  if (!tok) return { ok: false };
  try {
    const raw = CacheService.getScriptCache().get("ADMIN_SESS_" + tok);
    if (!raw) return { ok: false };
    const user = JSON.parse(raw);
    if (user && user.username) {
      return { ok: true, token: tok, user: user };
    }
  } catch (e) {}
  return { ok: false };
}

function logoutAdminSession(token) {
  const tok = String(token || "").trim();
  if (!tok) return { ok: true };
  try { CacheService.getScriptCache().remove("ADMIN_SESS_" + tok); } catch (e) {}
  return { ok: true };
}

function registerAccount(payload) {
  const u = String((payload && payload.username) || "").trim().toLowerCase();
  const p = String((payload && payload.password) || "");
  const fullName = String((payload && payload.fullName) || "").trim();
  const note = String((payload && payload.note) || "").trim();

  if (!/^[a-z0-9_.]{3,30}$/.test(u)) {
    return { ok: false, error: "Tên đăng nhập phải từ 3–30 ký tự, chỉ gồm chữ thường, số, dấu chấm (.) hoặc gạch dưới (_)." };
  }
  if (fullName.length < 2) {
    return { ok: false, error: "Vui lòng nhập đầy đủ Họ và tên." };
  }
  if (p.length < 6) {
    return { ok: false, error: "Mật khẩu phải có ít nhất 6 ký tự." };
  }

  return withScriptLock(function() {
    const sheet = _getOrCreateAccountsSheet();
    const lastRow = sheet.getLastRow();
    const data = sheet.getRange(1, 1, lastRow, 1).getValues();
    for (let i = 1; i < data.length; i++) {
      if (String(data[i][0] || "").trim().toLowerCase() === u) {
        return { ok: false, error: "Tên đăng nhập [" + u + "] đã tồn tại. Vui lòng chọn tên khác." };
      }
    }

    const now = Utilities.formatDate(new Date(), "GMT+7", "dd/MM/yyyy HH:mm:ss");
    sheet.appendRow([u, _hashPassword(p), fullName, "CAN_BO", "Chờ duyệt", now, "", note]);
    return {
      ok: true,
      status: "Chờ duyệt",
      message: "Đăng ký thành công! Tài khoản [" + u + "] đang ở trạng thái Chờ duyệt. Vui lòng liên hệ Admin để kích hoạt."
    };
  });
}

function getAccountsList(sessionToken) {
  const auth = verifyAdminSessionToken(sessionToken);
  if (!auth.ok || auth.user.role !== "ADMIN") {
    throw new Error("Chỉ Quản trị viên (ADMIN) mới có quyền xem danh sách tài khoản.");
  }
  const sheet = _getOrCreateAccountsSheet();
  const lastRow = sheet.getLastRow();
  if (lastRow <= 1) return [];
  const data = sheet.getRange(2, 1, lastRow - 1, 8).getValues();
  return data.map(function(r) {
    return {
      username: String(r[0] || ""),
      fullName: String(r[2] || ""),
      role: String(r[3] || "CAN_BO"),
      status: String(r[4] || "Hoạt động"),
      createdAt: formatDateTimeDisplay(r[5]),
      lastLogin: formatDateTimeDisplay(r[6]),
      note: String(r[7] || "")
    };
  });
}

function manageAccountAction(sessionToken, targetUsername, action, newValue) {
  const auth = verifyAdminSessionToken(sessionToken);
  if (!auth.ok || auth.user.role !== "ADMIN") {
    throw new Error("Chỉ Quản trị viên (ADMIN) mới có quyền thao tác tài khoản.");
  }
  const target = String(targetUsername || "").trim().toLowerCase();
  if (!target) throw new Error("Thiếu tên tài khoản.");
  if (target === auth.user.username && (action === "DELETE" || action === "LOCK" || (action === "SET_ROLE" && newValue !== "ADMIN"))) {
    throw new Error("Không thể tự khóa, xóa hoặc hạ quyền tài khoản đang đăng nhập.");
  }

  return withScriptLock(function() {
    const sheet = _getOrCreateAccountsSheet();
    const lastRow = sheet.getLastRow();
    const data = sheet.getRange(1, 1, lastRow, 8).getValues();
    for (let i = 1; i < data.length; i++) {
      if (String(data[i][0] || "").trim().toLowerCase() !== target) continue;
      const rowNum = i + 1;
      if (action === "APPROVE" || action === "UNLOCK") {
        sheet.getRange(rowNum, 5).setValue("Hoạt động");
      } else if (action === "LOCK") {
        sheet.getRange(rowNum, 5).setValue("Bị khóa");
      } else if (action === "SET_ROLE") {
        const r = (String(newValue || "").toUpperCase() === "ADMIN") ? "ADMIN" : "CAN_BO";
        sheet.getRange(rowNum, 4).setValue(r);
      } else if (action === "RESET_PASS") {
        const np = String(newValue || "");
        if (np.length < 6) throw new Error("Mật khẩu mới phải có ít nhất 6 ký tự.");
        sheet.getRange(rowNum, 2).setValue(_hashPassword(np));
      } else if (action === "DELETE") {
        sheet.deleteRow(rowNum);
      }
      return { ok: true };
    }
    throw new Error("Không tìm thấy tài khoản [" + target + "].");
  });
}

function getPublicUploadPageInfo(maHoSo, eventId, includeFiles) {
  const ma = String(maHoSo || "").trim();
  if (!ma) {
    return { ok: false, error: "Thiếu mã hồ sơ trên đường dẫn." };
  }

  const reqEv = String(eventId || "DEFAULT").trim() || "DEFAULT";
  const contextsToTry = [];
  if (reqEv !== "DEFAULT") {
    const ev = findEventById(reqEv);
    if (ev) contextsToTry.push({ id: ev.id, name: ev.name });
  }
  contextsToTry.push({ id: "DEFAULT", name: "Kênh chung Chi Đoàn 04" });
  const allEvs = getEvents();
  for (let i = 0; i < allEvs.length; i++) {
    if (allEvs[i].id !== reqEv) {
      contextsToTry.push({ id: allEvs[i].id, name: allEvs[i].name });
    }
  }

  for (let c = 0; c < contextsToTry.length; c++) {
    try {
      const ctx = resolveContext(contextsToTry[c].id, true);
      const sheetHS = ctx.ss.getSheetByName(SHEET_HOSO);
      const lastRow = sheetHS.getLastRow();
      if (lastRow <= 1) continue;
      const rows = sheetHS.getRange(2, 1, lastRow - 1, 5).getValues();
      for (let r = rows.length - 1; r >= 0; r--) {
        if (String(rows[r][0]) === ma) {
          const matchedEvId = contextsToTry[c].id;
          let uploadedFiles = null;
          if (includeFiles) {
            try { uploadedFiles = getPublicUploadedFileList(ma, matchedEvId); } catch (fe) { uploadedFiles = []; }
          }
          return {
            ok: true,
            maHoSo: ma,
            eventId: matchedEvId,
            eventName: contextsToTry[c].name,
            donViChuQuan: (ctx.eventInfo && ctx.eventInfo.donViChuQuan) ? ctx.eventInfo.donViChuQuan : "Đoàn TNCS Hồ Chí Minh Phường Ba Đình",
            donViTiepNhan: (ctx.eventInfo && ctx.eventInfo.donViTiepNhan) ? ctx.eventInfo.donViTiepNhan : "Chi Đoàn ĐBDC Số IV - Phường Ba Đình",
            thoiGian: formatDateTimeDisplay(rows[r][1]),
            trangThai: String(rows[r][4] || "Đang xử lý"),
            uploadedFiles: uploadedFiles
          };
        }
      }
    } catch (err) {}
  }

  return { ok: false, error: "Không tìm thấy hồ sơ mã [" + ma + "] trên hệ thống." };
}

function doGet(e) {
  if (e && e.parameter && e.parameter.page === "nop-file") {
    const tpl = HtmlService.createTemplateFromFile("Upload");
    const ma = String(e.parameter.ma || "").trim();
    const ev = String(e.parameter.event || "DEFAULT").trim() || "DEFAULT";
    tpl.initialConfigJson = JSON.stringify(getPublicUploadPageInfo(ma, ev, true));
    return tpl.evaluate()
      .setTitle("Nộp tài liệu & Video - Chi Đoàn 04 Ba Đình")
      .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
  }
  if (e && e.parameter && e.parameter.page === "ky-ten") {
    const tplSign = HtmlService.createTemplateFromFile("Sign");
    const maSign = String(e.parameter.ma || "").trim();
    const evSign = String(e.parameter.event || "DEFAULT").trim() || "DEFAULT";
    const tokSign = String(e.parameter.t || "").trim();
    tplSign.initialConfigJson = JSON.stringify(getPublicSignPageInfo(maSign, evSign, tokSign));
    return tplSign.evaluate()
      .setTitle("Xác nhận Điều khoản & Ký tên - Chi Đoàn 04 Ba Đình")
      .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
  }
  if (e && e.parameter && e.parameter.page === "tai-lieu") {
    const tplDoc = HtmlService.createTemplateFromFile("Viewer");
    const fIdDoc = String(e.parameter.f || "").trim();
    const tokDoc = String(e.parameter.t || "").trim();
    tplDoc.initialDocJson = JSON.stringify(getPublicDocumentMeta(fIdDoc, tokDoc));
    return tplDoc.evaluate()
      .setTitle("Xem Tài liệu Hồ sơ - Chi Đoàn 04 Ba Đình")
      .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
  }
  if (e && e.parameter && e.parameter.page === "quan-tri") {
    const tplIdx = HtmlService.createTemplateFromFile("Index");
    const tokIdx = String(e.parameter.token || "").trim();
    const authRes = verifyAdminSessionToken(tokIdx);
    tplIdx.initialAuthJson = JSON.stringify(authRes);
    tplIdx.webAppUrl = WEBHOOK_URL;
    // Trả khung HTML ngay lập tức (<0.5s), dữ liệu danh sách tải bất đồng bộ sau để không treo màn hình trắng
    tplIdx.initialBootJson = "null";
    return tplIdx.evaluate()
      .setTitle("Hệ thống Quản lý - Chi Đoàn 04 Ba Đình")
      .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
  }
  const tplLogin = HtmlService.createTemplateFromFile("Login");
  tplLogin.webAppUrl = WEBHOOK_URL;
  return tplLogin.evaluate()
    .setTitle("Đăng nhập Hệ thống - Chi Đoàn 04 Ba Đình")
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

// ================= NHẬN TIN NHẮN TỪ ZALO (doPost) =================
function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return ContentService.createTextOutput("OK");
    }

    const data = JSON.parse(e.postData.contents);
    const message = data.message || {};
    const msgId = (message && message.message_id) ? String(message.message_id) : (data.message_id ? String(data.message_id) : "");
    if (msgId) {
      try {
        const cache = CacheService.getScriptCache();
        if (cache.get("ZMSG_" + msgId)) {
          return ContentService.createTextOutput("OK");
        }
        cache.put("ZMSG_" + msgId, "1", 300);
      } catch (ce) {}
    }

    const chatId = message.chat ? message.chat.id : data.chat_id;
    const displayName = (message.from && message.from.display_name) ? String(message.from.display_name).trim() : "";
    const rawText = (message.text || "").trim();
    const text = rawText.toLowerCase();

    if (!chatId) {
      return ContentService.createTextOutput("OK");
    }

    const botSettings = getBotSettings();
    let activeEventId = getUserEventContext(chatId);

    // Người dân gửi tin nhắn biên lai / xác nhận chuyển khoản -> đánh dấu "chờ cán bộ kiểm tra"
    if (rawText && typeof maybeMarkPaymentReceiptFromText === "function") {
      try {
        if (maybeMarkPaymentReceiptFromText(chatId, rawText, activeEventId, displayName)) {
          touchUserActivity(chatId, true);
          return ContentService.createTextOutput("OK");
        }
      } catch (payRecErr) {
        logDebug("PAY_RECEIPT_TEXT_ERR", String(payRecErr));
      }
    }

    // Cho phép người dân thoát khỏi sự kiện để về kênh chung Chi Đoàn 04
    if (text === "thoat" || text === "thoát" || text === "quay lại" || text === "kênh chung") {
      clearPendingSignatureState(chatId);
      if (activeEventId && activeEventId !== "DEFAULT") {
        setUserEventContext(chatId, "DEFAULT");
        sendMessage(chatId, "Bạn đã quay lại kênh hỗ trợ chung của Chi Đoàn 04 - Phường Ba Đình. Nhắn 'menu' để xem hướng dẫn.");
        return ContentService.createTextOutput("OK");
      }
    }

    // Kiểm tra xem tin nhắn có kích hoạt một Sự kiện đang mở không (nhận diện thông minh có dấu & không dấu)
    if (rawText) {
      const matchedEvent = matchEventTrigger(rawText);
      if (matchedEvent) {
        clearPendingSignatureState(chatId);
        setUserEventContext(chatId, matchedEvent.id);
        touchUserActivity(chatId, true);

        const fields = matchedEvent.fields || [];
        const headerMsg =
          "[SỰ KIỆN: " + matchedEvent.name.toUpperCase() + "]\n" +
          matchedEvent.welcomeMsg;

        let fullWelcome = headerMsg;
        if (fields.length > 0) {
          const senderPrefix = displayName ? (displayName + " - ") : "";
          const maHoSo = saveRecordToSheet(chatId, senderPrefix + "Tham gia sự kiện " + matchedEvent.name, matchedEvent.id);
          let firstAskIdx = -1;
          for (let fi = 0; fi < fields.length; fi++) {
            if (_isCitizenAskedField(matchedEvent, fields[fi])) {
              firstAskIdx = fi;
              break;
            }
          }
          if (firstAskIdx !== -1) {
            setUserFormState(chatId, matchedEvent.id, { maHoSo: maHoSo, step: firstAskIdx });
            fullWelcome +=
              "\n\nMã hồ sơ của bạn: [" + maHoSo + "]" +
              "\n" + buildStepPromptText(firstAskIdx, fields.length, fields[firstAskIdx], matchedEvent.fieldTypes, false);
          } else {
            clearUserFormState(chatId, matchedEvent.id);
            fullWelcome += "\n\nMã hồ sơ của bạn: [" + maHoSo + "]\nĐã tiếp nhận thông tin khởi tạo. Cán bộ sẽ kiểm tra và hướng dẫn thêm cho bạn.";
          }
        } else {
          clearUserFormState(chatId, matchedEvent.id);
          fullWelcome += "\n\n(Bạn đang tham gia mục sự kiện này. Nhắn 'thoat' bất kỳ lúc nào để quay về kênh chung Chi đoàn.)";
        }

        if (matchedEvent.imageUrl) {
          sendPhoto(chatId, matchedEvent.imageUrl, fullWelcome);
        } else {
          sendMessage(chatId, fullWelcome);
        }
        return ContentService.createTextOutput("OK");
      }
    }

    // Xử lý Video gửi trực tiếp không được Zalo Bot hỗ trợ
    if (data.event_name === "message.unsupported.received") {
      const targetRec = resolveTargetRecordForCitizenReply(chatId, activeEventId);
      const uploadEventId = targetRec ? targetRec.eventId : (activeEventId || "DEFAULT");
      const latestMaHS = targetRec ? targetRec.maHoSo : null;
      const uploadLink = latestMaHS ? buildShortUploadUrl(latestMaHS, uploadEventId) : "";
      const uploadHint = latestMaHS
        ? "\n2. Hoặc bấm vào link sau để tải Video trực tiếp lên hồ sơ [" + latestMaHS + "] (không giới hạn dung lượng):\n" + uploadLink
        : "\n2. Hoặc nhắn tin mô tả yêu cầu để hệ thống tạo hồ sơ và gửi link tải Video.";
      sendMessage(
        chatId,
        "Hiện tại Zalo Bot chưa hỗ trợ nhận Video gửi trực tiếp từ thư viện ảnh/video.\n" +
        "Để gửi Video, bạn vui lòng thực hiện theo 1 trong 2 cách:\n" +
        "1. Bấm biểu tượng Kẹp ghim (Gửi Tệp/Tài liệu) trên Zalo và chọn tệp Video cần gửi." +
        uploadHint
      );
      return ContentService.createTextOutput("OK");
    }

    // Kiểm tra nếu người dân gửi Ảnh / Tệp đính kèm qua Zalo -> giao cho QrScanner.gs điều phối
    const media = extractMediaFromMessage(data, message);
    if (media) {
      return handleZaloMediaWithQrPipeline(data, message, media, chatId, activeEventId, displayName, botSettings);
    }

    // Xử lý Sticker / Biểu cảm Zalo (message.sticker.received / CHAT_STICKER)
    if (data.event_name === "message.sticker.received" || message.message_type === "CHAT_STICKER") {
      const stickerUrl = String(message.sticker_url || "").trim();
      const stickerId = String(message.sticker || "").trim();
      const stickerLog = stickerUrl ? ("[Sticker] " + stickerUrl) : ("[Sticker] Mã " + (stickerId || "Zalo"));
      const targetRec = resolveTargetRecordForCitizenReply(chatId, activeEventId);
      if (targetRec && targetRec.maHoSo) {
        appendChatLog(targetRec.maHoSo, "Người dân / Đoàn viên (Zalo)", stickerLog, targetRec.eventId);
        touchUserActivity(chatId, true);
        const curEvForForm = targetRec.eventId || activeEventId;
        const fState = (curEvForForm && curEvForForm !== "DEFAULT") ? getUserFormState(chatId, curEvForForm) : null;
        if (fState && fState.maHoSo === targetRec.maHoSo) {
          const evObj = findEventById(curEvForForm);
          if (evObj && Array.isArray(evObj.fields) && evObj.fields[fState.step]) {
            sendMessage(chatId, "Đã nhận sticker của bạn! Vui lòng cung cấp tiếp:\n" + buildStepPromptText(fState.step, evObj.fields.length, evObj.fields[fState.step], evObj.fieldTypes, false));
          }
        }
      } else {
        const senderPrefix = displayName ? (displayName + " - ") : "";
        saveRecordToSheet(chatId, senderPrefix + "[Đã gửi Sticker] " + (stickerUrl || stickerId), activeEventId);
        touchUserActivity(chatId, true);
      }
      return ContentService.createTextOutput("OK");
    }

    // Xử lý Liên kết chia sẻ (message.link.received / CHAT_LINK)
    if (data.event_name === "message.link.received" || message.message_type === "CHAT_LINK") {
      const linkUrl = String(message.link_url || "").trim();
      const linkTitle = String(message.title || "").trim();
      const linkCap = String(message.caption || "").trim();
      const linkLog = "[Liên kết] " + (linkTitle ? (linkTitle + " - ") : "") + linkUrl + (linkCap ? (" (" + linkCap + ")") : "");
      if (linkUrl || linkTitle) {
        const targetRec = resolveTargetRecordForCitizenReply(chatId, activeEventId);
        if (targetRec && targetRec.maHoSo) {
          appendChatLog(targetRec.maHoSo, "Người dân / Đoàn viên (Zalo)", linkLog, targetRec.eventId);
          touchUserActivity(chatId, true);
          sendMessage(chatId, "Đã ghi nhận liên kết bạn gửi vào hồ sơ [" + targetRec.maHoSo + "].");
        } else {
          const senderPrefix = displayName ? (displayName + " - ") : "";
          const newMa = saveRecordToSheet(chatId, senderPrefix + linkLog, activeEventId);
          touchUserActivity(chatId, true);
          sendMessage(chatId, "Đã tiếp nhận thông tin liên kết vào hồ sơ mới [" + newMa + "].");
        }
      }
      return ContentService.createTextOutput("OK");
    }

    if (!rawText) {
      logDebug("UNKNOWN_PAYLOAD", e.postData.contents);
      return ContentService.createTextOutput("OK");
    }

    // Nếu người dân đang không nhập dở form sự kiện và nhắn lệnh kênh chung (/start, menu, hoso:) -> tự đưa về Kênh chung
    if (activeEventId !== "DEFAULT" && !getUserFormState(chatId, activeEventId)) {
      if (text === "menu" || text === "/start" || text === "hi" || text === "xin chào" || text === "xin chao" || text.startsWith("hoso:") || text.startsWith("hồ sơ:") || text.startsWith("phanhoi:")) {
        activeEventId = "DEFAULT";
        setUserEventContext(chatId, "DEFAULT");
      }
    }

    let replyText = "";

    if (text.startsWith("hoso:") || text.startsWith("hồ sơ:") || text.startsWith("phanhoi:")) {
      clearPendingSignatureState(chatId);
      const content = rawText.replace(/^(hoso:|hồ sơ:|phanhoi:)/i, "").trim();
      const senderPrefix = displayName ? (displayName + " - ") : "";
      const maHoSo = saveRecordToSheet(chatId, senderPrefix + content, activeEventId);
      const baseReply =
        "ĐÃ TIẾP NHẬN HỒ SƠ [" + maHoSo + "]!\n" +
        "- Nội dung: " + content + "\n" +
        "- Trạng thái: Chờ xử lý";
      touchUserActivity(chatId, true);
      completeFormAndTriggerReceiptOrSignature(chatId, maHoSo, activeEventId, displayName, baseReply);
      return ContentService.createTextOutput("OK");
    } else {
      // 1. Kiểm tra nếu người dân muốn hủy hoặc xóa hồ sơ
      const cancelHandled = handleUserCancelDeleteCommand(chatId, activeEventId, rawText, displayName);
      if (cancelHandled) {
        clearPendingSignatureState(chatId);
        replyText = cancelHandled;
        touchUserActivity(chatId, true);
      } else {
        // 2. Kiểm tra nếu người dân muốn xem lại hồ sơ đã gửi
        const viewHandled = handleUserViewRecords(chatId, rawText);
        if (viewHandled) {
          replyText = viewHandled;
          touchUserActivity(chatId, true);
        } else {
          // 2b. Kiểm tra nếu người dân đang ở bước ký tên xác nhận hồ sơ (chuyển sang chữ ký tay gắn PDF)
          const sigHandled = handlePendingSignatureReply(chatId, rawText, displayName);
          if (sigHandled) {
            replyText = sigHandled;
            touchUserActivity(chatId, true);
          } else {
          // 3. Kiểm tra các câu lệnh riêng của Sự kiện hiện tại (hoặc kênh chung)
          const matchedReply = matchBotCommand(text, activeEventId);
          if (matchedReply) {
            replyText = matchedReply;
            touchUserActivity(chatId, false);
          } else {
            // 3b. Kiểm tra nếu người dân đang phản hồi chọn giữ cũ / cập nhật mới do dữ liệu QR khác trước đó
            let qrConflictHandled = handlePendingQrConflictReply(chatId, activeEventId, rawText, displayName);
            if (!qrConflictHandled && activeEventId === "DEFAULT") {
              const lastAdmForQr = getLastAdminContactRecord(chatId);
              if (lastAdmForQr && lastAdmForQr.eventId && lastAdmForQr.eventId !== "DEFAULT") {
                qrConflictHandled = handlePendingQrConflictReply(chatId, lastAdmForQr.eventId, rawText, displayName);
              }
            }
            if (qrConflictHandled) {
              replyText = qrConflictHandled;
              touchUserActivity(chatId, true);
            } else {
              // 4. Kiểm tra nếu người dân nhắn lệnh Sửa thông tin / Quay lại trong Sự kiện
              const editHandled = handleUserEditCommand(chatId, activeEventId, rawText, displayName);
              if (editHandled) {
                replyText = editHandled;
                touchUserActivity(chatId, true);
              } else {
                // 5. Kiểm tra nếu người dân đang trả lời theo từng Trường thu thập của Sự kiện
                const formHandled = handleEventFormStep(chatId, activeEventId, rawText, displayName);
                if (formHandled) {
                  replyText = formHandled;
                  touchUserActivity(chatId, true);
                } else {
                const activity = getUserActivity(chatId);
                const nowMs = Date.now();
                const idleMs = (botSettings.idleTimeoutMin || 120) * 60 * 1000;
                const debounceMs = (botSettings.autoAckDebounceSec || 60) * 1000;

                const openRec = resolveTargetRecordForCitizenReply(chatId, activeEventId);
                if (openRec) {
                  const targetEvt = openRec.eventId || activeEventId;
                  const logSender = displayName ? (displayName + " (Zalo)") : "Người dân / Đoàn viên (Zalo)";
                  appendChatLog(openRec.maHoSo, logSender, rawText, targetEvt);

                  const isIdleReturn = activity.lastMsgAt > 0 && (nowMs - activity.lastMsgAt) >= idleMs;
                  const canSendAck = activity.lastAckAt === 0 || (nowMs - activity.lastAckAt) >= debounceMs;

                  if (isIdleReturn) {
                    replyText = String(botSettings.idleReplyTemplate || "")
                      .replace(/\{maHoSo\}/g, openRec.maHoSo)
                      .replace(/\{trangThai\}/g, openRec.trangThai || "Đang xử lý")
                      .replace(/\{ten\}/g, displayName || "bạn");
                    touchUserActivity(chatId, true);
                  } else if (canSendAck) {
                    replyText = "Đã ghi nhận thông tin bổ sung vào hồ sơ [" + openRec.maHoSo + "]. Bạn có thể tiếp tục nhắn thêm nếu cần, cán bộ sẽ phản hồi sớm nhất.";
                    touchUserActivity(chatId, true);
                  } else {
                    touchUserActivity(chatId, false);
                    return ContentService.createTextOutput("OK");
                  }
                } else if (botSettings.autoCreateOnMessage) {
                  const senderPrefix = displayName ? (displayName + ": ") : "";
                  const maHoSo = saveRecordToSheet(chatId, senderPrefix + rawText, activeEventId);
                  replyText = String(botSettings.welcomeReplyTemplate || "")
                    .replace(/\{maHoSo\}/g, maHoSo)
                    .replace(/\{ten\}/g, displayName || "bạn");
                  touchUserActivity(chatId, true);
                } else {
                  replyText =
                    "Cảm ơn bạn đã nhắn tin cho Chi Đoàn 04 - Phường Ba Đình.\n" +
                    "- Nhắn 'menu' để xem hướng dẫn.\n" +
                    "- Hoặc nhắn 'hoso: [Họ tên] - [SĐT] - [Nội dung]' để gửi hồ sơ/phản ánh.";
                  touchUserActivity(chatId, true);
                }
              }
            }
            }
          }
          }
        }
      }
    }

    if (replyText && replyText !== "__SENT__") {
      sendMessage(chatId, replyText);
    }
    return ContentService.createTextOutput("OK");
  } catch (err) {
    console.error("Lỗi doPost:", err);
    return ContentService.createTextOutput("OK");
  }
}

// ================= QUẢN LÝ DRIVE & GOOGLE SHEETS (HỆ THỐNG CHUNG & SỰ KIỆN) =================
function initSpreadsheetStructure(ss, defaultCmds) {
  let sheetHS = ss.getSheetByName(SHEET_HOSO);
  if (!sheetHS) {
    sheetHS = ss.insertSheet(SHEET_HOSO);
    sheetHS.appendRow(["Mã HS", "Thời gian", "Chat ID", "Nội dung hồ sơ", "Trạng thái", "Phản hồi cuối", "Cập nhật"]);
    sheetHS.getRange(1, 1, 1, 7).setFontWeight("bold").setBackground("#f0f0f0");
  }

  let sheetTD = ss.getSheetByName(SHEET_TRAODOI);
  if (!sheetTD) {
    sheetTD = ss.insertSheet(SHEET_TRAODOI);
    sheetTD.appendRow(["Mã HS", "Thời gian", "Người gửi", "Nội dung"]);
    sheetTD.getRange(1, 1, 1, 4).setFontWeight("bold").setBackground("#f0f0f0");
  }

  let sheetCL = ss.getSheetByName(SHEET_CAULENH);
  if (!sheetCL) {
    sheetCL = ss.insertSheet(SHEET_CAULENH);
    sheetCL.appendRow(["ID", "Từ khóa", "Kiểu khớp", "Câu trả lời", "Trạng thái", "Cập nhật"]);
    sheetCL.getRange(1, 1, 1, 6).setFontWeight("bold").setBackground("#f0f0f0");
    if (defaultCmds && defaultCmds.length > 0) {
      defaultCmds.forEach(function(row) { sheetCL.appendRow(row); });
    }
  }
}

function getOrCreateSpreadsheet() {
  if (_MEM_CACHE.mainSS) return _MEM_CACHE.mainSS;

  const props = PropertiesService.getScriptProperties();
  let folderId = props.getProperty("DRIVE_FOLDER_ID");
  let ssId = props.getProperty("SPREADSHEET_ID");
  let folder, ss;

  if (ssId) {
    try { ss = SpreadsheetApp.openById(ssId); } catch (e) { ss = null; }
  }
  if (!ss || !folderId) {
    if (folderId) {
      try { folder = DriveApp.getFolderById(folderId); } catch (e) { folder = null; }
    }
    if (!folder) {
      folder = DriveApp.createFolder("Hồ sơ Chi Đoàn 04 - Phường Ba Đình");
      folderId = folder.getId();
      props.setProperty("DRIVE_FOLDER_ID", folderId);
    }
    if (!ss) {
      ss = SpreadsheetApp.create("Dữ liệu Hồ sơ Chi Đoàn 04");
      ssId = ss.getId();
      props.setProperty("SPREADSHEET_ID", ssId);
      DriveApp.getFileById(ssId).moveTo(folder);
    }
  }

  let alreadyInited = false;
  try {
    alreadyInited = !!CacheService.getScriptCache().get("SS_INITED_" + ssId);
  } catch (e) {}

  if (!alreadyInited) {
    const now = Utilities.formatDate(new Date(), "GMT+7", "dd/MM/yyyy HH:mm:ss");
    initSpreadsheetStructure(ss, [
      [
        "CMD1", "/start, hi, xin chào, menu", "CHINH_XAC",
        "Xin chào! Tôi là Trợ lý tự động của Chi Đoàn ĐBDC Số IV (Chi Đoàn 04) - Phường Ba Đình.\n\nBạn có thể nhắn:\n1. 'lich' - Xem lịch sinh hoạt & hoạt động\n2. 'bieumau' - Hướng dẫn thủ tục, biểu mẫu Đoàn\n3. 'hoso: [Họ tên] - [SĐT] - [Nội dung]' để gửi hồ sơ/phản ánh.",
        "Hoạt động", now
      ],
      ["CMD2", "lich, lịch", "CHUA_TU_KHOA", "LỊCH HOẠT ĐỘNG CHI ĐOÀN 04:\n- Thông báo mới nhất sẽ được Bot gửi trực tiếp tới bạn khi có kế hoạch từ Ban Chấp hành.", "Hoạt động", now],
      ["CMD3", "bieumau, biểu mẫu", "CHUA_TU_KHOA", "BIỂU MẪU & HƯỚNG DẪN:\n- Để gửi yêu cầu hỗ trợ thủ tục, vui lòng nhắn:\nhoso: [Họ tên] - [SĐT] - [Nội dung cần hỗ trợ]", "Hoạt động", now]
    ]);

    let sheetSK = ss.getSheetByName(SHEET_SUKIEN);
    if (!sheetSK) {
      sheetSK = ss.insertSheet(SHEET_SUKIEN);
      sheetSK.appendRow(["ID", "Tên sự kiện", "Từ khóa kích hoạt", "Câu chào sự kiện", "Spreadsheet ID", "Folder ID", "Trạng thái", "Ngày tạo", "Ảnh chào (URL)", "Trường thu thập (JSON)", "Mẫu Docs (URL)", "Kiểu dữ liệu (JSON)", "Đơn vị chủ quản", "Đơn vị tiếp nhận"]);
      sheetSK.getRange(1, 1, 1, 14).setFontWeight("bold").setBackground("#f0f0f0");
    } else if (sheetSK.getLastColumn() < 14) {
      if (sheetSK.getLastColumn() < 11) {
        sheetSK.getRange(1, 9).setValue("Ảnh chào (URL)").setFontWeight("bold").setBackground("#f0f0f0");
        sheetSK.getRange(1, 10).setValue("Trường thu thập (JSON)").setFontWeight("bold").setBackground("#f0f0f0");
        sheetSK.getRange(1, 11).setValue("Mẫu Docs (URL)").setFontWeight("bold").setBackground("#f0f0f0");
      }
      if (sheetSK.getLastColumn() < 12) {
        sheetSK.getRange(1, 12).setValue("Kiểu dữ liệu (JSON)").setFontWeight("bold").setBackground("#f0f0f0");
      }
      sheetSK.getRange(1, 13).setValue("Đơn vị chủ quản").setFontWeight("bold").setBackground("#f0f0f0");
      sheetSK.getRange(1, 14).setValue("Đơn vị tiếp nhận").setFontWeight("bold").setBackground("#f0f0f0");
    }
    try { CacheService.getScriptCache().put("SS_INITED_" + ssId, "1", 21600); } catch (e) {}
  }

  _MEM_CACHE.mainSS = ss;
  _MEM_CACHE.ssById[ssId] = ss;
  return ss;
}

function resolveContext(eventId, skipDrive) {
  const mainSS = getOrCreateSpreadsheet();
  const rootId = PropertiesService.getScriptProperties().getProperty("DRIVE_FOLDER_ID");
  if (!eventId || eventId === "DEFAULT") {
    return {
      eventId: "DEFAULT",
      ss: mainSS,
      rootFolder: skipDrive ? null : DriveApp.getFolderById(rootId),
      eventInfo: null
    };
  }
  const ev = findEventById(eventId);
  if (!ev) {
    return {
      eventId: "DEFAULT",
      ss: mainSS,
      rootFolder: skipDrive ? null : DriveApp.getFolderById(rootId),
      eventInfo: null
    };
  }
  let evSS = _MEM_CACHE.ssById[ev.sheetId];
  if (!evSS) {
    evSS = SpreadsheetApp.openById(ev.sheetId);
    _MEM_CACHE.ssById[ev.sheetId] = evSS;
  }
  if (!_MEM_CACHE.initedSS[ev.sheetId]) {
    let cachedInit = false;
    try { cachedInit = !!CacheService.getScriptCache().get("SS_INITED_" + ev.sheetId); } catch (e) {}
    if (!cachedInit) {
      initSpreadsheetStructure(evSS, []);
      try { CacheService.getScriptCache().put("SS_INITED_" + ev.sheetId, "1", 21600); } catch (e) {}
    }
    _MEM_CACHE.initedSS[ev.sheetId] = true;
  }
  return {
    eventId: ev.id,
    ss: evSS,
    rootFolder: skipDrive ? null : DriveApp.getFolderById(ev.folderId),
    eventInfo: ev
  };
}

// ================= QUẢN LÝ HỆ THỐNG SỰ KIỆN (SHEET + DRIVE + CÂU LỆNH + TRƯỜNG THU THẬP RIÊNG) =================
function normalizeVi(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/đ/g, "d")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function parseFieldsJson(raw) {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter(Boolean) : [];
  } catch (e) {
    return String(raw).split(",").map(function(s) { return s.trim(); }).filter(Boolean);
  }
}

function parseFieldTypesJson(raw) {
  if (!raw) return {};
  try {
    const obj = JSON.parse(raw);
    return (obj && typeof obj === "object" && !Array.isArray(obj)) ? obj : {};
  } catch (e) {
    return {};
  }
}

function defaultQrConfig() {
  return {
    qrEnabled: false,
    qrDeepScan: true,
    qrDecodeHexUtf8: true,
    qrDelimiter: "AUTO",
    qrFieldRules: [],
    qrAutoFillRecord: true,
    qrLookupRecord: true,
    qrReplyCitizen: true,
    qrCustomApiUrl: "",
    requireSignature: true,
    signatureFont: "Great Vibes",
    signatureTerms: "",
    signatureTermsRef: "",
    signatureAllowSkip: true,
    noSigCompletionMsg: "",
    enablePayment: false,
    paymentAmount: 20000,
    fieldQrMap: {},
    citizenAskMap: {}
  };
}

function _isCitizenAskedField(ev, fieldName) {
  if (!ev || !ev.qrConfig || !ev.qrConfig.citizenAskMap) return true;
  return ev.qrConfig.citizenAskMap[String(fieldName || "").trim()] !== false;
}

function _sanitizeQrRuleList(list) {
  if (!Array.isArray(list)) return [];
  const allowedModes = { AUTO: 1, HEX_UTF8: 1, RAW: 1 };
  return list
    .map(function(r) {
      const dm = String((r && r.decodeMode) || "AUTO").toUpperCase();
      return {
        index: Math.max(1, parseInt(r && r.index, 10) || 0),
        targetField: String((r && r.targetField) || "").trim(),
        decodeMode: allowedModes[dm] ? dm : "AUTO"
      };
    })
    .filter(function(r) { return r.index >= 1 && r.targetField; });
}

function sanitizeQrConfig(rawCfg) {
  const def = defaultQrConfig();
  if (!rawCfg || typeof rawCfg !== "object") return def;

  const cleanFieldMap = {};
  if (rawCfg.fieldQrMap && typeof rawCfg.fieldQrMap === "object" && !Array.isArray(rawCfg.fieldQrMap)) {
    Object.keys(rawCfg.fieldQrMap).forEach(function(fn) {
      const cleanName = String(fn || "").trim();
      const sub = rawCfg.fieldQrMap[fn];
      if (!cleanName || !sub || typeof sub !== "object") return;
      cleanFieldMap[cleanName] = {
        qrDeepScan: sub.qrDeepScan !== false,
        qrDecodeHexUtf8: sub.qrDecodeHexUtf8 !== false,
        qrAutoFillRecord: sub.qrAutoFillRecord !== false,
        qrReplyCitizen: sub.qrReplyCitizen !== false,
        qrDelimiter: String(sub.qrDelimiter || "AUTO").trim() || "AUTO",
        qrCustomApiUrl: String(sub.qrCustomApiUrl || "").trim(),
        qrFieldRules: _sanitizeQrRuleList(sub.qrFieldRules)
      };
    });
  }

  const cleanAskMap = {};
  if (rawCfg.citizenAskMap && typeof rawCfg.citizenAskMap === "object" && !Array.isArray(rawCfg.citizenAskMap)) {
    Object.keys(rawCfg.citizenAskMap).forEach(function(fn) {
      const k = String(fn || "").trim();
      if (k && rawCfg.citizenAskMap[fn] === false) {
        cleanAskMap[k] = false;
      }
    });
  }

  return {
    qrEnabled: !!rawCfg.qrEnabled,
    qrDeepScan: rawCfg.qrDeepScan !== false,
    qrDecodeHexUtf8: rawCfg.qrDecodeHexUtf8 !== false,
    qrDelimiter: String(rawCfg.qrDelimiter || "AUTO").trim() || "AUTO",
    qrFieldRules: _sanitizeQrRuleList(rawCfg.qrFieldRules),
    qrAutoFillRecord: rawCfg.qrAutoFillRecord !== false,
    qrLookupRecord: rawCfg.qrLookupRecord !== false,
    qrReplyCitizen: rawCfg.qrReplyCitizen !== false,
    qrCustomApiUrl: String(rawCfg.qrCustomApiUrl || "").trim(),
    requireSignature: rawCfg.requireSignature !== false,
    signatureFont: String(rawCfg.signatureFont || "Great Vibes").trim() || "Great Vibes",
    signatureTerms: String(rawCfg.signatureTerms || "").trim(),
    signatureTermsRef: String(rawCfg.signatureTermsRef || "").trim(),
    signatureAllowSkip: rawCfg.signatureAllowSkip !== false,
    noSigCompletionMsg: String(rawCfg.noSigCompletionMsg || "").trim(),
    enablePayment: !!rawCfg.enablePayment,
    paymentAmount: Math.max(1000, Number(rawCfg.paymentAmount || 20000)),
    fieldQrMap: cleanFieldMap,
    citizenAskMap: cleanAskMap
  };
}

function parseQrConfigJson(raw) {
  if (!raw) return defaultQrConfig();
  try {
    return sanitizeQrConfig(JSON.parse(raw));
  } catch (e) {
    return defaultQrConfig();
  }
}

function _resolveEventSignatureTerms(qrCfg) {
  if (!qrCfg || typeof qrCfg !== "object") return qrCfg;
  if (!qrCfg.signatureTerms && qrCfg.signatureTermsRef) {
    try {
      const cacheKey = "TERMS_REF_" + qrCfg.signatureTermsRef;
      let txt = "";
      try { txt = CacheService.getScriptCache().get(cacheKey) || ""; } catch (ce) {}
      if (!txt) {
        txt = DriveApp.getFileById(qrCfg.signatureTermsRef).getBlob().getDataAsString("UTF-8");
        try {
          if (txt && txt.length < 90000) CacheService.getScriptCache().put(cacheKey, txt, 1800);
        } catch (ce2) {}
      }
      qrCfg.signatureTerms = txt || "";
    } catch (e) {}
  }
  return qrCfg;
}

function getEventSignatureTermsById(eventId) {
  const ev = findEventById(eventId);
  if (!ev || !ev.qrConfig) return { ok: true, signatureTerms: "" };
  const resolved = _resolveEventSignatureTerms(Object.assign({}, ev.qrConfig));
  return { ok: true, signatureTerms: String(resolved.signatureTerms || "") };
}

function _putLargeCache(key, str, ttlSec) {
  try {
    const cache = CacheService.getScriptCache();
    const s = String(str || "");
    const chunkSize = 80000;
    if (s.length <= chunkSize) {
      cache.put(key, s, ttlSec || 300);
      return;
    }
    const count = Math.ceil(s.length / chunkSize);
    if (count > 8) return;
    const obj = {};
    obj[key + "__CHUNKS"] = String(count);
    for (let i = 0; i < count; i++) {
      obj[key + "__" + i] = s.substring(i * chunkSize, (i + 1) * chunkSize);
    }
    cache.putAll(obj, ttlSec || 300);
  } catch (e) {}
}

function _getLargeCache(key) {
  try {
    const cache = CacheService.getScriptCache();
    const single = cache.get(key);
    if (single !== null && single !== undefined) return single;
    const cntStr = cache.get(key + "__CHUNKS");
    const cnt = Number(cntStr || 0);
    if (!cnt || cnt < 2 || cnt > 8) return null;
    const keys = [];
    for (let i = 0; i < cnt; i++) keys.push(key + "__" + i);
    const map = cache.getAll(keys);
    let out = "";
    for (let i = 0; i < cnt; i++) {
      const part = map[key + "__" + i];
      if (part === undefined || part === null) return null;
      out += part;
    }
    return out;
  } catch (e) {
    return null;
  }
}

function _removeLargeCache(key) {
  try {
    const cache = CacheService.getScriptCache();
    const keys = [key, key + "__CHUNKS"];
    for (let i = 0; i < 8; i++) keys.push(key + "__" + i);
    cache.removeAll(keys);
  } catch (e) {}
}

function _prepareQrConfigForSheetCell(qrCfg, folderId) {
  const copy = Object.assign({}, qrCfg || {});
  const rawJson = JSON.stringify(copy);
  if (rawJson.length <= 45000 || !folderId) {
    copy.signatureTermsRef = "";
    return copy;
  }
  const termsTxt = String(copy.signatureTerms || "");
  if (!termsTxt) {
    copy.signatureTermsRef = "";
    return copy;
  }
  try {
    const folder = DriveApp.getFolderById(folderId);
    const fileName = "_event_signature_terms.txt";
    const existing = folder.getFilesByName(fileName);
    let fileId = "";
    if (existing.hasNext()) {
      const f = existing.next();
      f.setContent(termsTxt);
      fileId = f.getId();
    } else {
      const f = folder.createFile(fileName, termsTxt, MimeType.PLAIN_TEXT);
      fileId = f.getId();
    }
    copy.signatureTerms = "";
    copy.signatureTermsRef = fileId;
    try { CacheService.getScriptCache().remove("TERMS_REF_" + fileId); } catch (ce) {}
  } catch (e) {}
  return copy;
}

function syncEventSheetColumns(evSS, fields, forceSync) {
  const ssId = evSS ? evSS.getId() : "";
  const activeList = Array.isArray(fields) ? fields.map(function(f) { return String(f || "").trim(); }).filter(Boolean) : [];
  const fieldsSig = activeList.join("|");
  if (!forceSync && ssId) {
    try {
      const memSig = _MEM_CACHE["COLS_" + ssId];
      if (memSig === fieldsSig) return;
      const cSig = CacheService.getScriptCache().get("COLS_SYNCED_" + ssId);
      if (cSig === fieldsSig) {
        _MEM_CACHE["COLS_" + ssId] = fieldsSig;
        return;
      }
    } catch (ce) {}
  }

  initSpreadsheetStructure(evSS, []);
  const sheetHS = evSS.getSheetByName(SHEET_HOSO);
  const lastCol = Math.max(7, sheetHS.getLastColumn());
  const existingHeaders = sheetHS.getRange(1, 1, 1, lastCol).getValues()[0].map(function(h) { return String(h).trim(); });
  const activeSet = {};
  activeList.forEach(function(fn) { activeSet[fn] = true; });

  // Dọn các cột cũ không còn nằm trong danh sách trường sự kiện nếu toàn bộ ô dữ liệu trong cột đó đang trống
  const lastRow = sheetHS.getLastRow();
  if (lastCol > 7) {
    // Đọc gộp tất cả các cột từ cột 8 trở đi trong 1 lần gọi Sheets API duy nhất (thay vì loop từng cột)
    const allExtraVals = lastRow > 1 ? sheetHS.getRange(2, 8, lastRow - 1, lastCol - 7).getValues() : [];
    for (let c = existingHeaders.length - 1; c >= 7; c--) {
      const hName = existingHeaders[c];
      if (hName && activeSet[hName]) continue;
      let hasAnyValue = false;
      const relCol = c - 7;
      for (let r = 0; r < allExtraVals.length; r++) {
        const v = allExtraVals[r][relCol];
        if (v !== null && v !== undefined && String(v).trim() !== "") {
          hasAnyValue = true;
          break;
        }
      }
      if (!hasAnyValue) {
        sheetHS.deleteColumn(c + 1);
        existingHeaders.splice(c, 1);
      }
    }
  }

  activeList.forEach(function(clean) {
    if (existingHeaders.indexOf(clean) === -1) {
      const nextCol = sheetHS.getLastColumn() + 1;
      sheetHS.getRange(1, nextCol).setValue(clean).setFontWeight("bold").setBackground("#f0f0f0");
      existingHeaders.push(clean);
    }
  });

  if (ssId) {
    _MEM_CACHE["COLS_" + ssId] = fieldsSig;
    try { CacheService.getScriptCache().put("COLS_SYNCED_" + ssId, fieldsSig, 1800); } catch (ce2) {}
  }
}

function getEvents(forceRefresh) {
  if (!forceRefresh && _MEM_CACHE.events) return _MEM_CACHE.events;
  if (!forceRefresh) {
    try {
      const cached = _getLargeCache("EVENTS_JSON_V2");
      if (cached) {
        const parsed = JSON.parse(cached);
        if (Array.isArray(parsed)) {
          _MEM_CACHE.events = parsed;
          return parsed;
        }
      }
    } catch (e) {}
  }

  const ss = getOrCreateSpreadsheet();
  const sheetSK = ss.getSheetByName(SHEET_SUKIEN);
  if (!sheetSK || sheetSK.getLastRow() <= 1) return [];
  const data = sheetSK.getDataRange().getValues();
  const list = [];
  for (let i = 1; i < data.length; i++) {
    const qCfg = parseQrConfigJson(data[i][14]);
    if (!qCfg.signatureTerms && qCfg.signatureTermsRef) {
      qCfg.termsDeferred = true;
    }
    list.push({
      id: String(data[i][0]),
      name: String(data[i][1]),
      triggers: String(data[i][2]),
      welcomeMsg: String(data[i][3]),
      sheetId: String(data[i][4]),
      folderId: String(data[i][5]),
      status: String(data[i][6]),
      createdAt: String(data[i][7]),
      imageUrl: data[i][8] ? String(data[i][8]) : "",
      fields: parseFieldsJson(data[i][9]),
      docTemplateUrl: data[i][10] ? String(data[i][10]) : "",
      fieldTypes: parseFieldTypesJson(data[i][11]),
      donViChuQuan: data[i][12] ? String(data[i][12]) : "",
      donViTiepNhan: data[i][13] ? String(data[i][13]) : "",
      qrConfig: qCfg
    });
  }
  const reversed = list.reverse();
  _MEM_CACHE.events = reversed;
  try { _putLargeCache("EVENTS_JSON_V2", JSON.stringify(reversed), 1800); } catch (e) {}
  return reversed;
}

function findEventById(eventId) {
  const list = getEvents();
  for (let i = 0; i < list.length; i++) {
    if (list[i].id === String(eventId)) return list[i];
  }
  return null;
}

// Nhận diện thông minh nhiều từ khóa (hỗ trợ từ khóa nằm trong câu chat dài & không dấu)
function matchEventTrigger(rawText) {
  const list = getEvents();
  const lowerText = String(rawText || "").toLowerCase().trim();
  const normText = normalizeVi(rawText);
  if (!normText) return null;

  let bestEvent = null;
  let bestScore = 0;

  for (let i = 0; i < list.length; i++) {
    const ev = list[i];
    if (ev.status !== "Đang mở") continue;
    if (lowerText === ("#" + ev.id.toLowerCase())) return ev;

    const keys = ev.triggers.split(",").map(function(k) { return k.trim(); }).filter(Boolean);
    for (let j = 0; j < keys.length; j++) {
      const kLower = keys[j].toLowerCase();
      const kNorm = normalizeVi(keys[j]);
      if (kNorm.length < 2) continue;

      if (lowerText.indexOf(kLower) !== -1 || normText.indexOf(kNorm) !== -1) {
        const score = kNorm.length + (lowerText === kLower ? 100 : 0);
        if (score > bestScore) {
          bestScore = score;
          bestEvent = ev;
        }
      }
    }
  }
  return bestEvent;
}

function saveEventSystem(payload) {
  const id = String(payload.id || "").trim();
  const name = String(payload.name || "").trim();
  const triggers = String(payload.triggers || "").trim();
  const welcomeMsg = String(payload.welcomeMsg || "").trim();
  const imageUrl = String(payload.imageUrl || "").trim();
  const docTemplateUrl = String(payload.docTemplateUrl || "").trim();
  const donViChuQuan = String(payload.donViChuQuan || "").trim() || "Đoàn TNCS Hồ Chí Minh Phường Ba Đình";
  const donViTiepNhan = String(payload.donViTiepNhan || "").trim() || "Chi Đoàn ĐBDC Số IV - Phường Ba Đình";
  const fields = Array.isArray(payload.fields)
    ? payload.fields.map(function(f) { return String(f || "").trim(); }).filter(Boolean)
    : [];
  const allowedTypes = { AUTO: 1, TEXT: 1, NAME: 1, PHONE: 1, DATE: 1, CCCD: 1, EMAIL: 1, GENDER: 1, NUMBER: 1, QR_IMAGE: 1, MEDIA: 1 };
  const fieldTypes = {};
  if (payload.fieldTypes && typeof payload.fieldTypes === "object") {
    fields.forEach(function(fn) {
      const t = String(payload.fieldTypes[fn] || "AUTO").toUpperCase();
      if (allowedTypes[t] && t !== "AUTO") fieldTypes[fn] = t;
    });
  }

  if (!name || !triggers || !welcomeMsg) {
    throw new Error("Vui lòng nhập đầy đủ Tên sự kiện, Từ khóa kích hoạt và Câu chào sự kiện.");
  }

  const mainSS = getOrCreateSpreadsheet();
  const sheetSK = mainSS.getSheetByName(SHEET_SUKIEN);
  if (sheetSK.getLastColumn() < 12 || !sheetSK.getRange(1, 12).getValue()) {
    sheetSK.getRange(1, 12).setValue("Kiểu dữ liệu (JSON)").setFontWeight("bold").setBackground("#f0f0f0");
  }
  if (sheetSK.getLastColumn() < 14 || !sheetSK.getRange(1, 13).getValue()) {
    sheetSK.getRange(1, 13).setValue("Đơn vị chủ quản").setFontWeight("bold").setBackground("#f0f0f0");
    sheetSK.getRange(1, 14).setValue("Đơn vị tiếp nhận").setFontWeight("bold").setBackground("#f0f0f0");
  }
  if (sheetSK.getLastColumn() < 15 || !sheetSK.getRange(1, 15).getValue()) {
    sheetSK.getRange(1, 15).setValue("Cấu hình QR (JSON)").setFontWeight("bold").setBackground("#f0f0f0");
  }
  const qrConfig = sanitizeQrConfig(payload.qrConfig);

  // Trường hợp CHỈNH SỬA sự kiện đã có -> cập nhật & tự động đồng bộ cột mới vào Sheet HoSo của sự kiện
  if (id) {
    const data = sheetSK.getDataRange().getValues();
    for (let i = 1; i < data.length; i++) {
      if (String(data[i][0]) === id) {
        const row = i + 1;
        sheetSK.getRange(row, 2).setValue(name);
        sheetSK.getRange(row, 3).setValue(triggers);
        sheetSK.getRange(row, 4).setValue(welcomeMsg);
        sheetSK.getRange(row, 9).setValue(imageUrl);
        sheetSK.getRange(row, 10).setValue(JSON.stringify(fields));
        sheetSK.getRange(row, 11).setValue(docTemplateUrl);
        sheetSK.getRange(row, 12).setValue(JSON.stringify(fieldTypes));
        sheetSK.getRange(row, 13).setValue(donViChuQuan);
        sheetSK.getRange(row, 14).setValue(donViTiepNhan);
        const storedQr = _prepareQrConfigForSheetCell(qrConfig, String(data[i][5] || ""));
        sheetSK.getRange(row, 15).setValue(JSON.stringify(storedQr));

        const evSS = SpreadsheetApp.openById(String(data[i][4]));
        syncEventSheetColumns(evSS, fields, true);
        invalidateEventsCache();
        return { ok: true, id: id, updated: true };
      }
    }
  }

  // Trường hợp TẠO MỚI sự kiện
  const mainRootId = PropertiesService.getScriptProperties().getProperty("DRIVE_FOLDER_ID");
  const mainRootFolder = DriveApp.getFolderById(mainRootId);

  const eventId = "SK" + Utilities.formatDate(new Date(), "GMT+7", "yyMMddHHmmss");
  const now = Utilities.formatDate(new Date(), "GMT+7", "dd/MM/yyyy HH:mm:ss");

  const evFolder = mainRootFolder.createFolder("Sự kiện - " + name + " (" + eventId + ")");
  const evSS = SpreadsheetApp.create("Dữ liệu Sự kiện - " + name);
  DriveApp.getFileById(evSS.getId()).moveTo(evFolder);
  initSpreadsheetStructure(evSS, [
    ["CMD1", "hướng dẫn sự kiện, huong dan su kien", "CHUA_TU_KHOA", welcomeMsg, "Hoạt động", now]
  ]);
  syncEventSheetColumns(evSS, fields, true);

  const storedQrNew = _prepareQrConfigForSheetCell(qrConfig, evFolder.getId());
  sheetSK.appendRow([
    eventId, name, triggers, welcomeMsg, evSS.getId(), evFolder.getId(), "Đang mở", now, imageUrl, JSON.stringify(fields), docTemplateUrl, JSON.stringify(fieldTypes), donViChuQuan, donViTiepNhan, JSON.stringify(storedQrNew)
  ]);

  invalidateEventsCache();
  return { ok: true, id: eventId, sheetUrl: evSS.getUrl(), folderUrl: evFolder.getUrl() };
}

function getUserFormState(chatId, eventId) {
  if (!eventId || eventId === "DEFAULT") return null;
  const raw = PropertiesService.getScriptProperties().getProperty("USER_FORM_" + chatId + "_" + eventId);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}

function setUserFormState(chatId, eventId, state) {
  const payload = Object.assign({}, state || {}, { updatedAt: Date.now() });
  PropertiesService.getScriptProperties().setProperty("USER_FORM_" + chatId + "_" + eventId, JSON.stringify(payload));
}

function clearUserFormState(chatId, eventId) {
  PropertiesService.getScriptProperties().deleteProperty("USER_FORM_" + chatId + "_" + eventId);
}

// ================= CHUẨN HÓA THÔNG MINH & CHO PHÉP NGƯỜI DÂN SỬA THÔNG TIN =================
function _pad2Fast(n) {
  return n < 10 ? ("0" + n) : String(n);
}

function _fmtDateFastGmt7(d, withTime) {
  const gmt7 = new Date(d.getTime() + 25200000);
  const datePart = _pad2Fast(gmt7.getUTCDate()) + "/" + _pad2Fast(gmt7.getUTCMonth() + 1) + "/" + gmt7.getUTCFullYear();
  if (!withTime) return datePart;
  return datePart + " - " + _pad2Fast(gmt7.getUTCHours()) + ":" + _pad2Fast(gmt7.getUTCMinutes()) + ":" + _pad2Fast(gmt7.getUTCSeconds());
}

function formatCellDisplay(val) {
  if (val === null || val === undefined || val === "") return "";
  if (val instanceof Date) {
    return _fmtDateFastGmt7(val, false);
  }
  const s = String(val);
  // Nếu lỡ bị lưu thành chuỗi Date JS ("Sun Sep 23 1990 00:00:00 ...")
  if (s.length >= 15 && /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{4}/.test(s)) {
    const parsed = new Date(s);
    if (!isNaN(parsed.getTime())) {
      return _fmtDateFastGmt7(parsed, false);
    }
  }
  return s;
}

function formatDateTimeDisplay(val) {
  if (val === null || val === undefined || val === "") return "";
  if (val instanceof Date) {
    return _fmtDateFastGmt7(val, true);
  }
  const s = String(val).trim();
  if (s.length >= 15 && /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{4}/.test(s)) {
    const parsed = new Date(s);
    if (!isNaN(parsed.getTime())) {
      return _fmtDateFastGmt7(parsed, true);
    }
  }
  // Nếu đã là dd/MM/yyyy HH:mm:ss -> chèn dấu ' - ' ở giữa
  if (s.length === 19 && s.charAt(10) === " ") {
    return s.substring(0, 10) + " - " + s.substring(11);
  }
  return s;
}

function formatDateTimeVerbose(val) {
  const std = formatDateTimeDisplay(val);
  const m = std.match(/^(\d{2})\/(\d{2})\/(\d{4})\s*-\s*(\d{2}):(\d{2}):(\d{2})$/);
  if (m) {
    return "ngày " + m[1] + " tháng " + m[2] + " năm " + m[3] + " - " + m[4] + " giờ " + m[5] + " phút " + m[6] + " giây";
  }
  return std;
}

function setTextCellValue(sheet, row, col, val) {
  if (col <= 0) return;
  const cell = sheet.getRange(row, col);
  cell.setNumberFormat("@");
  cell.setValue(String(val));
}

function detectFieldType(fieldName, fieldTypes) {
  if (fieldTypes && fieldTypes[fieldName] && fieldTypes[fieldName] !== "AUTO") {
    return String(fieldTypes[fieldName]).toUpperCase();
  }
  const raw = String(fieldName || "");
  const n = normalizeVi(raw);
  const core = normalizeVi(raw.replace(/\([^)]*\)/g, " ")).trim() || n;

  // 0. Trường nhận ảnh quét mã QR & Trường gửi ảnh/tệp đính kèm
  if (/(^|\b)(anh\s*qr|quet\s*qr|quet\s*ma\s*qr|anh\s*quet\s*ma|ma\s*qr)(\b|$)/.test(core)) {
    return "QR_IMAGE";
  }
  if (/(^|\b)(anh|hinh|tep|file|minh\s*chung|chung\s*tu|ban\s*chup|ban\s*scan|mat\s*truoc|mat\s*sau)(\b|$)/.test(core)) {
    return "MEDIA";
  }

  // 1. Ưu tiên nhận diện NGÀY/THÁNG trước (VD: "Ngày cấp CCCD", "Ngày vào Đoàn", "Ngày sinh")
  const isDateExclude = /(noi sinh|que quan|dia diem|so ngay|ngay cong|bao nhieu ngay|so thang)/.test(core);
  if (!isDateExclude) {
    if (
      /^ngay\b/.test(core) ||
      /(^|\b)(ngay\s+(sinh|cap|het\s*han|nop|vao|ra|bat\s*dau|ket\s*thuc|tham\s*gia|lam|ky|dang\s*ky|sinh\s*hoat|le|hen)|sinh\s*nhat|dob|ngay\s*\/\s*thang\s*\/\s*nam)(\b|$)/.test(core) ||
      /\(vd:?\s*\d{1,2}[\/\-\.]\d{1,2}[\/\-\.]\d{2,4}/i.test(n)
    ) {
      return "DATE";
    }
  }

  // 2. Email
  if (/(^|\b)(email|e-mail|gmail|thu\s*dien\s*tu)(\b|$)/.test(core) && !/(noi\s*dung|tieu\s*de|ghi\s*chu)/.test(core)) {
    return "EMAIL";
  }

  // 3. Số điện thoại
  if (/(^|\b)(sdt|so\s*dt|dien\s*thoai|so\s*dien\s*thoai|phone|hotline|di\s*dong)(\b|$)/.test(core) && !/(ngay|noi|chu\s*so\s*huu|nha\s*mang|ghi\s*chu|ten\s*nguoi)/.test(core)) {
    return "PHONE";
  }

  // 4. Số CCCD / CMND (loại trừ Ngày cấp, Nơi cấp, Cơ quan cấp, Ảnh CCCD...)
  if (/(^|\b)(so\s+)?(cccd|cmnd|can\s*cuoc|chung\s*minh)(\b|$)/.test(core) && !/(ngay|noi|co\s*quan|don\s*vi|dia\s*chi|anh|hinh|tep|file|mat\s*truoc|mat\s*sau|ghi\s*chu)/.test(core)) {
    return "CCCD";
  }

  // 5. Giới tính
  if (/(^|\b)gioi\s*tinh(\b|$)/.test(core)) {
    return "GENDER";
  }

  // 6. Họ và tên người (loại trừ Tên trường, Tên lớp, Tên chi đoàn, Tên đơn vị...)
  if (
    (/(^|\b)(ho\s*(va\s*)?ten|ten\s*day\s*du|nguoi\s*nop|nguoi\s*dang\s*ky|ten\s*(doan\s*vien|hoc\s*sinh|sinh\s*vien|ung\s*vien|cong\s*dan))(\b|$)/.test(core) || core === "ten") &&
    !/(chi\s*doan|don\s*vi|truong|lop|co\s*quan|to\s*chuc|su\s*kien|bai|mon|nhom|doi|duong|phuong|xa|quan|huyen|tinh|cong\s*ty|nghe|san\s*pham)/.test(core)
  ) {
    return "NAME";
  }

  return "TEXT";
}

function buildStepPromptText(stepIdx, totalSteps, fieldName, fieldTypes, isRetryOrBack) {
  const fType = detectFieldType(fieldName, fieldTypes);
  const prefix = "Bước " + (stepIdx + 1) + "/" + totalSteps + ": ";
  if (fType === "MEDIA") {
    return prefix + "Vui lòng gửi ẢNH hoặc TỆP cho mục [" + fieldName + "] (bấm biểu tượng ảnh/kẹp ghim trên Zalo, hoặc nhắn 'bỏ qua' nếu chưa có):";
  }
  if (fType === "QR_IMAGE") {
    return prefix + "Vui lòng chụp gửi ảnh có MÃ QR rõ nét cho mục [" + fieldName + "] (hoặc nhắn 'bỏ qua' nếu không có):";
  }
  return prefix + "Vui lòng nhập " + (isRetryOrBack ? "lại " : "") + fieldName + ":";
}

function smartParseField(fieldName, rawText, fieldTypes) {
  const type = detectFieldType(fieldName, fieldTypes);
  let val = String(rawText || "").trim();

  if (type === "MEDIA" || type === "QR_IMAGE") {
    const nSkip = normalizeVi(val);
    if (/^(bo qua|chua co|khong co|ko co|skip|khong gui|chua chup)$/.test(nSkip)) {
      return { ok: true, value: "(Chưa cung cấp)" };
    }
    if (type === "MEDIA") {
      return {
        ok: false,
        hint: "Mục [" + fieldName + "] yêu cầu gửi Ảnh hoặc Tệp trực tiếp qua Zalo (bấm biểu tượng ảnh/kẹp ghim), không cần soạn chữ.\nVui lòng gửi ảnh/tệp hoặc nhắn 'bỏ qua' nếu chưa có:"
      };
    }
    return {
      ok: false,
      hint: "Mục [" + fieldName + "] yêu cầu chụp gửi ảnh có chứa Mã QR qua Zalo.\nVui lòng chụp rõ mã QR gửi lên hoặc nhắn 'bỏ qua' nếu không có:"
    };
  }

  if (type === "DATE") {
    let s = normalizeVi(val)
      .replace(/ngay\s*/g, "")
      .replace(/\s*(thang|thg|th)\s*/g, "/")
      .replace(/\s*nam\s*/g, "/");
    let m = s.match(/(\d{1,2})[\/\-\.\s]+(\d{1,2})[\/\-\.\s]+(\d{2,4})/);
    if (!m) {
      // Dạng yyyy-mm-dd
      const ymd = s.match(/(\d{4})[\/\-\.]+(\d{1,2})[\/\-\.]+(\d{1,2})/);
      if (ymd) m = [ymd[0], ymd[3], ymd[2], ymd[1]];
    }
    if (!m) {
      // Dạng viết liền 8 số: 15052004
      const compact = s.replace(/\D/g, "");
      if (compact.length === 8) {
        m = [compact, compact.substring(0, 2), compact.substring(2, 4), compact.substring(4, 8)];
      }
    }
    if (!m) {
      return { ok: false, hint: "[" + fieldName + "] chưa đúng định dạng ngày. Vui lòng nhập theo dạng dd/mm/yyyy (VD: 15/05/2004):" };
    }
    const dd = Number(m[1]);
    const mm = Number(m[2]);
    let yyyy = Number(m[3]);
    if (yyyy < 100) yyyy += (yyyy > 30 ? 1900 : 2000);
    if (dd < 1 || dd > 31 || mm < 1 || mm > 12 || yyyy < 1900 || yyyy > 2100) {
      return { ok: false, hint: "[" + fieldName + "] ngày tháng không hợp lệ. Vui lòng nhập lại (VD: 15/05/2004):" };
    }
    const fmt = (dd < 10 ? "0" + dd : String(dd)) + "/" + (mm < 10 ? "0" + mm : String(mm)) + "/" + yyyy;
    return { ok: true, value: fmt };
  }

  if (type === "PHONE") {
    let digits = val.replace(/\+84/g, "0").replace(/[\.\-\s\(\)]/g, "");
    const pm = digits.match(/0\d{8,10}/);
    if (!pm) {
      const onlyDigits = val.replace(/\D/g, "");
      if (onlyDigits.length >= 9 && onlyDigits.length <= 11) {
        return { ok: true, value: onlyDigits.charAt(0) === "0" ? onlyDigits : ("0" + onlyDigits) };
      }
      return { ok: false, hint: "[" + fieldName + "] chưa đúng số điện thoại. Vui lòng nhập lại 10 số (VD: 0912345678):" };
    }
    return { ok: true, value: pm[0] };
  }

  if (type === "CCCD") {
    const cm = val.replace(/\s+/g, "").match(/\d{12}|\d{9}/);
    if (!cm) {
      return { ok: false, hint: "[" + fieldName + "] phải gồm 9 hoặc 12 chữ số. Vui lòng nhập lại:" };
    }
    return { ok: true, value: cm[0] };
  }

  if (type === "EMAIL") {
    const em = val.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
    if (!em) {
      return { ok: false, hint: "[" + fieldName + "] chưa đúng định dạng email (VD: ten@gmail.com). Vui lòng nhập lại:" };
    }
    return { ok: true, value: em[0].toLowerCase() };
  }

  if (type === "GENDER") {
    const g = normalizeVi(val);
    if (/(^|\s)(nam|trai|male|anh|ong)(\s|$)/.test(g)) return { ok: true, value: "Nam" };
    if (/(^|\s)(nu|gai|female|chi|co|ba)(\s|$)/.test(g)) return { ok: true, value: "Nữ" };
    if (/khac/.test(g)) return { ok: true, value: "Khác" };
    return { ok: false, hint: "[" + fieldName + "] vui lòng nhập Nam hoặc Nữ:" };
  }

  if (type === "NUMBER") {
    const numClean = val.replace(/\s+/g, "").replace(/,/g, ".");
    const nm = numClean.match(/-?\d+(?:\.\d+)?/);
    if (!nm || !/^-?\d+(?:\.\d+)?$/.test(numClean)) {
      return { ok: false, hint: "[" + fieldName + "] vui lòng chỉ nhập giá trị bằng số (VD: 2024 hoặc 10):" };
    }
    return { ok: true, value: nm[0] };
  }

  if (type === "NAME") {
    const nVal = normalizeVi(val);
    const nonNameRe = /^(tin gi|gi vay|gi day|la sao|sao the|ai day|o dau|khi nao|bao gio|khong biet|chua biet|cho hoi|hoi chut|alo|hi|hello|xin chao|chao|ok|vang|da|uh|uhm|khong|co|test|thu|sua|quay lai)\b/;
    if (val.indexOf("?") !== -1 || /\d/.test(val) || nonNameRe.test(nVal)) {
      return { ok: false, hint: "Có vẻ đây chưa phải là Họ và tên. Vui lòng nhập đúng Họ và tên của bạn (VD: Nguyễn Văn A), hoặc nhắn 'thoat' nếu muốn hỏi đáp chung:" };
    }
    val = val.replace(/^(em ten la|toi ten la|em la|toi la|ho va ten|ho ten|ten)[:\s]*/i, "").trim();
    val = val.split(/\s+/).map(function(w) {
      return w ? (w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()) : "";
    }).join(" ");
    if (val.length < 2 || val.split(/\s+/).length < 2) {
      return { ok: false, hint: "[" + fieldName + "] vui lòng nhập đầy đủ Họ và tên (ít nhất 2 từ, VD: Nguyễn Văn A):" };
    }
    return { ok: true, value: val };
  }

  return { ok: true, value: val };
}

function tryBulkExtractFields(fields, rawText, startStep, fieldTypes) {
  const hasSeparators = /[\n\|;]|\s-\s/.test(rawText);
  const hasPhone = /(?:\+84|0)\d[\d\.\-\s]{7,11}\d/.test(rawText);
  const hasDate = /\d{1,2}[\/\-\.]\d{1,2}[\/\-\.]\d{2,4}/.test(rawText);
  const hasEmail = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/.test(rawText);

  const signals = (hasSeparators ? 1 : 0) + (hasPhone ? 1 : 0) + (hasDate ? 1 : 0) + (hasEmail ? 1 : 0);
  if (signals < 1 || (signals === 1 && !hasSeparators && rawText.length < 22)) {
    return null; // Tin nhắn đơn bình thường
  }

  const extracted = {};
  let remaining = rawText;

  // Rút trích theo loại trường đặc thù trước
  fields.forEach(function(fn) {
    const t = detectFieldType(fn, fieldTypes);
    if (t === "PHONE" && !extracted[fn]) {
      const res = smartParseField(fn, remaining, fieldTypes);
      if (res.ok) {
        extracted[fn] = res.value;
        remaining = remaining.replace(/(?:\+84|0)[\d\.\-\s]{8,13}/, " ");
      }
    } else if (t === "DATE" && !extracted[fn]) {
      const res = smartParseField(fn, remaining, fieldTypes);
      if (res.ok) {
        extracted[fn] = res.value;
        remaining = remaining.replace(/\d{1,2}[\/\-\.\s]+\d{1,2}[\/\-\.\s]+\d{2,4}/, " ");
      }
    } else if (t === "EMAIL" && !extracted[fn]) {
      const res = smartParseField(fn, remaining, fieldTypes);
      if (res.ok) {
        extracted[fn] = res.value;
        remaining = remaining.replace(res.value, " ");
      }
    } else if (t === "CCCD" && !extracted[fn]) {
      const res = smartParseField(fn, remaining, fieldTypes);
      if (res.ok) {
        extracted[fn] = res.value;
        remaining = remaining.replace(res.value, " ");
      }
    }
  });

  // Nếu có dấu phân tách (-, |, xuống dòng), gán nốt phần chữ vào các trường văn bản còn trống từ startStep
  if (hasSeparators) {
    const parts = rawText.split(/\n|\||;|\s-\s/).map(function(p) { return p.trim(); }).filter(Boolean);
    let pIdx = 0;
    for (let i = startStep; i < fields.length && pIdx < parts.length; i++) {
      const fn = fields[i];
      const fTypeBulk = detectFieldType(fn, fieldTypes);
      if (fTypeBulk === "MEDIA" || fTypeBulk === "QR_IMAGE") continue;
      if (!extracted[fn]) {
        const res = smartParseField(fn, parts[pIdx], fieldTypes);
        if (res.ok) extracted[fn] = res.value;
        pIdx++;
      } else {
        pIdx++;
      }
    }
  } else if (Object.keys(extracted).length > 0) {
    // Tin nhắn liền không dấu phân tách nhưng có chứa SĐT/Ngày sinh + Tên
    const cleanRem = remaining.replace(/^(em ten la|toi ten la|sdt|so dien thoai|ngay sinh|sinh)[:\s]*/gi, "").replace(/\s+/g, " ").trim();
    if (cleanRem.length >= 2) {
      for (let i = startStep; i < fields.length; i++) {
        const fn = fields[i];
        const ft = detectFieldType(fn, fieldTypes);
        if (!extracted[fn] && (ft === "NAME" || ft === "TEXT")) {
          const res = smartParseField(fn, cleanRem, fieldTypes);
          if (res.ok) extracted[fn] = res.value;
          break;
        }
      }
    }
  }

  return Object.keys(extracted).length >= 2 ? extracted : null;
}

function updateHoSoSummary(sheetHS, targetRow, headers, fields, displayName) {
  const rowVals = sheetHS.getRange(targetRow, 1, 1, headers.length).getValues()[0];
  const summaryParts = [];
  fields.forEach(function(fn) {
    const idx = headers.indexOf(fn);
    if (idx !== -1 && rowVals[idx] !== "" && rowVals[idx] !== null && rowVals[idx] !== undefined) {
      summaryParts.push(fn + ": " + formatCellDisplay(rowVals[idx]));
    }
  });
  if (summaryParts.length > 0) {
    const prefix = displayName ? (displayName + " | ") : "";
    sheetHS.getRange(targetRow, 4).setValue(prefix + summaryParts.join(" | "));
  }
}

function findFieldByNaturalHint(fields, hintStr, fieldTypes) {
  const targetKey = normalizeVi(hintStr).replace(/^(lai|cho|cai|muc|phan|thong tin)\s+/g, "").trim();
  if (!targetKey) return null;

  const numIdx = Number(targetKey);
  if (!isNaN(numIdx) && numIdx >= 1 && numIdx <= fields.length) {
    return { name: fields[numIdx - 1], index: numIdx - 1 };
  }

  // Khớp trực tiếp theo tên trường
  for (let i = 0; i < fields.length; i++) {
    const fnNorm = normalizeVi(fields[i]);
    if (fnNorm.indexOf(targetKey) !== -1 || targetKey.indexOf(fnNorm) !== -1) {
      return { name: fields[i], index: i };
    }
  }

  // Khớp theo từ đồng nghĩa tự nhiên (tên, sđt, ngày sinh, email, cccd...)
  let wantType = null;
  if (/(^|\s)(ten|ho ten)(\s|$)/.test(targetKey)) wantType = "NAME";
  else if (/(sdt|dien thoai|phone|so dt|so may)/.test(targetKey)) wantType = "PHONE";
  else if (/(ngay sinh|nam sinh|sinh nhat|sinh)/.test(targetKey)) wantType = "DATE";
  else if (/(cccd|cmnd|can cuoc)/.test(targetKey)) wantType = "CCCD";
  else if (/(email|mail|gmail)/.test(targetKey)) wantType = "EMAIL";

  if (wantType) {
    for (let i = 0; i < fields.length; i++) {
      if (detectFieldType(fields[i], fieldTypes) === wantType) {
        return { name: fields[i], index: i };
      }
    }
  }
  return null;
}

// ================= HỦY & XÓA HỒ SƠ (ZALO + WEB ADMIN + HÀNG LOẠT) =================
function cancelRecordCore(maHoSo, eventId, reason, actorLabel, expectedChatId, notifyZalo) {
  return withScriptLock(function() {
    const ctx = resolveContext(eventId, true);
    const sheetHS = ctx.ss.getSheetByName(SHEET_HOSO);
    const lastRow = sheetHS.getLastRow();
    if (lastRow <= 1) return { ok: false, error: "Không tìm thấy hồ sơ: " + maHoSo };

    const dataHS = sheetHS.getRange(2, 1, lastRow - 1, 7).getValues();
    let targetRow = -1;
    let chatId = "";
    let curStatus = "";
    for (let i = dataHS.length - 1; i >= 0; i--) {
      if (String(dataHS[i][0]) === String(maHoSo)) {
        targetRow = i + 2;
        chatId = String(dataHS[i][2]);
        curStatus = String(dataHS[i][4]);
        break;
      }
    }
    if (targetRow === -1) return { ok: false, error: "Không tìm thấy hồ sơ: " + maHoSo };
    if (expectedChatId && String(chatId) !== String(expectedChatId)) {
      return { ok: false, error: "Bạn không có quyền hủy hồ sơ này." };
    }
    if (expectedChatId && curStatus === "Hoàn thành") {
      return { ok: false, error: "Hồ sơ [" + maHoSo + "] đã Hoàn thành nên không thể tự hủy. Vui lòng liên hệ cán bộ Chi đoàn nếu cần hỗ trợ." };
    }

    const now = _fmtDateFastGmt7(new Date(), true);
    const finalReason = String(reason || "").trim() || (expectedChatId ? "Người dân yêu cầu hủy hồ sơ qua Zalo" : "Cán bộ đã hủy hồ sơ trên hệ thống");
    sheetHS.getRange(targetRow, 5).setValue("Đã hủy");
    sheetHS.getRange(targetRow, 6).setValue(finalReason);
    sheetHS.getRange(targetRow, 7).setNumberFormat("@").setValue(now);

    const sheetTD = ctx.ss.getSheetByName(SHEET_TRAODOI);
    const tdNext = sheetTD.getLastRow() + 1;
    sheetTD.getRange(tdNext, 1, 1, 4).setValues([[maHoSo, now, actorLabel || "Hệ thống", "[Đã hủy hồ sơ] " + finalReason]]);
    sheetTD.getRange(tdNext, 2).setNumberFormat("@");

    const formState = getUserFormState(chatId, eventId);
    if (formState && String(formState.maHoSo) === String(maHoSo)) {
      clearUserFormState(chatId, eventId);
    }
    if (eventId && eventId !== "DEFAULT" && getUserEventContext(chatId) === String(eventId)) {
      setUserEventContext(chatId, "DEFAULT");
    }

    if (notifyZalo && chatId) {
      const prefix = ctx.eventInfo ? ("[" + ctx.eventInfo.name + "] ") : "";
      sendMessage(
        chatId,
        prefix + "THÔNG BÁO HỦY HỒ SƠ [" + maHoSo + "]\n" +
        "- Trạng thái: Đã hủy\n" +
        "- Lý do: " + finalReason
      );
    }
    _bumpEventDataVersion(eventId);
    return { ok: true, maHoSo: maHoSo, chatId: chatId };
  });
}

function deleteRecordCore(maHoSo, eventId, expectedChatId) {
  return withScriptLock(function() {
    const ctx = resolveContext(eventId, false);
    const sheetHS = ctx.ss.getSheetByName(SHEET_HOSO);
    const lastRowHS = sheetHS.getLastRow();
    if (lastRowHS <= 1) return { ok: false, error: "Không tìm thấy hồ sơ: " + maHoSo };

    const idsCol = sheetHS.getRange(2, 1, lastRowHS - 1, 3).getValues();
    const rowsToDelete = [];
    let chatId = "";
    for (let i = idsCol.length - 1; i >= 0; i--) {
      if (String(idsCol[i][0]) === String(maHoSo)) {
        chatId = String(idsCol[i][2]);
        if (expectedChatId && chatId !== String(expectedChatId)) {
          return { ok: false, error: "Bạn không có quyền xóa hồ sơ này." };
        }
        rowsToDelete.push(i + 2);
      }
    }
    if (rowsToDelete.length === 0) return { ok: false, error: "Không tìm thấy hồ sơ: " + maHoSo };

    rowsToDelete.forEach(function(rIdx) {
      sheetHS.deleteRow(rIdx);
    });

    const sheetTD = ctx.ss.getSheetByName(SHEET_TRAODOI);
    const lastRowTD = sheetTD.getLastRow();
    if (lastRowTD > 1) {
      const tdIds = sheetTD.getRange(2, 1, lastRowTD - 1, 1).getValues();
      for (let j = tdIds.length - 1; j >= 0; j--) {
        if (String(tdIds[j][0]) === String(maHoSo)) {
          sheetTD.deleteRow(j + 2);
        }
      }
    }

    const formState = getUserFormState(chatId, eventId);
    if (formState && String(formState.maHoSo) === String(maHoSo)) {
      clearUserFormState(chatId, eventId);
    }
    if (eventId && eventId !== "DEFAULT" && getUserEventContext(chatId) === String(eventId)) {
      setUserEventContext(chatId, "DEFAULT");
    }
    saveAdminNote(maHoSo, eventId, "");
    try { CacheService.getScriptCache().remove(_folderCacheKey(maHoSo, eventId)); } catch (e) {}
    _invalidateRecordFilesCache(maHoSo, eventId);

    try {
      if (ctx.rootFolder) {
        const it = ctx.rootFolder.getFoldersByName(maHoSo);
        while (it.hasNext()) {
          it.next().setTrashed(true);
        }
      }
    } catch (e) {}

    _bumpEventDataVersion(eventId);
    return { ok: true, maHoSo: maHoSo, chatId: chatId };
  });
}

function cancelRecordFromWeb(maHoSo, eventId, reason, notifyUser) {
  const res = cancelRecordCore(maHoSo, eventId, reason, "Ban Chấp hành (Web)", null, !!notifyUser);
  if (!res.ok) throw new Error(res.error || "Không hủy được hồ sơ.");
  return res;
}

function deleteRecordFromWeb(maHoSo, eventId) {
  const res = deleteRecordCore(maHoSo, eventId, null);
  if (!res.ok) throw new Error(res.error || "Không xóa được hồ sơ.");
  return res;
}

function bulkManageRecords(eventId, maList, action, reason) {
  if (!maList || maList.length === 0) return { okCount: 0 };
  const targetSet = {};
  maList.forEach(function(m) { targetSet[String(m)] = true; });

  return withScriptLock(function() {
    const isDelete = action === "DELETE";
    const ctx = resolveContext(eventId, !isDelete);
    const sheetHS = ctx.ss.getSheetByName(SHEET_HOSO);
    const sheetTD = ctx.ss.getSheetByName(SHEET_TRAODOI);
    const lastRowHS = sheetHS.getLastRow();
    if (lastRowHS <= 1) return { okCount: 0 };

    const lastColHS = Math.max(7, sheetHS.getLastColumn());
    const dataHS = sheetHS.getRange(1, 1, lastRowHS, lastColHS).getValues();
    const now = _fmtDateFastGmt7(new Date(), true);
    let okCount = 0;

    if (isDelete) {
      const keepHS = [dataHS[0]];
      const deletedChatPairs = [];
      for (let i = 1; i < dataHS.length; i++) {
        const ma = String(dataHS[i][0]);
        if (targetSet[ma]) {
          okCount++;
          deletedChatPairs.push({ ma: ma, chatId: String(dataHS[i][2]) });
        } else {
          keepHS.push(dataHS[i]);
        }
      }
      if (okCount > 0) {
        sheetHS.clearContents();
        sheetHS.getRange(1, 1, keepHS.length, lastColHS).setValues(keepHS);

        const lastRowTD = sheetTD.getLastRow();
        if (lastRowTD > 1) {
          const dataTD = sheetTD.getRange(1, 1, lastRowTD, 4).getValues();
          const keepTD = [dataTD[0]];
          for (let j = 1; j < dataTD.length; j++) {
            if (!targetSet[String(dataTD[j][0])]) {
              keepTD.push(dataTD[j]);
            }
          }
          sheetTD.clearContents();
          sheetTD.getRange(1, 1, keepTD.length, 4).setValues(keepTD);
        }

        deletedChatPairs.forEach(function(p) {
          const fs = getUserFormState(p.chatId, eventId);
          if (fs && String(fs.maHoSo) === p.ma) clearUserFormState(p.chatId, eventId);
          saveAdminNote(p.ma, eventId, "");
          try { CacheService.getScriptCache().remove(_folderCacheKey(p.ma, eventId)); } catch (e) {}
          _invalidateRecordFilesCache(p.ma, eventId);
          try {
            if (ctx.rootFolder) {
              const it = ctx.rootFolder.getFoldersByName(p.ma);
              while (it.hasNext()) it.next().setTrashed(true);
            }
          } catch (e) {}
        });
        _bumpEventDataVersion(eventId);
      }
      return { okCount: okCount };
    }

    // CANCEL hàng loạt theo lô nhanh
    const cancelReason = String(reason || "").trim() || "Cán bộ đã hủy hồ sơ hàng loạt trên hệ thống";
    const logRows = [];
    for (let i = 1; i < dataHS.length; i++) {
      const ma = String(dataHS[i][0]);
      if (targetSet[ma]) {
        const rowNum = i + 1;
        sheetHS.getRange(rowNum, 5).setValue("Đã hủy");
        sheetHS.getRange(rowNum, 6).setValue(cancelReason);
        sheetHS.getRange(rowNum, 7).setNumberFormat("@").setValue(now);
        const chatId = String(dataHS[i][2]);
        const fs = getUserFormState(chatId, eventId);
        if (fs && String(fs.maHoSo) === ma) clearUserFormState(chatId, eventId);
        logRows.push([ma, now, "Ban Chấp hành (Web)", "[Đã hủy hồ sơ] " + cancelReason]);
        okCount++;
      }
    }
    if (logRows.length > 0) {
      const startTD = sheetTD.getLastRow() + 1;
      sheetTD.getRange(startTD, 1, logRows.length, 4).setValues(logRows);
      sheetTD.getRange(startTD, 2, logRows.length, 1).setNumberFormat("@");
      _bumpEventDataVersion(eventId);
    }
    return { okCount: okCount };
  });
}

function bulkUpdateStatusBatch(eventId, itemsBatch, newStatus, replyMsg, notifyZalo) {
  if (!itemsBatch || itemsBatch.length === 0) return { okCount: 0, failCount: 0 };
  const cleanStatus = String(newStatus || "").trim() || "Đang xử lý";
  const cleanMsg = String(replyMsg || "").trim();
  const shouldNotify = notifyZalo !== false;

  const targetMap = {};
  itemsBatch.forEach(function(it) {
    if (it && it.maHoSo) targetMap[String(it.maHoSo)] = it;
  });

  const ctx = resolveContext(eventId, true);
  const sheetHS = ctx.ss.getSheetByName(SHEET_HOSO);
  const sheetTD = ctx.ss.getSheetByName(SHEET_TRAODOI);
  const lastRowHS = sheetHS.getLastRow();
  if (lastRowHS <= 1) return { okCount: 0, failCount: itemsBatch.length };

  const lastColHS = Math.max(7, sheetHS.getLastColumn());
  const dataHS = sheetHS.getRange(1, 1, lastRowHS, lastColHS).getValues();
  const now = _fmtDateFastGmt7(new Date(), true);

  let updatedCount = 0;
  const logRows = [];
  const notifyQueue = [];
  const prefix = ctx.eventInfo ? ("[" + ctx.eventInfo.name + "] ") : "";

  withScriptLock(function() {
    for (let i = 1; i < dataHS.length; i++) {
      const ma = String(dataHS[i][0]);
      if (!targetMap[ma]) continue;
      const rowNum = i + 1;
      const chatId = String(dataHS[i][2]);
      sheetHS.getRange(rowNum, 5).setValue(cleanStatus);
      if (cleanMsg) {
        sheetHS.getRange(rowNum, 6).setValue(cleanMsg);
      } else {
        sheetHS.getRange(rowNum, 6).setValue("Đã cập nhật trạng thái: " + cleanStatus);
      }
      sheetHS.getRange(rowNum, 7).setNumberFormat("@").setValue(now);

      const logContent = "[Cập nhật hàng loạt -> " + cleanStatus + "]" + (cleanMsg ? (" " + cleanMsg) : "");
      logRows.push([ma, now, "Ban Chấp hành (Web)", logContent]);
      updatedCount++;

      if (shouldNotify && chatId) {
        let zaloMsg = prefix + "CẬP NHẬT HỒ SƠ [" + ma + "]\n- Trạng thái: " + cleanStatus;
        if (cleanMsg) zaloMsg += "\n- Phản hồi: " + cleanMsg;
        notifyQueue.push({
          maHoSo: ma,
          chatId: chatId,
          payload: {
            url: getBaseUrl() + "/sendMessage",
            method: "post",
            contentType: "application/json",
            payload: JSON.stringify({ chat_id: chatId, text: zaloMsg.substring(0, 2000) }),
            muteHttpExceptions: true
          }
        });
      }
    }

    if (logRows.length > 0) {
      const startTD = sheetTD.getLastRow() + 1;
      sheetTD.getRange(startTD, 1, logRows.length, 4).setValues(logRows);
      sheetTD.getRange(startTD, 2, logRows.length, 1).setNumberFormat("@");
    }
  });

  if (notifyQueue.length > 0) {
    try {
      const responses = UrlFetchApp.fetchAll(notifyQueue.map(function(q) { return q.payload; }));
      for (let r = 0; r < responses.length; r++) {
        try {
          const j = JSON.parse(responses[r].getContentText());
          if (j && j.ok) {
            setLastAdminContactRecord(notifyQueue[r].chatId, notifyQueue[r].maHoSo, eventId);
          }
        } catch (je) {}
      }
    } catch (ne) {
      logDebug("BULK_STATUS_ZALO_ERR", String(ne));
    }
  }

  if (updatedCount > 0) {
    _bumpEventDataVersion(eventId);
  }
  return { okCount: updatedCount, failCount: Math.max(0, itemsBatch.length - updatedCount) };
}

function handleUserCancelDeleteCommand(chatId, activeEventId, rawText, displayName) {
  const rawLower = String(rawText || "").toLowerCase().trim();
  const norm = normalizeVi(rawText);
  // Giữ nguyên dấu '-' trong mã hồ sơ (VD: SK...-...), chỉ tách dấu phẩy, chấm, gạch chéo...
  const cleanSepNorm = norm.replace(/[,;\/\|!\?\.]+/g, " ").replace(/\s+-\s+/g, " ").replace(/\s+/g, " ").trim();
  const tokensNorm = cleanSepNorm.replace(/-/g, " ").replace(/\s+/g, " ").trim();

  // 1. Lệnh xác nhận nhanh hoặc kèm mã hồ sơ
  const confirmRe = /^(xac nhan huy|dong y huy|ok huy|xac nhan xoa|dong y xoa|ok xoa)(?:\s+([a-z0-9\-_]+))?$/i;
  const explicitRe = /^(?:toi muon |cho toi |xin |giup )?(huy|xoa)\s+(?:ho\s*so\s+|ma\s*ho\s*so\s+|ma\s+|don\s+)?[:#\s]*((?:HS|SK)[0-9A-Z\-_]{4,}|[A-Z0-9\-_]*\d{5,}[A-Z0-9\-_]*)(?:\s|$)/i;

  const confirmMatch = cleanSepNorm.match(confirmRe);
  const explicitMatch = cleanSepNorm.match(explicitRe);

  // 2. Nhận diện linh hoạt câu hỏi / câu lệnh chung (bao gồm "xoa", "huy", "xoa,huy", "huy/xoa", "hủy đi", "muốn xóa hồ sơ"...)
  const exactComboTokensRe = /^(?:huy|xoa|ho so|dang ky|don|bo|di|lai|giup|voi|nha|nhe|em|toi|minh|a|ạ|\s)+$/;
  const hasCancelOrDeleteWord = /\b(huy|xoa)\b/.test(tokensNorm);
  const hasExplicitViTone = /(hủy|xóa|xoá)/i.test(rawLower);
  const hasContextKeyword = /(ho so|dang ky|rut ho so|bo dang ky|don|cach |huong dan|lam sao|muon |xin |giup|xoa|khong nop|khong tham gia)/.test(tokensNorm);
  const hasPersonNamePrefix = /^(nguyen|tran|le|pham|hoang|huynh|phan|vu|vo|dang|bui|do|ho|ngo|duong|ly)\s+/.test(tokensNorm);

  let isBare = false;
  if (!confirmMatch && !explicitMatch) {
    if (/^(rut ho so|bo dang ky|khong nop nua|khong dang ky nua)$/.test(tokensNorm)) {
      isBare = true;
    } else if (hasCancelOrDeleteWord) {
      if (exactComboTokensRe.test(tokensNorm) && !hasPersonNamePrefix) {
        isBare = true;
      } else if ((hasExplicitViTone || hasContextKeyword) && !hasPersonNamePrefix && tokensNorm.length <= 60) {
        isBare = true;
      }
    }
  }

  if (!isBare && !confirmMatch && !explicitMatch) return null;

  const allUserRecs = collectAllRecordsForUser(chatId);
  const formState = getUserFormState(chatId, activeEventId);
  const activeFormMaHS = (formState && formState.maHoSo) ? String(formState.maHoSo) : "";

  if (isBare) {
    if (allUserRecs.length === 0) {
      return "Bạn chưa có hồ sơ nào trên hệ thống để hủy hoặc xóa.\n" +
        "Để gửi hồ sơ mới, hãy nhắn theo cú pháp:\n" +
        "hoso: [Họ tên] - [Số điện thoại] - [Nội dung]\n" +
        "Hoặc nhắn 'menu' để xem hướng dẫn.";
    }

    const cancellable = allUserRecs.filter(function(r) {
      return r.trangThai !== "Hoàn thành" && r.trangThai !== "Đã hủy";
    });
    const listToShow = (cancellable.length > 0 ? cancellable : allUserRecs).slice().reverse().slice(0, 5);
    const lines = listToShow.map(function(r, idx) {
      return (idx + 1) + ". [" + r.maHoSo + "] (" + r.sourceName + ") - " + r.trangThai;
    });
    const sampleCode = listToShow[0].maHoSo;

    let guide =
      "HƯỚNG DẪN HỦY / XÓA HỒ SƠ\n" +
      "Các hồ sơ của bạn:\n" + lines.join("\n") + "\n\n" +
      "Vui lòng nhắn rõ theo cú pháp kèm MÃ HỒ SƠ:\n" +
      "1. Hủy hồ sơ (chuyển sang trạng thái Đã hủy):\n" +
      "   huy " + sampleCode + "\n\n" +
      "2. Xóa hẳn hồ sơ khỏi hệ thống:\n" +
      "   xoa " + sampleCode;

    if (activeFormMaHS) {
      guide += "\n\nBạn đang nhập dở hồ sơ [" + activeFormMaHS + "]:\n" +
        "• Nhắn 'xac nhan huy' để hủy nhanh hồ sơ này\n" +
        "• Nhắn 'xac nhan xoa' để xóa hẳn hồ sơ này";
    }
    return guide;
  }

  let isDelete = false;
  let requestedCode = "";
  if (confirmMatch) {
    isDelete = confirmMatch[1].indexOf("xoa") !== -1;
    requestedCode = confirmMatch[2] ? confirmMatch[2].toUpperCase() : "";
  } else if (explicitMatch) {
    isDelete = explicitMatch[1] === "xoa";
    requestedCode = explicitMatch[2].toUpperCase();
  }

  let targetRec = null;
  if (requestedCode) {
    for (let i = allUserRecs.length - 1; i >= 0; i--) {
      if (allUserRecs[i].maHoSo.toUpperCase() === requestedCode) {
        targetRec = allUserRecs[i];
        break;
      }
    }
    if (!targetRec) {
      return "Không tìm thấy hồ sơ mã [" + requestedCode + "] thuộc tài khoản Zalo của bạn.\nNhắn 'xem hồ sơ' hoặc 'hủy hồ sơ' để xem đúng mã hồ sơ cần thao tác.";
    }
  } else {
    // Trường hợp nhắn "xac nhan huy" / "xac nhan xoa" không kèm mã
    if (activeFormMaHS) {
      for (let i = allUserRecs.length - 1; i >= 0; i--) {
        if (allUserRecs[i].maHoSo === activeFormMaHS) {
          targetRec = allUserRecs[i];
          break;
        }
      }
    }
    if (!targetRec) {
      const openList = allUserRecs.filter(function(r) {
        return r.trangThai !== "Hoàn thành" && r.trangThai !== "Đã hủy";
      });
      if (openList.length === 1) {
        targetRec = openList[0];
      } else if (openList.length > 1) {
        const listLines = openList.slice().reverse().slice(0, 5).map(function(r, idx) {
          return (idx + 1) + ". " + (isDelete ? "xoa " : "huy ") + r.maHoSo + " (" + r.sourceName + ")";
        });
        return "Bạn đang có nhiều hồ sơ. Vui lòng nhắn rõ mã hồ sơ muốn " + (isDelete ? "XÓA" : "HỦY") + ":\n" + listLines.join("\n");
      } else {
        return "Hiện bạn không có hồ sơ đang mở nào để " + (isDelete ? "xóa" : "hủy") + ". Nhắn 'xem hồ sơ' để kiểm tra lại hoặc nhắn 'hủy [Mã hồ sơ]'.";
      }
    }
  }

  if (isDelete) {
    const delRes = deleteRecordCore(targetRec.maHoSo, targetRec.eventId, chatId);
    if (!delRes.ok) return delRes.error;
    return "ĐÃ XÓA HỒ SƠ [" + targetRec.maHoSo + "] (" + targetRec.sourceName + ") khỏi hệ thống thành công.\n" +
      "Nếu muốn đăng ký mới, bạn có thể nhắn từ khóa sự kiện hoặc 'hoso: [Nội dung]'.";
  }

  const cancelRes = cancelRecordCore(
    targetRec.maHoSo,
    targetRec.eventId,
    "Người dân yêu cầu hủy hồ sơ qua Zalo",
    displayName ? (displayName + " (Zalo)") : "Người dân / Đoàn viên (Zalo)",
    chatId,
    false
  );
  if (!cancelRes.ok) return cancelRes.error;
  return "ĐÃ HỦY HỒ SƠ [" + targetRec.maHoSo + "] (" + targetRec.sourceName + ") thành công (trạng thái: Đã hủy).\n" +
    "Nếu bạn muốn xóa hẳn dữ liệu khỏi hệ thống, nhắn: xoa " + targetRec.maHoSo;
}

// ================= XEM LẠI HỒ SƠ ĐÃ GỬI QUA ZALO =================
function collectAllRecordsForUser(chatId) {
  const results = [];
  const contexts = [{ id: "DEFAULT", name: "Chi Đoàn 04 (Kênh chung)" }];
  const evs = getEvents();
  evs.forEach(function(ev) {
    contexts.push({ id: ev.id, name: "Sự kiện: " + ev.name });
  });

  contexts.forEach(function(ctxInfo) {
    try {
      const ctx = resolveContext(ctxInfo.id, true);
      const data = ctx.ss.getSheetByName(SHEET_HOSO).getDataRange().getValues();
      if (data.length <= 1) return;
      const headers = data[0].map(function(h) { return String(h).trim(); });

      for (let i = 1; i < data.length; i++) {
        if (String(data[i][2]) === String(chatId)) {
          const extra = [];
          for (let c = 7; c < headers.length; c++) {
            if (headers[c]) {
              const v = formatCellDisplay(data[i][c]);
              if (v) extra.push(headers[c] + ": " + v);
            }
          }
          results.push({
            eventId: ctxInfo.id,
            sourceName: ctxInfo.name,
            maHoSo: String(data[i][0]),
            thoiGian: formatDateTimeDisplay(data[i][1]),
            capNhat: formatDateTimeDisplay(data[i][6] || data[i][1]),
            noiDung: String(data[i][3]),
            trangThai: String(data[i][4]),
            phanHoi: String(data[i][5]),
            extra: extra
          });
        }
      }
    } catch (e) {}
  });

  return results;
}

function formatRecordForZalo(r) {
  let msg =
    "HỒ SƠ [" + r.maHoSo + "]\n" +
    "- Mục: " + r.sourceName + "\n" +
    "- Trạng thái: " + r.trangThai + "\n";
  if (r.extra && r.extra.length > 0) {
    msg += "- Thông tin đã khai:\n  • " + r.extra.join("\n  • ") + "\n";
  } else {
    msg += "- Nội dung: " + r.noiDung + "\n";
  }
  if (r.phanHoi) {
    msg += "- Phản hồi từ Chi đoàn: " + r.phanHoi + "\n";
  }
  return msg.trim();
}

function handleUserViewRecords(chatId, rawText) {
  const norm = normalizeVi(rawText);
  const trimmed = String(rawText || "").trim();

  // 1. Nếu người dân nhắn đúng Mã hồ sơ (HS... hoặc SK...)
  const codeMatch = trimmed.match(/\b((?:HS|SK)[0-9A-Za-z\-]{6,})\b/i);
  const isViewIntent = /^(xem ho so|xem lai|xem thong tin|ho so cua toi|tra cuu|kiem tra ho so|trang thai|lich su|ho so da gui|toi muon xem ho so|cho xem ho so)/.test(norm) ||
    /(xem lai ho so|xem ho so cua toi|tra cuu ho so|kiem tra ho so)/.test(norm);

  if (!codeMatch && !isViewIntent) return null;

  const allUserRecs = collectAllRecordsForUser(chatId);
  if (allUserRecs.length === 0) {
    return "Bạn chưa có hồ sơ nào trên hệ thống. Hãy nhắn nội dung yêu cầu (hoặc 'menu') để được hỗ trợ ngay nhé!";
  }

  if (codeMatch) {
    const targetCode = codeMatch[1].toUpperCase();
    for (let i = allUserRecs.length - 1; i >= 0; i--) {
      if (allUserRecs[i].maHoSo.toUpperCase() === targetCode) {
        return formatRecordForZalo(allUserRecs[i]) +
          "\n\n(Nếu đang ở trong sự kiện và muốn chỉnh thông tin, bạn nhắn 'sửa'.)";
      }
    }
    return "Không tìm thấy hồ sơ mã [" + targetCode + "] của bạn. Bạn nhắn 'xem hồ sơ' để xem danh sách các hồ sơ đã gửi nhé.";
  }

  // Hiển thị chi tiết hồ sơ mới nhất + danh sách các hồ sơ còn lại
  const latest = allUserRecs[allUserRecs.length - 1];
  let reply = "HỒ SƠ GẦN NHẤT CỦA BẠN:\n" + formatRecordForZalo(latest);

  if (allUserRecs.length > 1) {
    const others = allUserRecs.slice(0, -1).reverse().slice(0, 4);
    reply += "\n\nCÁC HỒ SƠ KHÁC ĐÃ GỬI (" + allUserRecs.length + " hồ sơ):";
    others.forEach(function(o) {
      reply += "\n• [" + o.maHoSo + "] (" + o.trangThai + ") - " + o.sourceName;
    });
    reply += "\n\nMuốn xem chi tiết mã nào, bạn chỉ cần nhắn mã hồ sơ đó (VD: " + others[0].maHoSo + ").";
  }

  return reply;
}

function handleUserEditCommand(chatId, eventId, rawText, displayName) {
  if (!eventId || eventId === "DEFAULT") return null;
  const ev = findEventById(eventId);
  if (!ev || !ev.fields || ev.fields.length === 0) return null;

  const norm = normalizeVi(rawText);
  const formState = getUserFormState(chatId, eventId);

  // 1. Lệnh lùi lại bước trước khi đang nhập form
  if (norm === "quay lai" || norm === "nhap lai" || norm === "lui lai") {
    if (formState && formState.step > 0) {
      const prevStep = formState.step - 1;
      setUserFormState(chatId, eventId, { maHoSo: formState.maHoSo, step: prevStep });
      return "Đã quay lại bước trước.\n" + buildStepPromptText(prevStep, ev.fields.length, ev.fields[prevStep], ev.fieldTypes, true);
    }
  }

  // Tìm hồ sơ đang mở của người dân trong sự kiện này
  const maHS = (formState && formState.maHoSo) ? formState.maHoSo : findOpenRecordByChatId(chatId, eventId);
  if (!maHS) return null;

  const ctx = resolveContext(eventId);
  syncEventSheetColumns(ctx.ss, ev.fields);
  const sheetHS = ctx.ss.getSheetByName(SHEET_HOSO);
  const dataHS = sheetHS.getDataRange().getValues();
  const headers = dataHS[0].map(function(h) { return String(h).trim(); });

  let targetRow = -1;
  for (let i = dataHS.length - 1; i >= 1; i--) {
    if (String(dataHS[i][0]) === String(maHS)) {
      targetRow = i + 1;
      break;
    }
  }
  if (targetRow === -1) return null;

  // 2. Nếu người dân nói chung chung muốn sửa ("sửa", "nhập sai", "sai rồi", "sửa lại"...)
  if (/^(sua|sua lai|chinh sua|nhap sai|sai roi|go nham|nham roi|doi lai)[\s:;\.\-!]*$/.test(norm)) {
    const rowVals = sheetHS.getRange(targetRow, 1, 1, headers.length).getValues()[0];
    const lines = ev.fields.map(function(fn, idx) {
      const cIdx = headers.indexOf(fn);
      const val = (cIdx !== -1 && rowVals[cIdx] !== "" && rowVals[cIdx] !== null) ? formatCellDisplay(rowVals[cIdx]) : "(chưa nhập)";
      return (idx + 1) + ". " + fn + ": " + val;
    });
    return "THÔNG TIN HỒ SƠ [" + maHS + "]:\n" + lines.join("\n") +
      "\n\nBạn muốn sửa mục nào chỉ cần nhắn tự nhiên, ví dụ:\n- 'sửa tên'\n- 'sửa 1: Nguyễn Văn A'\n- '1: Nguyễn Văn A'";
  }

  // 3. Hỗ trợ sửa nhiều dòng cùng lúc (VD: "1: Nguyễn A\n2: 0912345678") hoặc có tiền tố "sửa: ..." / không có "sửa"
  const editPrefixRe = /^(?:sửa lại|sua lai|sửa|sua|chỉnh sửa|chinh sua|đổi lại|doi lai|đổi|doi|nhập lại|nhap lai|cập nhật|cap nhat|sai)[\s:;\.\-=]+/i;
  const hasEditPrefix = editPrefixRe.test(rawText.trim());
  const rawBody = rawText.trim().replace(editPrefixRe, "").trim();

  // Kiểm tra trường hợp nhắn trực tiếp dạng "1: Nguyễn Thành Nam" hoặc nhiều dòng "1: ...\n2: ..."
  const lineParts = rawBody.split(/\n/).map(function(s) { return s.trim(); }).filter(Boolean);
  const directPairs = [];
  lineParts.forEach(function(line) {
    const cleanLine = line.replace(editPrefixRe, "").trim();
    const m = cleanLine.match(/^([^:=]+?)\s*(?::|=|\bthành\b|\bthanh\b|\blà\b|\bla\b)\s*(.+)$/i);
    if (m) {
      const fld = findFieldByNaturalHint(ev.fields, m[1], ev.fieldTypes);
      if (fld) directPairs.push({ field: fld, value: m[2].trim() });
    }
  });

  if (directPairs.length > 0) {
    const now = Utilities.formatDate(new Date(), "GMT+7", "dd/MM/yyyy HH:mm:ss");
    const logSender = displayName ? (displayName + " (Zalo)") : "Người dân / Đoàn viên (Zalo)";
    const okMsgs = [];
    const errMsgs = [];

    directPairs.forEach(function(pair) {
      const parsed = smartParseField(pair.field.name, pair.value, ev.fieldTypes);
      if (!parsed.ok) {
        errMsgs.push(parsed.hint);
      } else {
        const colIdx = headers.indexOf(pair.field.name) + 1;
        setTextCellValue(sheetHS, targetRow, colIdx, parsed.value);
        appendChatLog(maHS, logSender, "[Đã sửa " + pair.field.name + "]: " + parsed.value, eventId);
        okMsgs.push("- " + pair.field.name + ": " + parsed.value);
      }
    });

    if (okMsgs.length > 0) {
      sheetHS.getRange(targetRow, 7).setValue(now);
      updateHoSoSummary(sheetHS, targetRow, headers, ev.fields, displayName);
    }

    let reply = "";
    if (okMsgs.length > 0) {
      reply += "Đã cập nhật cho hồ sơ [" + maHS + "]:\n" + okMsgs.join("\n");
    }
    if (errMsgs.length > 0) {
      reply += (reply ? "\n\n" : "") + errMsgs.join("\n");
    } else if (formState && formState.step < ev.fields.length) {
      reply += "\n\nTiếp tục " + buildStepPromptText(formState.step, ev.fields.length, ev.fields[formState.step], ev.fieldTypes, false);
    }
    return reply;
  }

  // Nếu không có tiền tố sửa và cũng không phải dạng "1: giá trị" -> bỏ qua để xử lý form bình thường
  if (!hasEditPrefix) return null;

  // 4. Có tiền tố sửa nhưng không có dấu ':' (VD: "Sửa lại tên", "sai sđt rồi", "sửa 1 Nguyễn Thành Nam")
  let matched = null;
  let newValRaw = "";
  const cleanedRest = normalizeVi(rawBody).replace(/\b(roi|di|nhe|a|ạ|giup|voi)\b/g, "").trim();
  matched = findFieldByNaturalHint(ev.fields, cleanedRest, ev.fieldTypes);

  if (!matched) {
    const firstSpace = rawBody.indexOf(" ");
    if (firstSpace !== -1) {
      const firstTok = rawBody.substring(0, firstSpace);
      const tryM = findFieldByNaturalHint(ev.fields, firstTok, ev.fieldTypes);
      if (tryM) {
        matched = tryM;
        newValRaw = rawBody.substring(firstSpace + 1).trim();
      }
    }
  }

  if (!matched) {
    return "Bạn muốn sửa mục nào? Nhắn 'sửa' để xem danh sách các mục, hoặc nhắn rõ tên/số mục (VD: 'sửa tên', '1: Nguyễn Văn A').";
  }

  if (!newValRaw) {
    const resumeStep = formState ? Number(formState.step) : ev.fields.length;
    setUserFormState(chatId, eventId, {
      maHoSo: maHS,
      step: resumeStep,
      editingIndex: matched.index
    });
    const rowVals = sheetHS.getRange(targetRow, 1, 1, headers.length).getValues()[0];
    const cIdx = headers.indexOf(matched.name);
    const curVal = (cIdx !== -1 && rowVals[cIdx] !== "" && rowVals[cIdx] !== null) ? formatCellDisplay(rowVals[cIdx]) : "(chưa nhập)";
    return "Đã rõ! Bạn đang sửa mục [" + matched.name + "] (giá trị cũ: " + curVal + ").\nVui lòng nhập [" + matched.name + "] mới:";
  }

  const parsed = smartParseField(matched.name, newValRaw, ev.fieldTypes);
  if (!parsed.ok) return parsed.hint;

  const colIdx = headers.indexOf(matched.name) + 1;
  const now = Utilities.formatDate(new Date(), "GMT+7", "dd/MM/yyyy HH:mm:ss");
  setTextCellValue(sheetHS, targetRow, colIdx, parsed.value);
  sheetHS.getRange(targetRow, 7).setValue(now);
  updateHoSoSummary(sheetHS, targetRow, headers, ev.fields, displayName);

  const logSender = displayName ? (displayName + " (Zalo)") : "Người dân / Đoàn viên (Zalo)";
  appendChatLog(maHS, logSender, "[Đã sửa " + matched.name + "]: " + parsed.value, eventId);

  if (formState && formState.step < ev.fields.length) {
    return "Đã cập nhật [" + matched.name + "] thành: " + parsed.value + ".\nTiếp tục " + buildStepPromptText(formState.step, ev.fields.length, ev.fields[formState.step], ev.fieldTypes, false);
  }
  return "Đã cập nhật [" + matched.name + "] thành: " + parsed.value + " cho hồ sơ [" + maHS + "].";
}

function handleEventFormStep(chatId, eventId, rawText, displayName) {
  if (!eventId || eventId === "DEFAULT") return null;
  const formState = getUserFormState(chatId, eventId);
  if (!formState || !formState.maHoSo) return null;

  const ev = findEventById(eventId);
  if (!ev || !ev.fields || ev.fields.length === 0) {
    clearUserFormState(chatId, eventId);
    return null;
  }

  const step = Number(formState.step) || 0;
  const isEditingOne = typeof formState.editingIndex === "number" && formState.editingIndex >= 0 && formState.editingIndex < ev.fields.length;

  if (!isEditingOne && step >= ev.fields.length) {
    clearUserFormState(chatId, eventId);
    return null;
  }

  const ctx = resolveContext(eventId);
  syncEventSheetColumns(ctx.ss, ev.fields);

  const sheetHS = ctx.ss.getSheetByName(SHEET_HOSO);
  const dataHS = sheetHS.getDataRange().getValues();
  const headers = dataHS[0].map(function(h) { return String(h).trim(); });

  let targetRow = -1;
  for (let i = dataHS.length - 1; i >= 1; i--) {
    if (String(dataHS[i][0]) === String(formState.maHoSo)) {
      targetRow = i + 1;
      break;
    }
  }
  if (targetRow === -1) {
    clearUserFormState(chatId, eventId);
    return null;
  }

  const now = Utilities.formatDate(new Date(), "GMT+7", "dd/MM/yyyy HH:mm:ss");
  const logSender = displayName ? (displayName + " (Zalo)") : "Người dân / Đoàn viên (Zalo)";

  // Trường hợp đang chờ người dân nhập lại 1 trường cụ thể vừa yêu cầu sửa (VD sau khi nhắn "Sửa lại tên")
  if (isEditingOne) {
    const editFieldName = ev.fields[formState.editingIndex];
    const parsedEdit = smartParseField(editFieldName, rawText, ev.fieldTypes);
    if (!parsedEdit.ok) {
      return parsedEdit.hint;
    }
    const editColIdx = headers.indexOf(editFieldName) + 1;
    setTextCellValue(sheetHS, targetRow, editColIdx, parsedEdit.value);
    sheetHS.getRange(targetRow, 7).setValue(now);
    updateHoSoSummary(sheetHS, targetRow, headers, ev.fields, displayName);
    appendChatLog(formState.maHoSo, logSender, "[Đã sửa " + editFieldName + "]: " + parsedEdit.value, eventId);

    if (step < ev.fields.length) {
      setUserFormState(chatId, eventId, { maHoSo: formState.maHoSo, step: step });
      return "Đã sửa [" + editFieldName + "] thành: " + parsedEdit.value + ".\nTiếp tục " + buildStepPromptText(step, ev.fields.length, ev.fields[step], ev.fieldTypes, false);
    }
    clearUserFormState(chatId, eventId);
    return "Đã cập nhật [" + editFieldName + "] thành: " + parsedEdit.value + " cho hồ sơ [" + formState.maHoSo + "].";
  }

  // 1. Thử bóc tách thông minh nếu người dân nhắn gộp nhiều trường trong 1 tin nhắn lộn xộn
  const bulkMap = tryBulkExtractFields(ev.fields, rawText, step, ev.fieldTypes);
  if (bulkMap) {
    const savedLabels = [];
    Object.keys(bulkMap).forEach(function(fn) {
      const cIdx = headers.indexOf(fn) + 1;
      setTextCellValue(sheetHS, targetRow, cIdx, bulkMap[fn]);
      savedLabels.push("- " + fn + ": " + bulkMap[fn]);
    });
    sheetHS.getRange(targetRow, 7).setValue(now);
    appendChatLog(formState.maHoSo, logSender, "[Tự động tách thông tin]\n" + savedLabels.join("\n"), eventId);

    // Tìm trường đầu tiên vẫn còn trống để hỏi tiếp
    const rowVals = sheetHS.getRange(targetRow, 1, 1, headers.length).getValues()[0];
    let nextEmptyIdx = -1;
    for (let i = 0; i < ev.fields.length; i++) {
      if (!_isCitizenAskedField(ev, ev.fields[i])) continue;
      const hIdx = headers.indexOf(ev.fields[i]);
      if (hIdx === -1 || !String(rowVals[hIdx] || "").trim()) {
        nextEmptyIdx = i;
        break;
      }
    }

    if (nextEmptyIdx !== -1) {
      setUserFormState(chatId, eventId, { maHoSo: formState.maHoSo, step: nextEmptyIdx });
      return "Hệ thống đã tự động nhận diện & lưu:\n" + savedLabels.join("\n") +
        "\n\n" + buildStepPromptText(nextEmptyIdx, ev.fields.length, ev.fields[nextEmptyIdx], ev.fieldTypes, false) +
        " (hoặc nhắn 'sửa' nếu cần chỉnh lại)";
    }

    updateHoSoSummary(sheetHS, targetRow, headers, ev.fields, displayName);
    clearUserFormState(chatId, eventId);
    setUserEventContext(chatId, "DEFAULT");
    completeFormAndTriggerReceiptOrSignature(
      chatId,
      formState.maHoSo,
      eventId,
      displayName,
      "HOÀN TẤT ĐĂNG KÝ [" + formState.maHoSo + "]!\nHệ thống đã tự động tách & lưu đầy đủ:\n" + savedLabels.join("\n") + "\n(Nếu muốn sửa mục nào trước khi ký, bạn nhắn 'sửa')"
    );
    return "__SENT__";
  }

  // 2. Xử lý từng trường 1 + Tự động chuẩn hóa (Ngày sinh, SĐT, Email, CCCD, Họ tên)
  const fieldName = ev.fields[step];
  const parsed = smartParseField(fieldName, rawText, ev.fieldTypes);
  if (!parsed.ok) {
    return parsed.hint;
  }

  const fieldColIdx = headers.indexOf(fieldName) + 1;
  setTextCellValue(sheetHS, targetRow, fieldColIdx, parsed.value);
  sheetHS.getRange(targetRow, 7).setValue(now);
  appendChatLog(formState.maHoSo, logSender, "[" + fieldName + "]: " + parsed.value, eventId);

  // Tìm trường tiếp theo còn trống
  const rowVals = sheetHS.getRange(targetRow, 1, 1, headers.length).getValues()[0];
  let nextStep = -1;
  for (let i = step + 1; i < ev.fields.length; i++) {
    if (!_isCitizenAskedField(ev, ev.fields[i])) continue;
    const hIdx = headers.indexOf(ev.fields[i]);
    if (hIdx === -1 || !String(rowVals[hIdx] || "").trim()) {
      nextStep = i;
      break;
    }
  }
  if (nextStep === -1) {
    for (let i = 0; i < step; i++) {
      if (!_isCitizenAskedField(ev, ev.fields[i])) continue;
      const hIdx = headers.indexOf(ev.fields[i]);
      if (hIdx === -1 || !String(rowVals[hIdx] || "").trim()) {
        nextStep = i;
        break;
      }
    }
  }

  if (nextStep !== -1) {
    setUserFormState(chatId, eventId, { maHoSo: formState.maHoSo, step: nextStep });
    const note = parsed.value !== rawText ? (" (đã chuẩn hóa: " + parsed.value + ")") : "";
    return "Đã ghi nhận [" + fieldName + "]" + note + ".\n" + buildStepPromptText(nextStep, ev.fields.length, ev.fields[nextStep], ev.fieldTypes, false);
  }

  updateHoSoSummary(sheetHS, targetRow, headers, ev.fields, displayName);
  clearUserFormState(chatId, eventId);
  setUserEventContext(chatId, "DEFAULT");
  completeFormAndTriggerReceiptOrSignature(
    chatId,
    formState.maHoSo,
    eventId,
    displayName,
    "HOÀN TẤT ĐĂNG KÝ [" + formState.maHoSo + "]!\nThông tin của bạn đã được lưu đầy đủ. (Nếu muốn sửa mục nào trước khi ký, bạn nhắn 'sửa')"
  );
  return "__SENT__";
}

function toggleEventStatus(eventId) {
  const ss = getOrCreateSpreadsheet();
  const sheet = ss.getSheetByName(SHEET_SUKIEN);
  const data = sheet.getDataRange().getValues();
  for (let i = 1; i < data.length; i++) {
    if (String(data[i][0]) === String(eventId)) {
      const next = String(data[i][6]) === "Đang mở" ? "Tạm đóng" : "Đang mở";
      sheet.getRange(i + 1, 7).setValue(next);
      invalidateEventsCache();
      return { ok: true, status: next };
    }
  }
  return { ok: false };
}

function getUserEventContext(chatId) {
  return PropertiesService.getScriptProperties().getProperty("USER_CTX_" + chatId) || "DEFAULT";
}

function setUserEventContext(chatId, eventId) {
  PropertiesService.getScriptProperties().setProperty("USER_CTX_" + chatId, String(eventId || "DEFAULT"));
}

function setLastAdminContactRecord(chatId, maHoSo, eventId) {
  if (!chatId || !maHoSo) return;
  try {
    PropertiesService.getScriptProperties().setProperty(
      "LAST_ADMIN_REC_" + chatId,
      JSON.stringify({
        maHoSo: String(maHoSo),
        eventId: String(eventId || "DEFAULT"),
        at: Date.now()
      })
    );
  } catch (e) {}
}

function getLastAdminContactRecord(chatId) {
  if (!chatId) return null;
  try {
    const raw = PropertiesService.getScriptProperties().getProperty("LAST_ADMIN_REC_" + chatId);
    if (!raw) return null;
    const obj = JSON.parse(raw);
    return (obj && obj.maHoSo) ? obj : null;
  } catch (e) {
    return null;
  }
}

function clearLastAdminContactRecord(chatId) {
  if (!chatId) return;
  try {
    PropertiesService.getScriptProperties().deleteProperty("LAST_ADMIN_REC_" + chatId);
  } catch (e) {}
}

function _parseVnDateTimeMs(str) {
  const m = String(str || "").match(/(\d{1,2})\/(\d{1,2})\/(\d{4})\D+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?/);
  if (!m) return 0;
  return new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6] || 0)).getTime();
}

function _lookupOpenRecordMeta(maHoSo, eventId, allowCompleted) {
  if (!maHoSo) return null;
  try {
    const ctx = resolveContext(eventId || "DEFAULT", true);
    const sheet = ctx.ss.getSheetByName(SHEET_HOSO);
    const lastRow = sheet.getLastRow();
    if (lastRow <= 1) return null;
    const cols = sheet.getRange(2, 1, lastRow - 1, 5).getValues();
    const targetMa = String(maHoSo).trim();
    for (let i = cols.length - 1; i >= 0; i--) {
      if (String(cols[i][0]).trim() === targetMa) {
        const st = String(cols[i][4] || "");
        if (st === "Đã hủy") return null;
        if (!allowCompleted && (st === "Hoàn thành" || st === "Từ chối")) return null;
        return { maHoSo: targetMa, eventId: String(eventId || "DEFAULT"), trangThai: st };
      }
    }
  } catch (e) {}
  return null;
}

/**
 * Xác định chính xác hồ sơ đích khi người dân gửi ảnh/tệp/tin nhắn phản hồi:
 * 1) Form sự kiện đang điền dở (nếu mới hơn lần cán bộ nhắn gần nhất)
 * 2) Hồ sơ mà cán bộ vừa nhắn tin/cập nhật/gửi biên nhận gần nhất cho người dân
 * 3) Hồ sơ đang mở mới nhất theo thời gian thực trên toàn bộ sự kiện & kênh chung
 */
function resolveTargetRecordForCitizenReply(chatId, activeEventId) {
  const curEvt = activeEventId || "DEFAULT";
  const lastAdmin = getLastAdminContactRecord(chatId);
  const openForm = (curEvt !== "DEFAULT") ? getUserFormState(chatId, curEvt) : null;

  if (openForm && openForm.maHoSo) {
    const formAt = Number(openForm.updatedAt || 0);
    if (!lastAdmin || lastAdmin.maHoSo === openForm.maHoSo || formAt >= Number(lastAdmin.at || 0)) {
      const formValid = _lookupOpenRecordMeta(openForm.maHoSo, curEvt, false);
      if (formValid) return formValid;
    }
  }

  if (lastAdmin && lastAdmin.maHoSo) {
    const ageMs = Date.now() - Number(lastAdmin.at || 0);
    // Nếu cán bộ vừa chủ động nhắn về 1 hồ sơ trong 7 ngày gần nhất (trừ khi đã hủy), ưu tiên gắn phản hồi/tệp về đúng hồ sơ đó
    if (ageMs <= 7 * 24 * 60 * 60 * 1000) {
      const admRec = _lookupOpenRecordMeta(lastAdmin.maHoSo, lastAdmin.eventId, true);
      if (admRec) return admRec;
    }
  }

  if (curEvt !== "DEFAULT") {
    const curRec = findOpenRecordDetailByChatId(chatId, curEvt);
    if (curRec) return { maHoSo: curRec.maHoSo, eventId: curEvt, trangThai: curRec.trangThai };
  }

  const latestAny = findLatestOpenRecordAnyContext(chatId);
  if (latestAny) return latestAny;

  const defRec = findOpenRecordDetailByChatId(chatId, "DEFAULT");
  return defRec ? { maHoSo: defRec.maHoSo, eventId: "DEFAULT", trangThai: defRec.trangThai } : null;
}

// ================= QUẢN LÝ CÂU LỆNH TỰ ĐỘNG (SHEET CauLenh) =================
function getBotCommands(eventId) {
  const ctx = resolveContext(eventId, true);
  const sheet = ctx.ss.getSheetByName(SHEET_CAULENH);
  if (sheet.getLastRow() <= 1) return [];
  const data = sheet.getDataRange().getValues();
  const list = [];
  for (let i = 1; i < data.length; i++) {
    list.push({
      id: String(data[i][0]),
      keywords: String(data[i][1]),
      matchType: String(data[i][2]),
      reply: String(data[i][3]),
      status: String(data[i][4]),
      updatedAt: String(data[i][5])
    });
  }
  return list;
}

function matchCommandsList(cmds, lowerText, isEventContext) {
  const normInput = normalizeVi(lowerText);
  const isMainMenuQuery = (lowerText === "menu" || lowerText === "/start");
  for (let i = 0; i < cmds.length; i++) {
    const c = cmds[i];
    if (c.status !== "Hoạt động") continue;
    // Tránh câu lệnh mặc định tự tạo của sự kiện ghi đè lệnh "menu" chung của hệ thống
    if (isEventContext && isMainMenuQuery && c.id === "CMD1" && c.keywords.indexOf("menu, hướng dẫn") !== -1) {
      continue;
    }
    const keys = c.keywords.split(",").map(function(k) { return k.trim().toLowerCase(); }).filter(Boolean);
    for (let j = 0; j < keys.length; j++) {
      const k = keys[j];
      const kNorm = normalizeVi(k);
      if (c.matchType === "CHINH_XAC") {
        if (lowerText === k || normInput === kNorm) return c.reply;
      } else {
        if (lowerText.indexOf(k) !== -1 || (kNorm && normInput.indexOf(kNorm) !== -1)) return c.reply;
      }
    }
  }
  return null;
}

function matchBotCommand(lowerText, eventId) {
  const isEvent = !!(eventId && eventId !== "DEFAULT");
  if (isEvent) {
    const evReply = matchCommandsList(getBotCommands(eventId), lowerText, true);
    if (evReply) return evReply;
  }
  return matchCommandsList(getBotCommands("DEFAULT"), lowerText, false);
}

function findLatestOpenRecordAnyContext(chatId) {
  const allRecs = collectAllRecordsForUser(chatId);
  let best = null;
  let bestTs = -1;
  for (let i = 0; i < allRecs.length; i++) {
    const st = allRecs[i].trangThai;
    if (st !== "Hoàn thành" && st !== "Từ chối" && st !== "Đã hủy") {
      const ts = Math.max(_parseVnDateTimeMs(allRecs[i].capNhat), _parseVnDateTimeMs(allRecs[i].thoiGian));
      if (!best || ts >= bestTs) {
        bestTs = ts;
        best = { maHoSo: allRecs[i].maHoSo, eventId: allRecs[i].eventId, trangThai: st };
      }
    }
  }
  return best;
}

function saveBotCommand(cmd, eventId) {
  const ctx = resolveContext(eventId, true);
  const sheet = ctx.ss.getSheetByName(SHEET_CAULENH);
  const data = sheet.getDataRange().getValues();
  const now = Utilities.formatDate(new Date(), "GMT+7", "dd/MM/yyyy HH:mm:ss");

  const keywords = String(cmd.keywords || "").trim();
  const matchType = cmd.matchType === "CHINH_XAC" ? "CHINH_XAC" : "CHUA_TU_KHOA";
  const reply = String(cmd.reply || "").trim();
  const status = cmd.status === "Tạm tắt" ? "Tạm tắt" : "Hoạt động";

  if (!keywords || !reply) {
    throw new Error("Từ khóa và nội dung trả lời không được để trống.");
  }

  if (cmd.id) {
    for (let i = 1; i < data.length; i++) {
      if (String(data[i][0]) === String(cmd.id)) {
        const r = i + 1;
        sheet.getRange(r, 2).setValue(keywords);
        sheet.getRange(r, 3).setValue(matchType);
        sheet.getRange(r, 4).setValue(reply);
        sheet.getRange(r, 5).setValue(status);
        sheet.getRange(r, 6).setValue(now);
        return { ok: true };
      }
    }
  }

  const newId = "CMD" + Date.now();
  sheet.appendRow([newId, keywords, matchType, reply, status, now]);
  return { ok: true, id: newId };
}

function deleteBotCommand(cmdId, eventId) {
  const ctx = resolveContext(eventId, true);
  const sheet = ctx.ss.getSheetByName(SHEET_CAULENH);
  const data = sheet.getDataRange().getValues();
  for (let i = 1; i < data.length; i++) {
    if (String(data[i][0]) === String(cmdId)) {
      sheet.deleteRow(i + 1);
      return { ok: true };
    }
  }
  return { ok: false };
}

function toggleBotCommandStatus(cmdId, eventId) {
  const ctx = resolveContext(eventId, true);
  const sheet = ctx.ss.getSheetByName(SHEET_CAULENH);
  const data = sheet.getDataRange().getValues();
  const now = Utilities.formatDate(new Date(), "GMT+7", "dd/MM/yyyy HH:mm:ss");
  for (let i = 1; i < data.length; i++) {
    if (String(data[i][0]) === String(cmdId)) {
      const cur = String(data[i][4]);
      const next = cur === "Hoạt động" ? "Tạm tắt" : "Hoạt động";
      sheet.getRange(i + 1, 5).setValue(next);
      sheet.getRange(i + 1, 6).setValue(now);
      return { ok: true, status: next };
    }
  }
  return { ok: false };
}

// ================= CÀI ĐẶT CƠ CHẾ TỰ ĐỘNG CỦA BOT =================
function getBotSettings() {
  if (_MEM_CACHE.botSettings) return _MEM_CACHE.botSettings;
  const defaults = {
    autoCreateOnMessage: true,
    autoAckDebounceSec: 60,
    idleTimeoutMin: 120,
    receiptDocUrl: DEFAULT_RECEIPT_DOC_URL,
    welcomeReplyTemplate:
      "Xin chào {ten}! Chi Đoàn 04 - Phường Ba Đình đã tiếp nhận yêu cầu của bạn vào hồ sơ [{maHoSo}].\n" +
      "Bạn có thể nhắn tiếp từng tin hoặc gửi kèm ảnh/tệp tại đây, cán bộ Chi đoàn sẽ kiểm tra và phản hồi qua Zalo.",
    idleReplyTemplate:
      "Chào {ten} đã quay lại! Hồ sơ [{maHoSo}] của bạn hiện đang ở trạng thái: {trangThai}.\n" +
      "Thông tin bạn vừa gửi đã được ghi nhận bổ sung vào hồ sơ, cán bộ Chi đoàn sẽ phản hồi sớm nhất."
  };
  let raw = null;
  try { raw = CacheService.getScriptCache().get("BOT_SETTINGS_V1"); } catch (e) {}
  if (!raw) {
    raw = PropertiesService.getScriptProperties().getProperty("BOT_SETTINGS_JSON");
    if (raw) {
      try { CacheService.getScriptCache().put("BOT_SETTINGS_V1", raw, 120); } catch (e) {}
    }
  }
  if (!raw) {
    _MEM_CACHE.botSettings = defaults;
    return defaults;
  }
  try {
    const merged = Object.assign({}, defaults, JSON.parse(raw));
    if (!merged.receiptDocUrl) merged.receiptDocUrl = DEFAULT_RECEIPT_DOC_URL;
    _MEM_CACHE.botSettings = merged;
    return merged;
  } catch (e) {
    return defaults;
  }
}

function saveBotSettings(settings) {
  const clean = {
    autoCreateOnMessage: !!settings.autoCreateOnMessage,
    autoAckDebounceSec: Math.max(0, Number(settings.autoAckDebounceSec) || 60),
    idleTimeoutMin: Math.max(1, Number(settings.idleTimeoutMin) || 120),
    receiptDocUrl: String(settings.receiptDocUrl || "").trim(),
    welcomeReplyTemplate: String(settings.welcomeReplyTemplate || "").trim(),
    idleReplyTemplate: String(settings.idleReplyTemplate || "").trim()
  };
  PropertiesService.getScriptProperties().setProperty("BOT_SETTINGS_JSON", JSON.stringify(clean));
  invalidateBotSettingsCache();
  return { ok: true };
}

function getUserActivity(chatId) {
  const raw = PropertiesService.getScriptProperties().getProperty("USER_ACT_" + chatId);
  if (!raw) return { lastMsgAt: 0, lastAckAt: 0 };
  try { return JSON.parse(raw); } catch (e) { return { lastMsgAt: 0, lastAckAt: 0 }; }
}

function touchUserActivity(chatId, didSendAck) {
  const cur = getUserActivity(chatId);
  const now = Date.now();
  cur.lastMsgAt = now;
  if (didSendAck) cur.lastAckAt = now;
  PropertiesService.getScriptProperties().setProperty("USER_ACT_" + chatId, JSON.stringify(cur));
}

function getStorageLinks(eventId) {
  const ctx = resolveContext(eventId);
  return {
    sheetUrl: ctx.ss.getUrl(),
    folderUrl: ctx.rootFolder.getUrl(),
    eventName: ctx.eventInfo ? ctx.eventInfo.name : "Hệ thống Chi đoàn chung"
  };
}

function _getShortEventTag(eventId) {
  if (!eventId || eventId === "DEFAULT") return "HS";
  const props = PropertiesService.getScriptProperties();
  const key = "EV_SHORT_TAG_" + eventId;
  let tag = props.getProperty(key);
  if (tag) return tag;

  const evList = getEvents().slice().reverse();
  let maxNum = 0;
  evList.forEach(function(ev) {
    const existingTag = props.getProperty("EV_SHORT_TAG_" + ev.id);
    if (existingTag) {
      const m = existingTag.match(/^SK(\d+)$/);
      if (m) maxNum = Math.max(maxNum, parseInt(m[1], 10));
    }
  });
  for (let i = 0; i < evList.length; i++) {
    const k = "EV_SHORT_TAG_" + evList[i].id;
    if (!props.getProperty(k)) {
      maxNum++;
      const t = "SK" + (maxNum < 10 ? ("0" + maxNum) : String(maxNum));
      props.setProperty(k, t);
      if (evList[i].id === eventId) tag = t;
    }
  }
  if (!tag) {
    maxNum++;
    tag = "SK" + (maxNum < 10 ? ("0" + maxNum) : String(maxNum));
    props.setProperty(key, tag);
  }
  return tag;
}

function saveRecordToSheet(chatId, content, eventId) {
  return withScriptLock(function() {
    const ctx = resolveContext(eventId, true);
    const evKey = ctx.eventInfo ? ctx.eventInfo.id : "DEFAULT";
    const sheetHS = ctx.ss.getSheetByName(SHEET_HOSO);
    const sheetTD = ctx.ss.getSheetByName(SHEET_TRAODOI);
    const nowObj = new Date();
    const now = _fmtDateFastGmt7(nowObj, true);

    const shortPrefix = ctx.eventInfo ? _getShortEventTag(evKey) : "HS";
    const props = PropertiesService.getScriptProperties();
    const seqKey = "REC_SEQ_" + evKey;
    let nextNum = parseInt(props.getProperty(seqKey) || "0", 10) || 0;

    const existingLast = sheetHS.getLastRow();
    const existingSet = {};
    if (existingLast > 1) {
      const col1 = sheetHS.getRange(2, 1, existingLast - 1, 1).getValues();
      const seqRx = new RegExp("^" + shortPrefix + "-(\\d+)$");
      for (let r = 0; r < col1.length; r++) {
        const val = String(col1[r][0] || "").trim();
        if (!val) continue;
        existingSet[val] = true;
        const ms = val.match(seqRx);
        if (ms) nextNum = Math.max(nextNum, parseInt(ms[1], 10));
      }
    }
    nextNum++;
    const pad4 = function(n) {
      return n < 10 ? "000" + n : (n < 100 ? "00" + n : (n < 1000 ? "0" + n : String(n)));
    };
    let maHoSo = shortPrefix + "-" + pad4(nextNum);
    while (existingSet[maHoSo]) {
      nextNum++;
      maHoSo = shortPrefix + "-" + pad4(nextNum);
    }
    props.setProperty(seqKey, String(nextNum));

    const lastRow = existingLast + 1;
    sheetHS.getRange(lastRow, 1, 1, 7).setValues([[maHoSo, now, String(chatId), content, "Chờ xử lý", "", now]]);
    sheetHS.getRange(lastRow, 2).setNumberFormat("@");
    sheetHS.getRange(lastRow, 7).setNumberFormat("@");
    const lastTdRow = sheetTD.getLastRow() + 1;
    sheetTD.getRange(lastTdRow, 1, 1, 4).setValues([[maHoSo, now, "Người dân / Đoàn viên (Zalo)", content]]);
    sheetTD.getRange(lastTdRow, 2).setNumberFormat("@");
    clearLastAdminContactRecord(chatId);
    _bumpEventDataVersion(eventId);
    return maHoSo;
  });
}

function findLatestRecordByChatId(chatId, eventId) {
  const ctx = resolveContext(eventId, true);
  const sheet = ctx.ss.getSheetByName(SHEET_HOSO);
  const lastRow = sheet.getLastRow();
  if (lastRow <= 1) return null;
  const cols = sheet.getRange(2, 1, lastRow - 1, 3).getValues();
  const target = String(chatId);
  for (let i = cols.length - 1; i >= 0; i--) {
    if (String(cols[i][2]) === target) {
      return String(cols[i][0]);
    }
  }
  return null;
}

function findOpenRecordByChatId(chatId, eventId) {
  const rec = findOpenRecordDetailByChatId(chatId, eventId);
  return rec ? rec.maHoSo : null;
}

function findOpenRecordDetailByChatId(chatId, eventId) {
  const ctx = resolveContext(eventId, true);
  const sheet = ctx.ss.getSheetByName(SHEET_HOSO);
  const lastRow = sheet.getLastRow();
  if (lastRow <= 1) return null;
  const cols = sheet.getRange(2, 1, lastRow - 1, 5).getValues();
  const target = String(chatId);
  for (let i = cols.length - 1; i >= 0; i--) {
    const st = String(cols[i][4]);
    if (String(cols[i][2]) === target && st !== "Hoàn thành" && st !== "Từ chối" && st !== "Đã hủy") {
      return {
        maHoSo: String(cols[i][0]),
        trangThai: st
      };
    }
  }
  return null;
}

function appendChatLog(maHoSo, sender, content, eventId) {
  withScriptLock(function() {
    const ctx = resolveContext(eventId, true);
    const sheetTD = ctx.ss.getSheetByName(SHEET_TRAODOI);
    const now = _fmtDateFastGmt7(new Date(), true);
    const nextRow = sheetTD.getLastRow() + 1;
    sheetTD.getRange(nextRow, 1, 1, 4).setValues([[maHoSo, now, sender, content]]);
    sheetTD.getRange(nextRow, 2).setNumberFormat("@");
    _bumpEventDataVersion(eventId);
  });
}

// ================= CACHE PHIÊN BẢN DỮ LIỆU & CHỈ MỤC TÌM KIẾM =================
function _eventVersionKey(eventId) {
  return "EV_DATA_VER_" + (eventId || "DEFAULT");
}

function _searchIdxCacheKey(eventId) {
  return "SEARCH_IDX_V1_" + (eventId || "DEFAULT");
}

function _filesCacheKey(maHoSo, eventId) {
  return "REC_FILES_V1_" + (eventId || "DEFAULT") + "_" + String(maHoSo || "");
}

function _getEventDataVersion(eventId) {
  try {
    return CacheService.getScriptCache().get(_eventVersionKey(eventId)) || "";
  } catch (e) {
    return "";
  }
}

function _ensureEventDataVersion(eventId) {
  const key = _eventVersionKey(eventId);
  try {
    const cache = CacheService.getScriptCache();
    let v = cache.get(key);
    if (!v) {
      v = String(Date.now());
      cache.put(key, v, 21600);
    }
    return v;
  } catch (e) {
    return String(Date.now());
  }
}

function _bumpEventDataVersion(eventId) {
  const ev = eventId || "DEFAULT";
  const v = String(Date.now()) + "_" + Math.floor(Math.random() * 1000);
  try {
    const cache = CacheService.getScriptCache();
    cache.put(_eventVersionKey(ev), v, 21600);
    cache.remove(_searchIdxCacheKey(ev));
  } catch (e) {}
  return v;
}

function _invalidateRecordFilesCache(maHoSo, eventId) {
  if (!maHoSo) return;
  try {
    CacheService.getScriptCache().remove(_filesCacheKey(maHoSo, eventId));
  } catch (e) {}
}

// ================= API CHO WEB APP =================
function getInitialAdminBootstrap(eventId) {
  const ev = String(eventId || "DEFAULT").trim() || "DEFAULT";
  const events = getEvents();
  const ver = _ensureEventDataVersion(ev);
  const records = getRecords(ev);
  return {
    eventId: ev,
    events: events,
    version: ver,
    records: records
  };
}

function getRecordsIfChanged(eventId, clientVersion) {
  const ev = String(eventId || "DEFAULT").trim() || "DEFAULT";
  const curVer = _getEventDataVersion(ev);
  if (clientVersion && curVer && String(clientVersion) === curVer) {
    return { unchanged: true, version: curVer };
  }
  const newVer = curVer || _ensureEventDataVersion(ev);
  return {
    unchanged: false,
    version: newVer,
    records: getRecords(ev)
  };
}

function getRecordsWithMeta(eventId) {
  const ev = String(eventId || "DEFAULT").trim() || "DEFAULT";
  const ver = _ensureEventDataVersion(ev);
  return {
    version: ver,
    records: getRecords(ev)
  };
}
function getRecords(eventId) {
  const ev = String(eventId || "DEFAULT").trim() || "DEFAULT";
  const ver = _ensureEventDataVersion(ev);
  const recCacheKey = "REC_LIST_V1_" + ev + "_" + ver;
  try {
    const cached = _getLargeCache(recCacheKey);
    if (cached) return JSON.parse(cached);
  } catch (ce) {}

  const ctx = resolveContext(ev, true);
  const sheetHS = ctx.ss.getSheetByName(SHEET_HOSO);
  const lastRowHS = sheetHS.getLastRow();
  if (lastRowHS <= 1) return [];

  const totalColsHS = Math.max(7, sheetHS.getLastColumn());
  const data = sheetHS.getRange(2, 1, lastRowHS - 1, totalColsHS).getValues();

  const sheetTD = ctx.ss.getSheetByName(SHEET_TRAODOI);
  const lastRowTD = sheetTD.getLastRow();
  const lastSenderMap = {};
  const msgCountMap = {};
  if (lastRowTD > 1) {
    const dataTD = sheetTD.getRange(2, 1, lastRowTD - 1, 3).getValues();
    for (let j = 0; j < dataTD.length; j++) {
      const ma = String(dataTD[j][0]);
      lastSenderMap[ma] = String(dataTD[j][2]);
      msgCountMap[ma] = (msgCountMap[ma] || 0) + 1;
    }
  }

  const records = new Array(data.length);
  let outIdx = 0;
  for (let i = data.length - 1; i >= 0; i--) {
    const row = data[i];
    const maHS = String(row[0]);
    const trangThai = String(row[4] || "");
    const lastSender = lastSenderMap[maHS] || "";
    const unanswered = trangThai !== "Hoàn thành" && trangThai !== "Từ chối" && trangThai !== "Đã hủy" && lastSender.indexOf("Ban Chấp hành") === -1;

    let extraText = "";
    if (totalColsHS > 7) {
      const extras = [];
      for (let c = 7; c < totalColsHS; c++) {
        if (row[c] !== null && row[c] !== undefined && row[c] !== "") {
          extras.push(formatCellDisplay(row[c]));
        }
      }
      if (extras.length > 0) extraText = extras.join(" | ");
    }

    records[outIdx++] = {
      rowIndex: i + 2,
      maHoSo: maHS,
      thoiGian: formatDateTimeDisplay(row[1]),
      chatId: String(row[2] || ""),
      noiDung: String(row[3] || ""),
      trangThai: trangThai,
      phanHoi: String(row[5] || ""),
      capNhat: formatDateTimeDisplay(row[6]),
      extraText: extraText,
      unanswered: unanswered,
      lastSender: lastSender,
      msgCount: msgCountMap[maHS] || 0
    };
  }
  try {
    _putLargeCache(recCacheKey, JSON.stringify(records), 300);
  } catch (ce2) {}
  return records;
}

function _matchEventIdByRootFolderId(rootFolderId) {
  if (!rootFolderId) return "";
  const defaultRootId = PropertiesService.getScriptProperties().getProperty("DRIVE_FOLDER_ID");
  if (defaultRootId && rootFolderId === defaultRootId) return "DEFAULT";
  const evs = getEvents();
  for (let i = 0; i < evs.length; i++) {
    if (evs[i].folderId === rootFolderId) return evs[i].id;
  }
  return "";
}

function _lookupExactRecordByCode(maHoSo, preferredEventId, matchHint) {
  const ma = String(maHoSo || "").trim();
  if (!ma) return null;

  const contexts = [];
  const added = {};
  const addCtx = function(id, name) {
    if (!id || added[id]) return;
    added[id] = true;
    contexts.push({ id: id, name: name });
  };

  if (preferredEventId) {
    if (preferredEventId === "DEFAULT") {
      addCtx("DEFAULT", "Kênh chung Chi Đoàn 04");
    } else {
      const ev = findEventById(preferredEventId);
      if (ev) addCtx(ev.id, ev.name);
    }
  }
  addCtx("DEFAULT", "Kênh chung Chi Đoàn 04");
  const evs = getEvents();
  for (let e = 0; e < evs.length; e++) {
    addCtx(evs[e].id, evs[e].name);
  }

  const maLower = ma.toLowerCase();
  for (let ci = 0; ci < contexts.length; ci++) {
    const ctxInfo = contexts[ci];
    try {
      const ctx = resolveContext(ctxInfo.id, true);
      const sheetHS = ctx.ss.getSheetByName(SHEET_HOSO);
      const lastRow = sheetHS.getLastRow();
      if (lastRow <= 1) continue;
      const rows = sheetHS.getRange(2, 1, lastRow - 1, 6).getValues();
      for (let i = rows.length - 1; i >= 0; i--) {
        if (String(rows[i][0] || "").trim().toLowerCase() === maLower) {
          return {
            eventId: ctxInfo.id,
            eventName: ctxInfo.name,
            maHoSo: String(rows[i][0] || "").trim(),
            thoiGian: formatDateTimeDisplay(rows[i][1]),
            trangThai: String(rows[i][4] || ""),
            noiDung: String(rows[i][3] || ""),
            matchHint: matchHint || "Nhận diện mã hồ sơ",
            exactAutoOpen: true
          };
        }
      }
    } catch (err) {}
  }
  return null;
}

function resolveSmartRecordSearch(rawQuery) {
  const raw = String(rawQuery || "").trim();
  if (!raw) return null;

  const looksLikeLinkOrQr = /(https?:\/\/|is\.gd\/|v\.gd\/|tinyurl\.com\/|drive\.google\.com|script\.google\.com|[?&]ma=|#\/ho-so\/)/i.test(raw);
  const candidates = [raw];
  if (/(?:is\.gd|v\.gd)\/[a-zA-Z0-9_-]+/i.test(raw)) {
    const resolved = resolveIsGdUrl(raw);
    if (resolved && resolved !== raw) candidates.unshift(resolved);
  }

  for (let c = 0; c < candidates.length; c++) {
    const s = String(candidates[c] || "").trim();
    if (!s) continue;
    let decoded = s;
    try { decoded = decodeURIComponent(s); } catch (de) {}

    let evHint = "";
    const evParam = s.match(/[?&]event=([^&#]+)/i);
    if (evParam) {
      try { evHint = decodeURIComponent(evParam[1]); } catch (ee) { evHint = evParam[1]; }
    }

    const maParam = s.match(/[?&]ma=([^&#]+)/i) || s.match(/#\/ho-so\/([^&#/?]+)/i);
    if (maParam) {
      let maFromUrl = maParam[1];
      try { maFromUrl = decodeURIComponent(maFromUrl); } catch (me) {}
      const hitParam = _lookupExactRecordByCode(maFromUrl, evHint, "Nhận diện từ liên kết / QR");
      if (hitParam) return hitParam;
    }

    const codeMatch = decoded.match(/\b(SK\d+(?:-\d+)+|HS-\d+(?:-\d+)?)\b/i);
    if (codeMatch) {
      const hitCode = _lookupExactRecordByCode(codeMatch[1], evHint, looksLikeLinkOrQr ? "Nhận diện từ liên kết / QR" : "Khớp chính xác mã hồ sơ");
      if (hitCode) return hitCode;
    }

    const folderMatch = s.match(/\/folders\/([a-zA-Z0-9_-]{10,})/i);
    if (folderMatch) {
      try {
        let fld = DriveApp.getFolderById(folderMatch[1]);
        if (fld) {
          let fName = fld.getName();
          if (fName === "CanBo" || fName === "NguoiDan") {
            const p1 = fld.getParents();
            if (p1.hasNext()) {
              fld = p1.next();
              fName = fld.getName();
            }
          }
          let prefEv = evHint;
          const pRoot = fld.getParents();
          if (pRoot.hasNext()) {
            prefEv = _matchEventIdByRootFolderId(pRoot.next().getId()) || prefEv;
          }
          const hitFld = _lookupExactRecordByCode(fName, prefEv, "Nhận diện từ thư mục Drive / QR");
          if (hitFld) return hitFld;
        }
      } catch (fe) {}
    }

    const fileMatch = s.match(/\/file\/d\/([a-zA-Z0-9_-]{10,})/i) || s.match(/[?&](?:id|f)=([a-zA-Z0-9_-]{10,})/i);
    if (fileMatch) {
      try {
        const f = DriveApp.getFileById(fileMatch[1]);
        if (f) {
          const fname = String(f.getName() || "");
          let maFromFile = "";
          const gm = fname.match(/^GiayTiepNhan_(.+?)(?:\.pdf)?$/i);
          if (gm) maFromFile = gm[1];

          let prefEv2 = evHint;
          const parents1 = f.getParents();
          if (parents1.hasNext()) {
            let pFolder = parents1.next();
            const pName = pFolder.getName();
            if (pName === "CanBo" || pName === "NguoiDan") {
              const parents2 = pFolder.getParents();
              if (parents2.hasNext()) {
                pFolder = parents2.next();
              }
            }
            if (!maFromFile) maFromFile = pFolder.getName();
            const parents3 = pFolder.getParents();
            if (parents3.hasNext()) {
              prefEv2 = _matchEventIdByRootFolderId(parents3.next().getId()) || prefEv2;
            }
          }

          if (maFromFile) {
            const hitFile = _lookupExactRecordByCode(maFromFile, prefEv2, "Nhận diện từ tệp Drive / QR");
            if (hitFile) return hitFile;
          }
        }
      } catch (fle) {}
    }
  }

  return null;
}

function globalSearchRecords(query) {
  const smartHit = resolveSmartRecordSearch(query);
  if (smartHit) return [smartHit];

  const normQ = normalizeVi(query);
  if (!normQ || normQ.length < 1) return [];
  const tokens = normQ.split(" ").filter(Boolean);

  const contexts = [{ id: "DEFAULT", name: "Kênh chung Chi Đoàn 04" }];
  const evs = getEvents();
  for (let e = 0; e < evs.length; e++) {
    contexts.push({ id: evs[e].id, name: evs[e].name });
  }

  const results = [];
  const MAX_RESULTS = 30;

  for (let ci = 0; ci < contexts.length && results.length < MAX_RESULTS; ci++) {
    const ctxInfo = contexts[ci];
    try {
      const idxKey = _searchIdxCacheKey(ctxInfo.id);
      let cachedIdxList = null;
      try {
        const rawIdx = CacheService.getScriptCache().get(idxKey);
        if (rawIdx) cachedIdxList = JSON.parse(rawIdx);
      } catch (ce) {}

      if (Array.isArray(cachedIdxList)) {
        for (let k = 0; k < cachedIdxList.length && results.length < MAX_RESULTS; k++) {
          const item = cachedIdxList[k];
          let allMatch = true;
          for (let t = 0; t < tokens.length; t++) {
            if (item.h.indexOf(tokens[t]) === -1) {
              allMatch = false;
              break;
            }
          }
          if (!allMatch) continue;
          let matchHint = item.nd;
          if (item.pairs && item.pairs.length > 0) {
            for (let fp = 0; fp < item.pairs.length; fp++) {
              if (item.pairs[fp].vn.indexOf(tokens[0]) !== -1) {
                matchHint = item.pairs[fp].l + ": " + item.pairs[fp].v;
                break;
              }
            }
          }
          results.push({
            eventId: ctxInfo.id,
            eventName: ctxInfo.name,
            maHoSo: item.m,
            thoiGian: item.tg,
            trangThai: item.tt,
            noiDung: item.nd,
            matchHint: matchHint
          });
        }
        continue;
      }

      const ctx = resolveContext(ctxInfo.id, true);
      const sheetHS = ctx.ss.getSheetByName(SHEET_HOSO);
      const lastRow = sheetHS.getLastRow();
      const lastCol = sheetHS.getLastColumn();
      if (lastRow <= 1 || lastCol === 0) continue;

      const data = sheetHS.getRange(1, 1, lastRow, lastCol).getValues();
      const headers = data[0].map(function(h) { return String(h).trim(); });
      const idxBuild = [];

      for (let i = data.length - 1; i >= 1; i--) {
        const row = data[i];
        const maHS = String(row[0] || "");
        const thoiGian = formatDateTimeDisplay(row[1]);
        const chatId = String(row[2] || "");
        const noiDung = String(row[3] || "");
        const trangThai = String(row[4] || "");
        const phanHoi = String(row[5] || "");

        const fieldPairs = [];
        const compactPairs = [];
        const rawParts = [maHS, thoiGian, chatId, noiDung, trangThai, phanHoi];
        for (let c = 7; c < headers.length; c++) {
          if (row[c] !== null && row[c] !== undefined && row[c] !== "") {
            const val = formatCellDisplay(row[c]);
            rawParts.push(val);
            if (headers[c]) {
              fieldPairs.push({ label: headers[c], value: val });
              if (val.length <= 140) compactPairs.push({ l: headers[c], v: val, vn: normalizeVi(val) });
            }
          }
        }

        const haystack = normalizeVi(rawParts.join(" "));
        if (idxBuild.length < 1500) {
          idxBuild.push({
            m: maHS,
            tg: thoiGian,
            tt: trangThai,
            nd: noiDung.substring(0, 180),
            h: haystack,
            pairs: compactPairs.slice(0, 12)
          });
        }

        if (results.length >= MAX_RESULTS) continue;
        let allMatch = true;
        for (let t = 0; t < tokens.length; t++) {
          if (haystack.indexOf(tokens[t]) === -1) {
            allMatch = false;
            break;
          }
        }
        if (!allMatch) continue;

        let matchHint = "";
        for (let fp = 0; fp < fieldPairs.length; fp++) {
          const valNorm = normalizeVi(fieldPairs[fp].value);
          if (valNorm.indexOf(tokens[0]) !== -1) {
            matchHint = fieldPairs[fp].label + ": " + fieldPairs[fp].value;
            break;
          }
        }
        if (!matchHint) {
          if (normalizeVi(chatId).indexOf(tokens[0]) !== -1) {
            matchHint = "Chat ID: " + chatId;
          } else if (normalizeVi(phanHoi).indexOf(tokens[0]) !== -1) {
            matchHint = "Phản hồi: " + phanHoi;
          } else {
            matchHint = noiDung;
          }
        }

        results.push({
          eventId: ctxInfo.id,
          eventName: ctxInfo.name,
          maHoSo: maHS,
          thoiGian: thoiGian,
          trangThai: trangThai,
          noiDung: noiDung,
          matchHint: matchHint
        });
      }

      try {
        const serializedIdx = JSON.stringify(idxBuild);
        if (serializedIdx.length < 90000) {
          CacheService.getScriptCache().put(idxKey, serializedIdx, 180);
        }
      } catch (ce2) {}
    } catch (err) {}
  }

  const rawTrim = String(query || "").trim().toLowerCase();
  if (results.length === 1 && rawTrim.length >= 8 && String(results[0].maHoSo || "").trim().toLowerCase() === rawTrim) {
    results[0].exactAutoOpen = true;
  }
  return results;
}

function extractRecordExtraFields(headers, rowVals, eventInfo) {
  const extraFields = [];
  const activeFields = (eventInfo && Array.isArray(eventInfo.fields)) ? eventInfo.fields : [];

  if (activeFields.length > 0) {
    const usedColIndices = {};
    const normCore = function(s) {
      return normalizeVi(String(s || "").replace(/\([^)]*\)/g, " ")).replace(/\s+/g, " ").trim();
    };

    activeFields.forEach(function(fn) {
      const cleanFn = String(fn || "").trim();
      if (!cleanFn) return;
      let colIdx = headers.indexOf(cleanFn);
      let val = (colIdx >= 7) ? formatCellDisplay(rowVals[colIdx]) : "";
      if (colIdx >= 7) usedColIndices[colIdx] = true;

      // Nếu cột hiện hành trống (hoặc mới đổi tên nhẹ), tự ghép từ cột cũ cùng nghĩa đang có dữ liệu để tránh "trên trống, dưới có"
      if (!String(val || "").trim()) {
        const targetNorm = normalizeVi(cleanFn);
        const targetCore = normCore(cleanFn);
        for (let c = 7; c < headers.length; c++) {
          if (usedColIndices[c] || !headers[c]) continue;
          const legVal = formatCellDisplay(rowVals[c]);
          if (!String(legVal || "").trim()) continue;
          const hNorm = normalizeVi(headers[c]);
          const hCore = normCore(headers[c]);
          if (hNorm === targetNorm || (targetCore && hCore && hCore === targetCore)) {
            val = legVal;
            usedColIndices[c] = true;
            break;
          }
        }
      }

      extraFields.push({ label: cleanFn, value: val });
    });

    // Chỉ giữ thêm cột cũ ngoài danh sách trường hiện tại nếu dòng này thực sự có dữ liệu (tránh hiện cột bỏ trống cũ)
    for (let c = 7; c < headers.length; c++) {
      if (usedColIndices[c] || !headers[c]) continue;
      const legacyVal = formatCellDisplay(rowVals[c]);
      if (String(legacyVal || "").trim()) {
        extraFields.push({ label: headers[c], value: legacyVal });
      }
    }
    return extraFields;
  }

  for (let c = 7; c < headers.length; c++) {
    if (headers[c]) {
      extraFields.push({ label: headers[c], value: formatCellDisplay(rowVals[c]) });
    }
  }
  return extraFields;
}

function getRecordDetail(maHoSo, eventId) {
  const ctx = resolveContext(eventId, true);
  const dataHS = ctx.ss.getSheetByName(SHEET_HOSO).getDataRange().getValues();
  const headers = dataHS[0].map(function(h) { return String(h).trim(); });
  let record = null;

  for (let i = 1; i < dataHS.length; i++) {
    if (String(dataHS[i][0]) === String(maHoSo)) {
      const extraFields = extractRecordExtraFields(headers, dataHS[i], ctx.eventInfo);
      record = {
        rowIndex: i + 1,
        maHoSo: String(dataHS[i][0]),
        thoiGian: formatDateTimeDisplay(dataHS[i][1]),
        chatId: String(dataHS[i][2]),
        noiDung: String(dataHS[i][3]),
        trangThai: String(dataHS[i][4]),
        phanHoi: String(dataHS[i][5]),
        capNhat: formatDateTimeDisplay(dataHS[i][6]),
        extraFields: extraFields
      };
      break;
    }
  }

  if (!record) return null;

  const dataTD = ctx.ss.getSheetByName(SHEET_TRAODOI).getDataRange().getValues();
  const logs = [];
  for (let i = 1; i < dataTD.length; i++) {
    if (String(dataTD[i][0]) === String(maHoSo)) {
      logs.push({
        thoiGian: formatDateTimeDisplay(dataTD[i][1]),
        nguoiGui: String(dataTD[i][2]),
        noiDung: String(dataTD[i][3])
      });
    }
  }

  record.logs = logs;
  record.ghiChuCanBo = getAdminNote(maHoSo, eventId);
  const rawSig = getRecordSignature(maHoSo, eventId);
  if (rawSig) {
    rawSig.font = getEventSignatureFont(eventId);
    rawSig.strokeText = rawSig.strokeText || _buildHandwrittenStrokeText(rawSig.name);
    if (rawSig.mode === "DRAW" && rawSig.drawFileId) {
      rawSig.drawThumbUrl = "https://drive.google.com/thumbnail?id=" + rawSig.drawFileId + "&sz=w600";
    }
  }
  record.signature = rawSig;
  record.eventId = (ctx.eventInfo && ctx.eventInfo.id) ? String(ctx.eventInfo.id) : String(eventId || "DEFAULT");
  record.enablePayment = !!(ctx.eventInfo && ctx.eventInfo.qrConfig && ctx.eventInfo.qrConfig.enablePayment);
  try {
    record.payment = (record.enablePayment && typeof getSepayLatestPaymentForRecord === "function")
      ? getSepayLatestPaymentForRecord(record.maHoSo, record.eventId)
      : null;
  } catch (payDetailErr) {
    record.payment = null;
  }
  return record;
}

function updateRecordFieldsFromWeb(maHoSo, eventId, fieldUpdates, noiDungOverride) {
  if (!maHoSo) throw new Error("Thiếu mã hồ sơ.");
  const ctx = resolveContext(eventId, true);
  const sheetHS = ctx.ss.getSheetByName(SHEET_HOSO);
  const sheetTD = ctx.ss.getSheetByName(SHEET_TRAODOI);
  const now = _fmtDateFastGmt7(new Date(), true);

  return withScriptLock(function() {
    const lastRow = sheetHS.getLastRow();
    const lastCol = Math.max(7, sheetHS.getLastColumn());
    if (lastRow <= 1) throw new Error("Không tìm thấy hồ sơ [" + maHoSo + "].");

    const dataHS = sheetHS.getRange(1, 1, lastRow, lastCol).getValues();
    let headers = dataHS[0].map(function(h) { return String(h || "").trim(); });
    let targetRow = -1;
    let rowVals = null;
    for (let i = 1; i < dataHS.length; i++) {
      if (String(dataHS[i][0]) === String(maHoSo)) {
        targetRow = i + 1;
        rowVals = dataHS[i].slice();
        break;
      }
    }
    if (targetRow === -1) throw new Error("Không tìm thấy hồ sơ [" + maHoSo + "].");

    const changes = [];
    const normCore = function(s) {
      return normalizeVi(String(s || "").replace(/\([^)]*\)/g, " ")).replace(/\s+/g, " ").trim();
    };

    if (Array.isArray(fieldUpdates) && fieldUpdates.length > 0) {
      fieldUpdates.forEach(function(item) {
        const label = String((item && item.label) || "").trim();
        if (!label) return;
        const newVal = String(item.value !== undefined && item.value !== null ? item.value : "").trim();

        let colIdx = headers.indexOf(label);
        if (colIdx < 7) {
          const tNorm = normalizeVi(label);
          const tCore = normCore(label);
          for (let c = 7; c < headers.length; c++) {
            if (!headers[c]) continue;
            if (normalizeVi(headers[c]) === tNorm || (tCore && normCore(headers[c]) === tCore)) {
              colIdx = c;
              break;
            }
          }
        }
        if (colIdx < 7) {
          colIdx = headers.length;
          headers.push(label);
          rowVals.push("");
          sheetHS.getRange(1, colIdx + 1).setValue(label).setFontWeight("bold").setBackground("#f0f0f0");
        }

        const oldVal = formatCellDisplay(rowVals[colIdx]);
        if (oldVal !== newVal) {
          const cell = sheetHS.getRange(targetRow, colIdx + 1);
          if (/^(0\d+|\d{1,2}\/\d{1,2}\/\d{2,4}|\+?\d[\d\s\-]{5,})$/.test(newVal) || newVal === "") {
            cell.setNumberFormat("@").setValue(newVal);
          } else {
            cell.setValue(newVal);
          }
          rowVals[colIdx] = newVal;
          changes.push(label + ": [" + (oldVal || "trống") + "] → [" + (newVal || "trống") + "]");
        }

        if (!newVal && ctx.eventInfo && Array.isArray(ctx.eventInfo.fields)) {
          const tNorm2 = normalizeVi(label);
          const tCore2 = normCore(label);
          for (let c = 7; c < headers.length; c++) {
            if (c === colIdx || !headers[c]) continue;
            if (ctx.eventInfo.fields.indexOf(headers[c]) !== -1) continue;
            if (normalizeVi(headers[c]) === tNorm2 || (tCore2 && normCore(headers[c]) === tCore2)) {
              if (formatCellDisplay(rowVals[c])) {
                sheetHS.getRange(targetRow, c + 1).setValue("");
                rowVals[c] = "";
              }
            }
          }
        }
      });

      const existingSummary = String(rowVals[3] || "");
      let displayPrefix = "";
      if (existingSummary.indexOf("|") !== -1) {
        const firstSeg = existingSummary.split("|")[0].trim();
        if (firstSeg && firstSeg.indexOf(":") === -1) displayPrefix = firstSeg;
      }
      const summaryFields = (ctx.eventInfo && Array.isArray(ctx.eventInfo.fields) && ctx.eventInfo.fields.length > 0)
        ? ctx.eventInfo.fields
        : headers.slice(7).filter(Boolean);
      updateHoSoSummary(sheetHS, targetRow, headers, summaryFields, displayPrefix);
    }

    if (typeof noiDungOverride === "string") {
      const cleanNoiDung = noiDungOverride.trim();
      const oldNoiDung = String(rowVals[3] || "").trim();
      if (cleanNoiDung && cleanNoiDung !== oldNoiDung) {
        sheetHS.getRange(targetRow, 4).setValue(cleanNoiDung);
        changes.push("Nội dung hồ sơ đã được cập nhật");
      }
    }

    sheetHS.getRange(targetRow, 7).setValue(now);
    _bumpEventDataVersion(eventId);

    if (changes.length > 0 && sheetTD) {
      sheetTD.appendRow([
        String(maHoSo),
        now,
        "Ban Chấp hành (Chỉnh sửa hồ sơ)",
        "[Cập nhật thông tin hồ sơ]\n" + changes.join("\n")
      ]);
    }

    const updatedRow = sheetHS.getRange(targetRow, 1, 1, Math.max(7, headers.length)).getValues()[0];
    return {
      ok: true,
      changedCount: changes.length,
      noiDung: String(updatedRow[3] || ""),
      capNhat: formatDateTimeDisplay(updatedRow[6]),
      extraFields: extractRecordExtraFields(headers, updatedRow, ctx.eventInfo)
    };
  });
}

function getAdminNote(maHoSo, eventId) {
  const key = "NOTE_" + (eventId || "DEFAULT") + "_" + maHoSo;
  return PropertiesService.getScriptProperties().getProperty(key) || "";
}

function saveAdminNote(maHoSo, eventId, noteText) {
  const key = "NOTE_" + (eventId || "DEFAULT") + "_" + maHoSo;
  const clean = String(noteText || "").trim();
  const props = PropertiesService.getScriptProperties();
  if (clean) {
    props.setProperty(key, clean);
  } else {
    props.deleteProperty(key);
  }
}

// ================= BẢNG DỮ LIỆU SHEET & GỬI ZALO HÀNG LOẠT TỐC ĐỘ CAO =================
function getSheetTableData(eventId) {
  const ev = String(eventId || "DEFAULT").trim() || "DEFAULT";
  const ver = _ensureEventDataVersion(ev);
  const tblCacheKey = "TBL_DATA_V1_" + ev + "_" + ver;
  try {
    const cachedTbl = CacheService.getScriptCache().get(tblCacheKey);
    if (cachedTbl) return JSON.parse(cachedTbl);
  } catch (ce) {}

  const ctx = resolveContext(ev, true);
  const sheet = ctx.ss.getSheetByName(SHEET_HOSO);
  const lastRow = sheet.getLastRow();
  const lastCol = sheet.getLastColumn();
  if (lastRow === 0 || lastCol === 0) {
    return { eventName: ctx.eventInfo ? ctx.eventInfo.name : "Kênh chung Chi Đoàn 04", headers: [], rows: [] };
  }

  const data = sheet.getRange(1, 1, lastRow, lastCol).getValues();
  const rawHeaders = data[0].map(function(h) { return String(h).trim(); });

  // Sắp xếp lại cột: 7 cột gốc + các trường hiện hành của sự kiện + các cột cũ có dữ liệu
  const colIndices = [];
  const addedIdx = {};
  for (let b = 0; b < Math.min(7, rawHeaders.length); b++) {
    colIndices.push(b);
    addedIdx[b] = true;
  }
  if (ctx.eventInfo && Array.isArray(ctx.eventInfo.fields)) {
    ctx.eventInfo.fields.forEach(function(fn) {
      const idx = rawHeaders.indexOf(String(fn || "").trim());
      if (idx >= 7 && !addedIdx[idx]) {
        colIndices.push(idx);
        addedIdx[idx] = true;
      }
    });
  }
  for (let c = 7; c < rawHeaders.length; c++) {
    if (addedIdx[c] || !rawHeaders[c]) continue;
    let hasData = !(ctx.eventInfo && Array.isArray(ctx.eventInfo.fields) && ctx.eventInfo.fields.length > 0);
    if (!hasData) {
      for (let r = 1; r < data.length; r++) {
        if (data[r][c] !== null && data[r][c] !== undefined && String(data[r][c]).trim() !== "") {
          hasData = true;
          break;
        }
      }
    }
    if (hasData) {
      colIndices.push(c);
      addedIdx[c] = true;
    }
  }

  const headers = colIndices.map(function(idx) { return rawHeaders[idx]; });
  const rowCount = data.length - 1;
  const rows = new Array(rowCount);
  let outIdx = 0;
  for (let i = data.length - 1; i >= 1; i--) {
    const src = data[i];
    const rowObj = new Array(colIndices.length);
    for (let k = 0; k < colIndices.length; k++) {
      const cIdx = colIndices[k];
      if (cIdx === 1 || cIdx === 6) {
        rowObj[k] = formatDateTimeDisplay(src[cIdx]);
      } else {
        rowObj[k] = formatCellDisplay(src[cIdx]);
      }
    }
    rows[outIdx++] = rowObj;
  }

  const outTbl = {
    eventName: ctx.eventInfo ? ctx.eventInfo.name : "Kênh chung Chi Đoàn 04",
    headers: headers,
    rows: rows
  };
  try {
    const rawTbl = JSON.stringify(outTbl);
    if (rawTbl.length < 90000) CacheService.getScriptCache().put(tblCacheKey, rawTbl, 300);
  } catch (ce2) {}
  return outTbl;
}

function sendBulkZaloBatch(eventId, itemsBatch, messageTpl, imageUrl) {
  if (!itemsBatch || itemsBatch.length === 0) return { okCount: 0, failCount: 0 };

  const ctx = resolveContext(eventId, true);
  const sheetTD = ctx.ss.getSheetByName(SHEET_TRAODOI);
  const sheetHS = ctx.ss.getSheetByName(SHEET_HOSO);
  const lastColHS = Math.max(7, sheetHS.getLastColumn());
  const headers = sheetHS.getRange(1, 1, 1, lastColHS).getValues()[0].map(function(h) { return String(h).trim(); });
  const now = _fmtDateFastGmt7(new Date(), true);

  let finalPhotoUrl = String(imageUrl || "").trim();
  if (finalPhotoUrl) {
    const dm = finalPhotoUrl.match(/https:\/\/drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]+)/);
    if (dm) finalPhotoUrl = "https://drive.google.com/uc?export=view&id=" + dm[1];
  }

  const endpoint = finalPhotoUrl ? (getBaseUrl() + "/sendPhoto") : (getBaseUrl() + "/sendMessage");
  const requests = [];
  const texts = [];

  for (let i = 0; i < itemsBatch.length; i++) {
    const item = itemsBatch[i];
    let msg = String(messageTpl || "")
      .replace(/\{maHoSo\}/g, item.maHoSo || "")
      .replace(/\{trangThai\}/g, item.trangThai || "")
      .replace(/\{thoiGian\}/g, (item.row && item.row[1]) ? String(item.row[1]) : "");

    if (item.row && headers.length > 0) {
      for (let c = 7; c < headers.length; c++) {
        if (headers[c]) {
          msg = msg.split("{" + headers[c] + "}").join(String(item.row[c] || ""));
        }
      }
    }

    const body = finalPhotoUrl
      ? { chat_id: String(item.chatId), photo: finalPhotoUrl, caption: msg.substring(0, 2000) }
      : { chat_id: String(item.chatId), text: msg.substring(0, 2000) };

    texts.push(msg);
    requests.push({
      url: endpoint,
      method: "post",
      contentType: "application/json",
      payload: JSON.stringify(body),
      muteHttpExceptions: true
    });
  }

  // Gửi song song toàn bộ lô (tối ưu tốc độ gấp 20x)
  const responses = UrlFetchApp.fetchAll(requests);
  let okCount = 0;
  let failCount = 0;
  const logRows = [];

  for (let i = 0; i < responses.length; i++) {
    let success = false;
    try {
      const json = JSON.parse(responses[i].getContentText());
      if (json && json.ok) success = true;
    } catch (e) {}

    if (success) {
      okCount++;
      setLastAdminContactRecord(itemsBatch[i].chatId, itemsBatch[i].maHoSo, eventId);
      const logContent = "[Thông báo hàng loạt] " + texts[i] + (finalPhotoUrl ? (" - " + finalPhotoUrl) : "");
      logRows.push([itemsBatch[i].maHoSo, now, "Ban Chấp hành (Web)", logContent]);
    } else {
      failCount++;
    }
  }

  // Ghi hàng loạt log vào TraoDoi chỉ bằng 1 lệnh setValues
  if (logRows.length > 0) {
    const startRow = sheetTD.getLastRow() + 1;
    sheetTD.getRange(startRow, 1, logRows.length, 4).setValues(logRows);
    sheetTD.getRange(startRow, 2, logRows.length, 1).setNumberFormat("@");
  }

  return { okCount: okCount, failCount: failCount };
}

function sendBulkReceiptsBatch(eventId, itemsBatch) {
  if (!itemsBatch || itemsBatch.length === 0) return { okCount: 0, failCount: 0 };
  let okCount = 0;
  let failCount = 0;
  for (let i = 0; i < itemsBatch.length; i++) {
    const res = generateAndSendReceipt(itemsBatch[i].maHoSo, eventId, "");
    if (res && res.ok) okCount++;
    else failCount++;
  }
  return { okCount: okCount, failCount: failCount };
}

// ================= TẢI ẢNH / TỆP TỪ ZALO VỀ GOOGLE DRIVE =================
function logDebug(tag, content) {
  try {
    const ss = getOrCreateSpreadsheet();
    let sheet = ss.getSheetByName("DebugLog");
    if (!sheet) {
      sheet = ss.insertSheet("DebugLog");
      sheet.appendRow(["Thời gian", "Tag", "Payload"]);
    }
    const now = Utilities.formatDate(new Date(), "GMT+7", "dd/MM/yyyy HH:mm:ss");
    sheet.appendRow([now, tag, String(content).substring(0, 40000)]);
  } catch (e) {}
}

function extractMediaFromMessage(data, message) {
  if (message.photo_url) {
    const extMatch = String(message.photo_url).match(/\.(jpg|jpeg|png|gif|webp)(\?|$)/i);
    const ext = extMatch ? "." + extMatch[1].toLowerCase() : ".jpg";
    return { url: message.photo_url, fileId: null, isImage: true, name: message.file_name || ("anh_zalo_" + Utilities.formatDate(new Date(), "GMT+7", "yyMMdd_HHmmss") + ext) };
  }
  if (message.file_url) {
    return { url: message.file_url, fileId: null, name: message.file_name || ("tep_zalo_" + Utilities.formatDate(new Date(), "GMT+7", "yyMMdd_HHmmss")) };
  }
  if (message.video_url || message.audio_url || message.url) {
    const u = message.video_url || message.audio_url || message.url;
    return { url: u, fileId: null, name: message.file_name || ("media_zalo_" + Date.now()) };
  }
  if (message.photo) {
    if (typeof message.photo === "string") return { url: message.photo, fileId: null, isImage: true, name: "anh_zalo_" + Date.now() + ".jpg" };
    const p = Array.isArray(message.photo) ? message.photo[message.photo.length - 1] : message.photo;
    return { url: p.url || null, fileId: p.file_id || null, isImage: true, name: p.file_name || ("anh_zalo_" + Date.now() + ".jpg") };
  }
  const doc = message.document || message.file || message.image || message.video;
  if (doc) {
    const isImgObj = Boolean(message.image && doc === message.image);
    if (typeof doc === "string") return { url: doc, fileId: null, isImage: isImgObj, name: "tep_zalo_" + Date.now() };
    return { url: doc.url || null, fileId: doc.file_id || null, isImage: isImgObj, name: doc.file_name || doc.name || ("tep_zalo_" + Date.now()) };
  }
  const atts = message.attachments || data.attachments;
  if (atts && atts.length > 0) {
    const pl = atts[0].payload || atts[0];
    return { url: pl.url || null, fileId: pl.file_id || null, name: pl.name || pl.file_name || ("dinh_kem_zalo_" + Date.now()) };
  }
  return null;
}

function saveZaloMediaToDrive(maHoSo, media, eventId, chatId) {
  try {
    let downloadUrl = media.url;
    if (!downloadUrl && media.fileId) {
      const res = UrlFetchApp.fetch(getBaseUrl() + "/getFile?file_id=" + encodeURIComponent(media.fileId), { muteHttpExceptions: true });
      const json = JSON.parse(res.getContentText());
      if (json.ok && json.result && json.result.file_path) {
        downloadUrl = "https://bot-api.zaloplatforms.com/file/bot" + getBotToken() + "/" + json.result.file_path;
      }
    }
    if (!downloadUrl) return null;

    const fetchRes = UrlFetchApp.fetch(downloadUrl, {
      muteHttpExceptions: true,
      followRedirects: true,
      headers: { "User-Agent": "Mozilla/5.0" }
    });

    if (fetchRes.getResponseCode() !== 200) {
      logDebug("ZALO_FETCH_ERR_" + fetchRes.getResponseCode(), downloadUrl + " | " + fetchRes.getContentText());
      appendChatLog(maHoSo, "Người dân / Đoàn viên (Zalo)", "[Tệp từ Zalo] " + media.name + " - " + downloadUrl, eventId);
      return { name: media.name, url: downloadUrl };
    }

    const blob = fetchRes.getBlob().setName(media.name);
    const folders = getOrCreateRecordFolders(maHoSo, eventId);
    const file = folders.danFolder.createFile(blob);
    _invalidateRecordFilesCache(maHoSo, eventId);

    const privUrl = buildPrivateDocumentUrl(file.getId());
    appendChatLog(maHoSo, "Người dân / Đoàn viên (Zalo)", "[Đã gửi tệp qua Zalo] " + file.getName() + " - " + privUrl, eventId);
    if (typeof maybeMarkPaymentReceiptFromMedia === "function") {
      try {
        maybeMarkPaymentReceiptFromMedia(chatId || "", maHoSo, eventId, { fileName: file.getName(), fileUrl: privUrl });
      } catch (payMediaErr) {}
    }
    return { name: file.getName(), url: privUrl };
  } catch (err) {
    logDebug("SAVE_MEDIA_EXCEPTION", err.toString() + " | " + JSON.stringify(media));
    return null;
  }
}

// ================= QUẢN LÝ FILE & FOLDER RIÊNG TỪNG HỒ SƠ =================
function _folderCacheKey(maHoSo, eventId) {
  return "FLD_META_V1_" + (eventId || "DEFAULT") + "_" + maHoSo;
}

function getOrCreateRecordFolders(maHoSo, eventId) {
  const cKey = _folderCacheKey(maHoSo, eventId);
  try {
    const cached = CacheService.getScriptCache().get(cKey);
    if (cached) {
      const meta = JSON.parse(cached);
      if (meta && meta.danId && meta.cbId) {
        return {
          recordFolderUrl: meta.recUrl || "",
          danFolder: DriveApp.getFolderById(meta.danId),
          canBoFolder: DriveApp.getFolderById(meta.cbId),
          danFolderId: meta.danId,
          canBoFolderId: meta.cbId
        };
      }
    }
  } catch (e) {}

  return withScriptLock(function() {
    try {
      const cached2 = CacheService.getScriptCache().get(cKey);
      if (cached2) {
        const meta2 = JSON.parse(cached2);
        if (meta2 && meta2.danId && meta2.cbId) {
          return {
            recordFolderUrl: meta2.recUrl || "",
            danFolder: DriveApp.getFolderById(meta2.danId),
            canBoFolder: DriveApp.getFolderById(meta2.cbId),
            danFolderId: meta2.danId,
            canBoFolderId: meta2.cbId
          };
        }
      }
    } catch (e) {}

    const ctx = resolveContext(eventId);
    const rootFolder = ctx.rootFolder;

    const it = rootFolder.getFoldersByName(maHoSo);
    const recFolder = it.hasNext() ? it.next() : rootFolder.createFolder(maHoSo);

    const itDan = recFolder.getFoldersByName("NguoiDan");
    let danFolder = null;
    if (itDan.hasNext()) {
      danFolder = itDan.next();
    } else {
      danFolder = recFolder.createFolder("NguoiDan");
      try { danFolder.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); } catch (se) {}
    }

    const itCanBo = recFolder.getFoldersByName("CanBo");
    const canBoFolder = itCanBo.hasNext() ? itCanBo.next() : recFolder.createFolder("CanBo");

    const recUrl = recFolder.getUrl();
    const danId = danFolder.getId();
    const cbId = canBoFolder.getId();
    try {
      CacheService.getScriptCache().put(cKey, JSON.stringify({ recUrl: recUrl, danId: danId, cbId: cbId }), 600);
    } catch (ce) {}

    return {
      recordFolderUrl: recUrl,
      danFolder: danFolder,
      canBoFolder: canBoFolder,
      danFolderId: danId,
      canBoFolderId: cbId
    };
  });
}

function getPublicUploadedFileList(maHoSo, eventId) {
  const ma = String(maHoSo || "").trim();
  if (!ma) return [];
  const folders = getOrCreateRecordFolders(ma, eventId);
  const files = folders.danFolder.getFiles();
  const list = [];
  while (files.hasNext()) {
    const f = files.next();
    const name = f.getName();
    const mime = f.getMimeType() || "";
    const bytes = f.getSize();
    list.push({
      name: name,
      size: bytes >= 1048576 ? ((bytes / 1048576).toFixed(1) + " MB") : (Math.max(1, Math.round(bytes / 1024)) + " KB"),
      isImage: mime.indexOf("image/") === 0 || /\.(jpg|jpeg|png|gif|webp)$/i.test(name),
      isVideo: mime.indexOf("video/") === 0 || /\.(mp4|mov|avi|mkv|webm)$/i.test(name)
    });
  }
  return list.reverse();
}

function getRecordFiles(maHoSo, eventId) {
  const fKey = _filesCacheKey(maHoSo, eventId);
  try {
    const cached = CacheService.getScriptCache().get(fKey);
    if (cached) return JSON.parse(cached);
  } catch (e) {}

  const folders = getOrCreateRecordFolders(maHoSo, eventId);
  const mapFiles = function(folder, hideSigPng) {
    const list = [];
    const files = folder.getFiles();
    while (files.hasNext()) {
      const f = files.next();
      const fname = f.getName();
      if (hideSigPng && /^ChuKyTay_/i.test(fname)) continue;
      const id = f.getId();
      const mime = f.getMimeType() || "";
      list.push({
        id: id,
        name: fname,
        url: f.getUrl(),
        mimeType: mime,
        sizeBytes: f.getSize(),
        isImage: mime.indexOf("image/") === 0 || /\.(jpg|jpeg|png|gif|webp)$/i.test(fname),
        isVideo: mime.indexOf("video/") === 0 || /\.(mp4|mov|avi|mkv|webm)$/i.test(fname),
        thumbUrl: "https://drive.google.com/thumbnail?id=" + id + "&sz=w400",
        size: Math.round(f.getSize() / 1024) + " KB"
      });
    }
    return list;
  };
  const out = {
    folderUrl: folders.recordFolderUrl,
    nguoiDan: mapFiles(folders.danFolder, false),
    canBo: mapFiles(folders.canBoFolder, true)
  };
  try {
    const rawOut = JSON.stringify(out);
    if (rawOut.length < 90000) CacheService.getScriptCache().put(fKey, rawOut, 60);
  } catch (ce) {}
  return out;
}

function getUploadConfig(maHoSo, role, eventId) {
  const cKey = _folderCacheKey(maHoSo, eventId);
  try {
    const cached = CacheService.getScriptCache().get(cKey);
    if (cached) {
      const meta = JSON.parse(cached);
      const fid = role === "CanBo" ? meta.cbId : meta.danId;
      if (fid) {
        return {
          folderId: fid,
          token: ScriptApp.getOAuthToken()
        };
      }
    }
  } catch (e) {}

  const folders = getOrCreateRecordFolders(maHoSo, eventId);
  if (role !== "CanBo") {
    try { folders.danFolder.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); } catch (se) {}
  }
  const targetFolderId = role === "CanBo" ? folders.canBoFolderId : folders.danFolderId;
  return {
    folderId: targetFolderId,
    token: ScriptApp.getOAuthToken()
  };
}

function finalizeDanUploads(maHoSo, uploadedFiles, eventId, skipZaloNotify, totalUploadedAll) {
  if (!uploadedFiles || uploadedFiles.length === 0) return { ok: false };
  const ctx = resolveContext(eventId, true);
  const sheetHS = ctx.ss.getSheetByName(SHEET_HOSO);
  const lastRowHS = sheetHS.getLastRow();
  let chatId = "";
  if (lastRowHS > 1) {
    const dataHS = sheetHS.getRange(2, 1, lastRowHS - 1, 3).getValues();
    for (let i = dataHS.length - 1; i >= 0; i--) {
      if (String(dataHS[i][0]) === String(maHoSo)) {
        chatId = String(dataHS[i][2]);
        break;
      }
    }
  }

  const now = _fmtDateFastGmt7(new Date(), true);
  const names = [];
  const logRows = [];

  for (let i = 0; i < uploadedFiles.length; i++) {
    const f = uploadedFiles[i];
    if (!f || !f.id) continue;
    const fileUrl = buildPrivateDocumentUrl(f.id);
    const fileName = String(f.name || "tep_dinh_kem");
    names.push(fileName);
    logRows.push([maHoSo, now, "Người dân / Đoàn viên (Web)", "[Đã gửi tệp] " + fileName + " - " + fileUrl]);
  }

  if (logRows.length > 0) {
    withScriptLock(function() {
      const sheetTD = ctx.ss.getSheetByName(SHEET_TRAODOI);
      const startRow = sheetTD.getLastRow() + 1;
      sheetTD.getRange(startRow, 1, logRows.length, 4).setValues(logRows);
      sheetTD.getRange(startRow, 2, logRows.length, 1).setNumberFormat("@");
    });
    _invalidateRecordFilesCache(maHoSo, eventId);
    _bumpEventDataVersion(eventId);
  }

  if (!skipZaloNotify && chatId && names.length > 0) {
    const totalCount = totalUploadedAll && totalUploadedAll > names.length ? totalUploadedAll : names.length;
    const previewNames = names.slice(0, 10);
    const extraMore = totalCount > previewNames.length ? ("\n...và " + (totalCount - previewNames.length) + " tệp khác.") : "";
    sendMessage(
      chatId,
      "Hệ thống đã nhận " + totalCount + " tệp bạn tải lên vào hồ sơ [" + maHoSo + "]:\n- " +
      previewNames.join("\n- ") + extraMore
    );
  }
  return { ok: true, names: names };
}

function finalizeBatchReply(maHoSo, newStatus, messageText, uploadedFiles, eventId, adminNote) {
  const ctx = resolveContext(eventId);
  const sheetHS = ctx.ss.getSheetByName(SHEET_HOSO);
  const dataHS = sheetHS.getDataRange().getValues();
  const now = Utilities.formatDate(new Date(), "GMT+7", "dd/MM/yyyy HH:mm:ss");

  if (adminNote !== undefined) {
    saveAdminNote(maHoSo, eventId, adminNote);
  }

  let targetRow = -1;
  let chatId = "";
  for (let i = 1; i < dataHS.length; i++) {
    if (String(dataHS[i][0]) === String(maHoSo)) {
      targetRow = i + 1;
      chatId = String(dataHS[i][2]);
      break;
    }
  }
  if (targetRow === -1) throw new Error("Không tìm thấy hồ sơ: " + maHoSo);

  const fileLines = [];
  if (uploadedFiles && uploadedFiles.length > 0) {
    uploadedFiles.forEach(function(f) {
      try {
        const file = DriveApp.getFileById(f.id);
        const privUrl = buildPrivateDocumentUrl(f.id);
        appendChatLog(maHoSo, "Ban Chấp hành (Web)", "[Đã gửi tệp] " + f.name + " - " + privUrl, eventId);
        fileLines.push("- " + f.name + ": " + shortenUrlWithIsGd(privUrl));
      } catch (e) {}
    });
  }

  sheetHS.getRange(targetRow, 5).setValue(newStatus);
  if (messageText) {
    sheetHS.getRange(targetRow, 6).setValue(messageText);
    appendChatLog(maHoSo, "Ban Chấp hành (Web)", messageText, eventId);
  } else if (fileLines.length > 0) {
    sheetHS.getRange(targetRow, 6).setValue("Đã gửi " + fileLines.length + " tệp đính kèm");
  }
  sheetHS.getRange(targetRow, 7).setValue(now);
  _invalidateRecordFilesCache(maHoSo, eventId);
  _bumpEventDataVersion(eventId);

  const prefix = ctx.eventInfo ? ("[" + ctx.eventInfo.name + "] ") : "";
  let zaloMsg = prefix + "CẬP NHẬT HỒ SƠ [" + maHoSo + "]\n- Trạng thái: " + newStatus;
  if (messageText) zaloMsg += "\n- Phản hồi: " + messageText;
  if (fileLines.length > 0) zaloMsg += "\n- Tài liệu đính kèm:\n" + fileLines.join("\n");

  sendMessage(chatId, zaloMsg);
  setLastAdminContactRecord(chatId, maHoSo, eventId);
  return { ok: true };
}

// ================= TẠO GIẤY TIẾP NHẬN HỒ SƠ (GOOGLE DOCS -> PDF -> DRIVE & ZALO) =================
function sendFileToZalo(chatId, fileBlob, fileName, fallbackUrl, caption) {
  const url = getBaseUrl() + "/sendFile";
  try {
    // Cách 1: Tải trực tiếp file PDF (multipart/form-data)
    const multipartRes = UrlFetchApp.fetch(url, {
      method: "post",
      payload: {
        chat_id: String(chatId),
        file: fileBlob,
        file_name: String(fileName || "GiayTiepNhan.pdf"),
        caption: String(caption || "")
      },
      muteHttpExceptions: true
    });
    const mJson = JSON.parse(multipartRes.getContentText());
    if (mJson && mJson.ok) return true;
    logDebug("SEND_FILE_MULTIPART_ERR", multipartRes.getContentText());
  } catch (e) {
    logDebug("SEND_FILE_MULTIPART_EXC", e.toString());
  }

  // Cách 2: Fallback gửi qua file_url nếu multipart bị giới hạn
  if (fallbackUrl) {
    try {
      const urlRes = UrlFetchApp.fetch(url, {
        method: "post",
        contentType: "application/json",
        payload: JSON.stringify({
          chat_id: String(chatId),
          file_url: fallbackUrl,
          file_name: String(fileName || "GiayTiepNhan.pdf"),
          caption: String(caption || "")
        }),
        muteHttpExceptions: true
      });
      const uJson = JSON.parse(urlRes.getContentText());
      if (uJson && uJson.ok) return true;
      logDebug("SEND_FILE_URL_ERR", urlRes.getContentText());
    } catch (e2) {}
  }

  // Cách 3: Dự phòng gửi link tải qua tin nhắn chữ
  if (fallbackUrl) {
    sendMessage(chatId, (caption ? caption + "\n" : "") + "Tải Giấy tiếp nhận (PDF): " + shortenUrlWithIsGd(fallbackUrl));
  }
  return false;
}

function extractDocIdFromUrl(urlOrId) {
  const s = String(urlOrId || "").trim();
  if (!s) return "";
  const m = s.match(/\/document\/d\/([a-zA-Z0-9_-]+)/) || s.match(/id=([a-zA-Z0-9_-]+)/);
  if (m) return m[1];
  if (/^[a-zA-Z0-9_-]{20,}$/.test(s)) return s;
  return "";
}

function escapeRegexForDoc(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildReceiptPlaceholders(rec, ctx, filesInfo, displayName, folders, extraUrls) {
  const nowDate = new Date();
  const ngay = Utilities.formatDate(nowDate, "GMT+7", "dd");
  const thang = Utilities.formatDate(nowDate, "GMT+7", "MM");
  const nam = Utilities.formatDate(nowDate, "GMT+7", "yyyy");
  const quyList = ["I", "II", "III", "IV"];
  const quy = "Quý " + (quyList[Math.floor((Number(thang) - 1) / 3)] || "I");

  const danFiles = (filesInfo && filesInfo.nguoiDan) ? filesInfo.nguoiDan : [];
  const canBoFiles = (filesInfo && filesInfo.canBo) ? filesInfo.canBo : [];
  const fileText = danFiles.length > 0
    ? danFiles.map(function(f, i) { return (i + 1) + ". " + f.name + " (" + f.size + ")"; }).join("\n")
    : "Không có tệp đính kèm";
  const canBoFileText = canBoFiles.length > 0
    ? canBoFiles.map(function(f, i) { return (i + 1) + ". " + f.name + " (" + f.size + ")"; }).join("\n")
    : "Chưa có tệp phản hồi";
  const formatLinkedFiles = function(arr, emptyText) {
    if (!arr || arr.length === 0) return emptyText;
    return arr.slice(0, 10).map(function(f, i) {
      const sUrl = f.id ? buildShortPrivateDocUrl(f.id) : "";
      return (i + 1) + ". " + f.name + (sUrl ? (" (" + sUrl + ")") : "");
    }).join("\n") + (arr.length > 10 ? ("\n...và " + (arr.length - 10) + " tệp khác") : "");
  };
  const danFileLinksText = formatLinkedFiles(danFiles, "Không có tệp đính kèm");
  const canBoFileLinksText = formatLinkedFiles(canBoFiles, "Chưa có tệp phản hồi");

  const shortPdfUrl = (extraUrls && extraUrls.shortPdfUrl) ? extraUrls.shortPdfUrl : "";
  const shortUploadUrl = buildShortUploadUrl(rec.maHoSo, ctx.eventInfo ? ctx.eventInfo.id : "DEFAULT");
  const shortFolderUrl = shortPdfUrl || shortUploadUrl;

  const fieldTypes = (ctx.eventInfo && ctx.eventInfo.fieldTypes) ? ctx.eventInfo.fieldTypes : {};
  let citizenName = "";
  let citizenPhone = "";
  let citizenEmail = "";
  let citizenCccd = "";
  let citizenGender = "";
  let citizenBirthDate = "";

  const infoLines = [];
  const extraMap = {};

  if (rec.extraFields && rec.extraFields.length > 0) {
    rec.extraFields.forEach(function(ef, idx) {
      const val = ef.value || "(Chưa cung cấp)";
      infoLines.push((idx + 1) + ". " + ef.label + ": " + val);
      extraMap["{{" + ef.label + "}}"] = val;
      const upperKey = normalizeVi(ef.label).replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").toUpperCase();
      if (upperKey) extraMap["{{" + upperKey + "}}"] = val;

      if (ef.value) {
        const fType = detectFieldType(ef.label, fieldTypes);
        if (fType === "NAME" && !citizenName) citizenName = ef.value;
        else if (fType === "PHONE" && !citizenPhone) citizenPhone = ef.value;
        else if (fType === "EMAIL" && !citizenEmail) citizenEmail = ef.value;
        else if (fType === "CCCD" && !citizenCccd) citizenCccd = ef.value;
        else if (fType === "GENDER" && !citizenGender) citizenGender = ef.value;
        else if (fType === "DATE" && !citizenBirthDate && normalizeVi(ef.label).indexOf("sinh") !== -1) citizenBirthDate = ef.value;
      }
    });
  }

  if (!citizenName && rec.noiDung && rec.noiDung.indexOf("|") !== -1) {
    const firstPart = rec.noiDung.split("|")[0].trim();
    if (firstPart && firstPart.indexOf(":") === -1) citizenName = firstPart;
  }

  const thoiGianStd = formatDateTimeDisplay(rec.thoiGian);
  const dtParts = thoiGianStd.split(/\s*-\s*/);
  const ngayNop = dtParts[0] || thoiGianStd;
  const gioNop = dtParts[1] || "";

  let ketQuaXuLy = "Đã tiếp nhận - Đang chờ kiểm tra";
  if (rec.trangThai === "Đang xử lý") ketQuaXuLy = "Đang trong quá trình xử lý, giải quyết";
  else if (rec.trangThai === "Hoàn thành") ketQuaXuLy = "Đã hoàn thành giải quyết hồ sơ";
  else if (rec.trangThai === "Từ chối") ketQuaXuLy = "Từ chối tiếp nhận / Không đủ điều kiện";
  else if (rec.trangThai === "Đã hủy") ketQuaXuLy = "Hồ sơ đã được hủy theo yêu cầu";

  const suKienTitle = ctx.eventInfo ? ctx.eventInfo.name : "Hệ thống Tiếp nhận Hồ sơ Chi Đoàn 04";
  const noiDungNgan = ctx.eventInfo ? ctx.eventInfo.name : rec.noiDung;
  const soBienNhan = "BN-" + String(rec.maHoSo || "").replace(/[^0-9A-Z]/gi, "").slice(-8) + "/" + nam;
  const nguoiNopFinal = citizenName || displayName || ("Zalo ID: " + rec.chatId);

  const donViChuQuan = (ctx.eventInfo && ctx.eventInfo.donViChuQuan)
    ? ctx.eventInfo.donViChuQuan
    : "Đoàn TNCS Hồ Chí Minh Phường Ba Đình";
  const donViTiepNhan = (ctx.eventInfo && ctx.eventInfo.donViTiepNhan)
    ? ctx.eventInfo.donViTiepNhan
    : "Chi Đoàn ĐBDC Số IV - Phường Ba Đình";

  const rawPhanHoi = String(rec.phanHoi || "").trim();
  const customNote = String(rec.ghiChuCanBo || "").trim();
  const capNhatStd = formatDateTimeDisplay(rec.capNhat || rec.thoiGian);

  let otherAdminReply = "";
  if (rec.logs && rec.logs.length > 0) {
    for (let li = rec.logs.length - 1; li >= 0; li--) {
      const lg = rec.logs[li];
      const msgTxt = String(lg.noiDung || "").trim();
      if (
        String(lg.nguoiGui || "").indexOf("Ban Chấp hành") !== -1 &&
        msgTxt &&
        msgTxt !== rawPhanHoi &&
        msgTxt.indexOf("[Đã gửi tệp]") !== 0 &&
        msgTxt.indexOf("[Giấy tiếp nhận]") !== 0
      ) {
        otherAdminReply = msgTxt;
        break;
      }
    }
  }

  let phanHoiVal = rawPhanHoi || "Đang trong quá trình tiếp nhận và kiểm tra hồ sơ.";
  let lyDoTuChoiVal = "Không có";
  if (rec.trangThai === "Từ chối") {
    lyDoTuChoiVal = rawPhanHoi || "Hồ sơ chưa đáp ứng đủ điều kiện theo quy định.";
    phanHoiVal = otherAdminReply || ("Đã thông báo kết quả từ chối tiếp nhận tới công dân qua Zalo lúc " + capNhatStd + ".");
  }

  const ghiChuCanBoVal = customNote
    ? customNote
    : ("Đã kiểm tra và cập nhật trạng thái [" + rec.trangThai + "] trên hệ thống lúc " + capNhatStd + ".");

  const map = {
    // 1. Thông tin hành chính & thời gian
    "{{MA_HO_SO}}": rec.maHoSo,
    "{{SO_BIEN_NHAN}}": soBienNhan,
    "{{DON_VI_CHU_QUAN}}": donViChuQuan,
    "{{DON_VI}}": donViTiepNhan,
    "{{DON_VI_TIEP_NHAN}}": donViTiepNhan,
    "{{DIA_DANH}}": "Phường Ba Đình, TP. Hà Nội",
    "{{SU_KIEN}}": suKienTitle,
    "{{MA_SU_KIEN}}": ctx.eventInfo ? ctx.eventInfo.id : "DEFAULT",
    "{{NGAY_TIEP_NHAN}}": formatDateTimeVerbose(rec.thoiGian),
    "{{NGAY_NOP}}": ngayNop,
    "{{GIO_NOP}}": gioNop,
    "{{NGAY_XUAT}}": formatDateTimeVerbose(Utilities.formatDate(nowDate, "GMT+7", "dd/MM/yyyy HH:mm:ss")),
    "{{CAP_NHAT_CUOI}}": formatDateTimeVerbose(rec.capNhat || rec.thoiGian),
    "{{NGAY}}": ngay,
    "{{THANG}}": thang,
    "{{NAM}}": nam,
    "{{QUY}}": quy,

    // 2. Thông tin người nộp
    "{{NGUOI_NOP}}": nguoiNopFinal,
    "{{TAI_KHOAN_ZALO}}": displayName || ("Zalo ID: " + rec.chatId),
    "{{CHAT_ID}}": rec.chatId,
    "{{SO_DIEN_THOAI}}": citizenPhone || "(Chưa cung cấp)",
    "{{EMAIL_NGUOI_NOP}}": citizenEmail || "(Chưa cung cấp)",
    "{{SO_CCCD}}": citizenCccd || "(Chưa cung cấp)",
    "{{GIOI_TINH}}": citizenGender || "(Chưa cung cấp)",
    "{{NGAY_SINH}}": citizenBirthDate || "(Chưa cung cấp)",

    // 3. Nội dung, trạng thái & kết quả xử lý
    "{{NOI_DUNG}}": noiDungNgan,
    "{{TOM_TAT_HO_SO}}": rec.noiDung,
    "{{BANG_THONG_TIN}}": infoLines.length > 0 ? infoLines.join("\n") : rec.noiDung,
    "{{SO_TRUONG_THONG_TIN}}": String((rec.extraFields || []).length),
    "{{TRANG_THAI}}": rec.trangThai,
    "{{KET_QUA_XU_LY}}": ketQuaXuLy,
    "{{PHAN_HOI}}": phanHoiVal,
    "{{LY_DO_TU_CHOI}}": lyDoTuChoiVal,
    "{{GHI_CHU_CAN_BO}}": ghiChuCanBoVal,

    // 4. Tệp đính kèm & lưu trữ Drive (link rút gọn is.gd)
    "{{TEP_DINH_KEM}}": fileText,
    "{{LINK_TEP_DINH_KEM}}": danFileLinksText,
    "{{SO_LUONG_TEP}}": danFiles.length + " tệp",
    "{{TEP_CAN_BO}}": canBoFileText,
    "{{LINK_TEP_CAN_BO}}": canBoFileLinksText,
    "{{LINK_DRIVE_HO_SO}}": shortFolderUrl,
    "{{LINK_GIAY_TIEP_NHAN}}": shortPdfUrl || shortFolderUrl,
    "{{LINK_NOP_FILE}}": shortUploadUrl,

    // 5. Chữ ký điện tử & điều khoản sự kiện
    "{{TEN_CHU_KY}}": (extraUrls && extraUrls.signature && extraUrls.signature.name) ? extraUrls.signature.name : "",
    "{{NGAY_KY}}": (extraUrls && extraUrls.signature && extraUrls.signature.signedAt) ? extraUrls.signature.signedAt : "",
    "{{DIEU_KHOAN_SU_KIEN}}": (ctx.eventInfo && ctx.eventInfo.qrConfig) ? (_resolveEventSignatureTerms(ctx.eventInfo.qrConfig).signatureTerms || "") : "",
    "{{LUU_Y_SU_KIEN}}": (ctx.eventInfo && ctx.eventInfo.qrConfig) ? (_resolveEventSignatureTerms(ctx.eventInfo.qrConfig).signatureTerms || "") : ""
  };

  Object.keys(extraMap).forEach(function(k) {
    map[k] = extraMap[k];
  });

  return map;
}

function insertQrIntoSection(section, tag, qrBlob, sizePx, fallbackText) {
  if (!section || !tag) return;
  const pattern = escapeRegexForDoc(tag);
  let guard = 0;
  let found = section.findText(pattern);
  while (found && guard < 20) {
    guard++;
    if (!qrBlob) {
      section.replaceText(pattern, String(fallbackText || "").replace(/\$/g, "$$$$"));
      break;
    }
    try {
      const textObj = found.getElement().asText();
      const start = found.getStartOffset();
      const end = found.getEndOffsetInclusive();
      const fullStr = textObj.getText();
      const before = fullStr.substring(0, start);
      const after = fullStr.substring(end + 1);
      const parent = textObj.getParent();

      if (parent && typeof parent.insertInlineImage === "function") {
        const childIdx = parent.getChildIndex(textObj);
        if (!before && !after) {
          const imgOnly = parent.insertInlineImage(childIdx, qrBlob);
          imgOnly.setWidth(sizePx).setHeight(sizePx);
          try { textObj.removeFromParent(); } catch (re) { textObj.setText(""); }
        } else if (before && !after) {
          textObj.setText(before);
          const imgAfter = parent.insertInlineImage(childIdx + 1, qrBlob);
          imgAfter.setWidth(sizePx).setHeight(sizePx);
        } else if (!before && after) {
          textObj.setText(after);
          const imgBefore = parent.insertInlineImage(childIdx, qrBlob);
          imgBefore.setWidth(sizePx).setHeight(sizePx);
        } else {
          textObj.setText(before);
          const imgMid = parent.insertInlineImage(childIdx + 1, qrBlob);
          imgMid.setWidth(sizePx).setHeight(sizePx);
          parent.insertText(childIdx + 2, after);
        }
      } else {
        textObj.deleteText(start, end);
      }
    } catch (qrErr) {
      logDebug("QR_INSERT_ERR", String(qrErr));
      section.replaceText(pattern, String(fallbackText || "").replace(/\$/g, "$$$$"));
      break;
    }
    found = section.findText(pattern);
  }
}

function getImageBlobForReceipt(fileMeta) {
  if (!fileMeta || !fileMeta.id) return null;
  const mime = String(fileMeta.mimeType || "");
  const isDocSupportedMime = /^image\/(jpe?g|png|gif)$/i.test(mime);
  const sizeBytes = Number(fileMeta.sizeBytes || 0);

  // Ảnh nhỏ/vừa định dạng chuẩn lấy thẳng từ Drive; ảnh quá lớn hoặc webp lấy qua thumbnail độ nét cao w1200 để PDF nhẹ & không lỗi
  if (isDocSupportedMime && (sizeBytes === 0 || sizeBytes <= 2 * 1024 * 1024)) {
    try {
      return DriveApp.getFileById(fileMeta.id).getBlob();
    } catch (e) {}
  }

  try {
    const thumbUrl = "https://drive.google.com/thumbnail?id=" + encodeURIComponent(fileMeta.id) + "&sz=w1200";
    const res = UrlFetchApp.fetch(thumbUrl, {
      headers: { Authorization: "Bearer " + ScriptApp.getOAuthToken() },
      muteHttpExceptions: true
    });
    if (res.getResponseCode() === 200) {
      const b = res.getBlob();
      if (b && /^image\/(jpe?g|png|gif)$/i.test(b.getContentType() || "")) {
        return b;
      }
    }
  } catch (te) {}

  try {
    return DriveApp.getFileById(fileMeta.id).getBlob();
  } catch (e2) {
    return null;
  }
}

function collectReceiptImageItems(danFiles, maxImages) {
  const cap = maxImages || 12;
  const imgFiles = (danFiles || []).filter(function(f) { return f && f.isImage; });
  const items = [];
  for (let i = 0; i < imgFiles.length && items.length < cap; i++) {
    const blob = getImageBlobForReceipt(imgFiles[i]);
    if (blob) {
      items.push({
        name: imgFiles[i].name || ("anh_" + (i + 1)),
        size: imgFiles[i].size || "",
        blob: blob
      });
    }
  }
  return {
    items: items,
    totalImages: imgFiles.length,
    omittedCount: Math.max(0, imgFiles.length - items.length)
  };
}

function insertImageGalleryIntoContainer(container, insertIdx, galleryData, compactMode) {
  if (!container || !galleryData || !galleryData.items || galleryData.items.length === 0) return 0;
  const items = galleryData.items;
  const cols = items.length === 1 ? 1 : 2;
  const rowsCount = Math.ceil(items.length / cols);
  const colWidthPt = compactMode ? (cols === 2 ? 185 : 370) : (cols === 2 ? 225 : 450);
  const maxImgW = compactMode ? (cols === 2 ? 168 : 320) : (cols === 2 ? 205 : 380);
  const maxImgH = compactMode ? 140 : 165;

  let cursor = (typeof insertIdx === "number" && insertIdx >= 0) ? insertIdx : -1;
  const appendOrInsertPara = function(text) {
    if (cursor >= 0 && typeof container.insertParagraph === "function") {
      const p = container.insertParagraph(cursor, text);
      cursor++;
      return p;
    }
    return container.appendParagraph(text);
  };

  const heading = appendOrInsertPara("Hình ảnh tài liệu đính kèm (" + items.length + (galleryData.omittedCount > 0 ? ("/" + galleryData.totalImages) : "") + " ảnh):");
  heading.setFontFamily("Times New Roman").setFontSize(11).setBold(true).setItalic(false);
  heading.setSpacingBefore(6).setSpacingAfter(4);

  const emptyRows = [];
  for (let r = 0; r < rowsCount; r++) {
    emptyRows.push(cols === 2 ? ["", ""] : [""]);
  }

  let usedTable = false;
  try {
    let tbl = null;
    if (cursor >= 0 && typeof container.insertTable === "function") {
      tbl = container.insertTable(cursor, emptyRows);
      cursor++;
    } else if (typeof container.appendTable === "function") {
      tbl = container.appendTable(emptyRows);
    }

    if (tbl) {
      usedTable = true;
      try {
        tbl.setBorderColor("#CBD5E1");
        tbl.setBorderWidth(1);
      } catch (be) {}

      for (let k = 0; k < items.length; k++) {
        const rIdx = Math.floor(k / cols);
        const cIdx = k % cols;
        const cell = tbl.getRow(rIdx).getCell(cIdx);
        try {
          cell.setWidth(colWidthPt);
          cell.setPaddingTop(6).setPaddingBottom(6).setPaddingLeft(6).setPaddingRight(6);
        } catch (ce) {}

        const pImg = cell.getChild(0).asParagraph();
        pImg.setAlignment(DocumentApp.HorizontalAlignment.CENTER);
        pImg.setSpacingBefore(0).setSpacingAfter(3);

        try {
          const inlineImg = pImg.appendInlineImage(items[k].blob);
          const natW = inlineImg.getWidth() || 400;
          const natH = inlineImg.getHeight() || 300;
          const ratio = Math.min(maxImgW / natW, maxImgH / natH, 1);
          inlineImg.setWidth(Math.max(40, Math.round(natW * ratio)));
          inlineImg.setHeight(Math.max(30, Math.round(natH * ratio)));
        } catch (imgErr) {
          pImg.setText("[Không thể hiển thị ảnh: " + items[k].name + "]");
        }

        const pCap = cell.appendParagraph((k + 1) + ". " + items[k].name + (items[k].size ? (" (" + items[k].size + ")") : ""));
        pCap.setAlignment(DocumentApp.HorizontalAlignment.CENTER);
        pCap.setFontFamily("Times New Roman").setFontSize(9).setItalic(true).setBold(false);
        try { pCap.editAsText().setForegroundColor("#475569"); } catch (fe) {}
        pCap.setSpacingBefore(0).setSpacingAfter(0);
      }
    }
  } catch (tblErr) {
    logDebug("DOC_IMAGE_TABLE_ERR", String(tblErr));
  }

  // Dự phòng nếu vị trí chèn không hỗ trợ bảng lồng nhau: chèn từng ảnh theo đoạn văn
  if (!usedTable) {
    for (let k = 0; k < items.length; k++) {
      const pImg = appendOrInsertPara("");
      pImg.setAlignment(DocumentApp.HorizontalAlignment.CENTER);
      try {
        const inlineImg = pImg.appendInlineImage(items[k].blob);
        const natW = inlineImg.getWidth() || 400;
        const natH = inlineImg.getHeight() || 300;
        const ratio = Math.min(maxImgW / natW, maxImgH / natH, 1);
        inlineImg.setWidth(Math.max(40, Math.round(natW * ratio)));
        inlineImg.setHeight(Math.max(30, Math.round(natH * ratio)));
      } catch (e) {}
      const pCap = appendOrInsertPara("Hình " + (k + 1) + ": " + items[k].name + (items[k].size ? (" (" + items[k].size + ")") : ""));
      pCap.setAlignment(DocumentApp.HorizontalAlignment.CENTER);
      pCap.setFontFamily("Times New Roman").setFontSize(9).setItalic(true);
    }
  }

  if (galleryData.omittedCount > 0) {
    const pNote = appendOrInsertPara("... và " + galleryData.omittedCount + " hình ảnh khác (vui lòng mở Thư mục lưu trữ Drive để xem đầy đủ).");
    pNote.setFontFamily("Times New Roman").setFontSize(10).setItalic(true);
  }
  return items.length;
}

function insertAttachmentImagesIntoDoc(doc, danFiles) {
  if (!doc) return;
  const body = doc.getBody();
  if (!body) return;

  const imgTags = ["{{ANH_DINH_KEM}}", "{{HINH_ANH_DINH_KEM}}"];
  const galleryData = collectReceiptImageItems(danFiles, 12);

  // 1. Nếu mẫu Docs có sẵn thẻ {{ANH_DINH_KEM}} / {{HINH_ANH_DINH_KEM}} -> chèn đúng vào vị trí thẻ đó
  let explicitPlaced = false;
  imgTags.forEach(function(tag) {
    const pattern = escapeRegexForDoc(tag);
    let guard = 0;
    let found = body.findText(pattern);
    while (found && guard < 10) {
      guard++;
      explicitPlaced = true;
      if (galleryData.items.length === 0) {
        body.replaceText(pattern, "(Không có hình ảnh đính kèm)");
        break;
      }
      try {
        const textObj = found.getElement().asText();
        const para = textObj.getParent();
        const container = para.getParent();
        const isCell = container && container.getType() === DocumentApp.ElementType.TABLE_CELL;
        textObj.replaceText(pattern, "");
        if (container && typeof container.getChildIndex === "function") {
          const idx = container.getChildIndex(para);
          insertImageGalleryIntoContainer(container, idx + 1, galleryData, isCell);
          if (!String(para.getText() || "").trim() && container.getNumChildren() > 1) {
            try { para.removeFromParent(); } catch (re) {}
          }
        } else {
          insertImageGalleryIntoContainer(body, -1, galleryData, false);
        }
      } catch (err) {
        logDebug("EXPLICIT_IMG_TAG_ERR", String(err));
        body.replaceText(pattern, "");
        break;
      }
      found = body.findText(pattern);
    }
  });

  if (explicitPlaced || galleryData.items.length === 0) return;

  // 2. Mặc định cho mẫu Docs hiện tại: tự động tìm {{TEP_DINH_KEM}} và chèn khung ảnh ngay bên dưới bảng/đoạn đó
  try {
    const tepFound = body.findText(escapeRegexForDoc("{{TEP_DINH_KEM}}"));
    if (tepFound) {
      let el = tepFound.getElement();
      let para = el.getParent();
      while (para && para.getType() !== DocumentApp.ElementType.PARAGRAPH && para.getType() !== DocumentApp.ElementType.LIST_ITEM && para.getType() !== DocumentApp.ElementType.BODY_SECTION) {
        para = para.getParent();
      }
      if (para && para.getParent()) {
        const parent = para.getParent();
        if (parent.getType() === DocumentApp.ElementType.TABLE_CELL) {
          // Đi ngược lên đến Table chứa {{TEP_DINH_KEM}} để chèn khung ảnh toàn chiều ngang ngay bên dưới bảng
          let tableEl = parent.getParent();
          while (tableEl && tableEl.getType() !== DocumentApp.ElementType.TABLE) {
            tableEl = tableEl.getParent();
          }
          if (tableEl && tableEl.getParent() && typeof tableEl.getParent().getChildIndex === "function") {
            const tableParent = tableEl.getParent();
            const tIdx = tableParent.getChildIndex(tableEl);
            const isNestedInCell = tableParent.getType() === DocumentApp.ElementType.TABLE_CELL;
            insertImageGalleryIntoContainer(tableParent, tIdx + 1, galleryData, isNestedInCell);
            return;
          }
          const pIdxInCell = parent.getChildIndex(para);
          insertImageGalleryIntoContainer(parent, pIdxInCell + 1, galleryData, true);
          return;
        } else if (typeof parent.getChildIndex === "function") {
          const pIdx = parent.getChildIndex(para);
          insertImageGalleryIntoContainer(parent, pIdx + 1, galleryData, false);
          return;
        }
      }
    }
  } catch (autoErr) {
    logDebug("AUTO_IMG_INSERT_ERR", String(autoErr));
  }
}

// Logic chữ ký điện tử & chuyển sang chữ ký tay đã tách riêng sang file SignatureService.gs

function fillGoogleDocTemplate(templateId, docName, targetFolder, placeholders, qrBlob, qrFallbackText, danFiles, sigInfo, sigFont) {
  const copyFile = DriveApp.getFileById(templateId).makeCopy(docName, targetFolder);
  const doc = DocumentApp.openById(copyFile.getId());
  const qrTags = ["{{QR_GIAY_TIEP_NHAN}}", "{{QR_CODE}}", "{{QR_HO_SO}}", "{{BARCODE_HO_SO}}"];
  const sections = [doc.getBody(), doc.getHeader(), doc.getFooter()];

  try {
    insertAttachmentImagesIntoDoc(doc, danFiles || []);
  } catch (imgBlockErr) {
    logDebug("INSERT_ATTACHMENT_IMAGES_ERR", String(imgBlockErr));
  }

  try {
    insertCitizenSignatureIntoDoc(doc, sigInfo || null, sigFont);
  } catch (sigBlockErr) {
    logDebug("INSERT_SIGNATURE_ERR", String(sigBlockErr));
  }

  sections.forEach(function(section) {
    if (!section) return;
    qrTags.forEach(function(tag) {
      insertQrIntoSection(section, tag, qrBlob, 74, qrFallbackText);
    });
    Object.keys(placeholders).forEach(function(key) {
      const safePattern = escapeRegexForDoc(key);
      const safeVal = String(placeholders[key] || "").replace(/\$/g, "$$$$");
      section.replaceText(safePattern, safeVal);
    });
  });

  doc.saveAndClose();
  return copyFile;
}

function generateAndSendReceipt(maHoSo, eventId, displayName) {
  try {
    const rec = getRecordDetail(maHoSo, eventId);
    if (!rec) throw new Error("Không tìm thấy hồ sơ: " + maHoSo);

    const ctx = resolveContext(eventId);
    const folders = getOrCreateRecordFolders(maHoSo, eventId);
    const filesInfo = getRecordFiles(maHoSo, eventId);
    const botSettings = getBotSettings();
    const docName = "GiayTiepNhan_" + maHoSo;
    const pdfName = "GiayTiepNhan_" + maHoSo + ".pdf";

    // Tạo trước tệp PDF giữ chỗ trên Drive để lấy đúng link rút gọn & mã QR gắn ngay vào mẫu Docs
    let pdfPlaceholder = null;
    let pdfFileId = "";
    let pdfViewUrl = "";
    let pdfDownloadUrl = "";
    let shortPdfUrl = "";
    try {
      pdfPlaceholder = folders.canBoFolder.createFile(Utilities.newBlob("%PDF-1.4\n", MimeType.PDF, pdfName));
      pdfPlaceholder.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
      pdfFileId = pdfPlaceholder.getId();
      pdfViewUrl = buildPrivateDocumentUrl(pdfFileId);
      pdfDownloadUrl = "https://drive.google.com/uc?export=download&id=" + pdfFileId;
      shortPdfUrl = shortenUrlWithIsGd(pdfViewUrl);
    } catch (preErr) {
      logDebug("PDF_PREALLOC_ERR", String(preErr));
    }

    const qrTargetUrl = shortPdfUrl || pdfViewUrl || maHoSo;
    const qrBlob = fetchQrCodeBlob(qrTargetUrl, 220);

    // Ưu tiên: Link Docs riêng của Sự kiện -> Link Docs chung trên Web -> Link Docs trong Code.gs
    const templateUrl = (ctx.eventInfo && ctx.eventInfo.docTemplateUrl)
      ? ctx.eventInfo.docTemplateUrl
      : (botSettings.receiptDocUrl || DEFAULT_RECEIPT_DOC_URL);
    const templateId = extractDocIdFromUrl(templateUrl);

    const sigInfo = rec.signature || getRecordSignature(maHoSo, eventId);
    const sigFont = getEventSignatureFont(eventId);
    let docFile = null;
    if (templateId) {
      const placeholders = buildReceiptPlaceholders(rec, ctx, filesInfo, displayName, folders, { shortPdfUrl: shortPdfUrl, signature: sigInfo });
      docFile = fillGoogleDocTemplate(templateId, docName, folders.canBoFolder, placeholders, qrBlob, shortPdfUrl, filesInfo ? filesInfo.nguoiDan : [], sigInfo, sigFont);
    } else {
      // Dự phòng nếu chưa gắn link Google Docs mẫu
      const nowDate = new Date();
      const ngay = Utilities.formatDate(nowDate, "GMT+7", "dd");
      const thang = Utilities.formatDate(nowDate, "GMT+7", "MM");
      const nam = Utilities.formatDate(nowDate, "GMT+7", "yyyy");
      const unitTitle = ctx.eventInfo ? ("CHƯƠNG TRÌNH / SỰ KIỆN: " + ctx.eventInfo.name.toUpperCase()) : "TIẾP NHẬN & GIẢI QUYẾT THỦ TỤC ĐỊA BÀN DÂN CƯ";

      const doc = DocumentApp.create(docName);
      const body = doc.getBody();
      body.setMarginTop(50);
      body.setMarginBottom(50);
      body.setMarginLeft(60);
      body.setMarginRight(60);

      const styleFont = function(el, size, bold, italic, align) {
        el.setFontFamily("Times New Roman");
        el.setFontSize(size || 13);
        if (bold !== null) el.setBold(!!bold);
        if (italic !== null) el.setItalic(!!italic);
        if (align) el.setAlignment(align);
      };

      const donViCQFallback = (ctx.eventInfo && ctx.eventInfo.donViChuQuan)
        ? ctx.eventInfo.donViChuQuan
        : "ĐOÀN TNCS HỒ CHÍ MINH PHƯỜNG BA ĐÌNH";
      const donViTNFallback = (ctx.eventInfo && ctx.eventInfo.donViTiepNhan)
        ? ctx.eventInfo.donViTiepNhan
        : "CHI ĐOÀN ĐBDC SỐ IV (CHI ĐOÀN 04)";

      const headerTable = body.appendTable([
        [
          donViCQFallback.toUpperCase() + "\n" + donViTNFallback.toUpperCase() + "\n---------------",
          "CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM\nĐộc lập - Tự do - Hạnh phúc\n---------------",
          ""
        ]
      ]);
      headerTable.setBorderWidth(0);
      headerTable.getRow(0).getCell(0).setWidth(195);
      headerTable.getRow(0).getCell(1).setWidth(205);
      headerTable.getRow(0).getCell(2).setWidth(80);
      for (let c = 0; c < 2; c++) {
        const cell = headerTable.getRow(0).getCell(c);
        for (let p = 0; p < cell.getNumChildren(); p++) {
          styleFont(cell.getChild(p).asParagraph(), 10, true, false, DocumentApp.HorizontalAlignment.CENTER);
        }
      }
      if (qrBlob) {
        try {
          const qrCell = headerTable.getRow(0).getCell(2);
          const qrPara = qrCell.getChild(0).asParagraph();
          qrPara.setAlignment(DocumentApp.HorizontalAlignment.RIGHT);
          const qImg = qrPara.appendInlineImage(qrBlob);
          qImg.setWidth(62).setHeight(62);
        } catch (qce) {}
      }

      body.appendParagraph("");
      styleFont(body.appendParagraph("GIẤY BIÊN NHẬN & XÁC NHẬN TIẾP NHẬN HỒ SƠ"), 15, true, false, DocumentApp.HorizontalAlignment.CENTER);
      styleFont(body.appendParagraph(unitTitle), 12, true, false, DocumentApp.HorizontalAlignment.CENTER);
      styleFont(body.appendParagraph("Mã số hồ sơ: " + maHoSo), 12, false, true, DocumentApp.HorizontalAlignment.CENTER);
      body.appendParagraph("");

      styleFont(body.appendParagraph("I. THÔNG TIN TIẾP NHẬN"), 13, true, false, DocumentApp.HorizontalAlignment.LEFT);
      const senderText = displayName ? (displayName + " (Zalo ID: " + rec.chatId + ")") : ("Zalo ID: " + rec.chatId);
      [
        "• Mã hồ sơ tra cứu: " + rec.maHoSo,
        "• Thời gian tiếp nhận: " + rec.thoiGian,
        "• Kênh / Đơn vị tiếp nhận: " + (ctx.eventInfo ? ctx.eventInfo.name : "Hệ thống Chi Đoàn ĐBDC Số IV - Ba Đình"),
        "• Người nộp / Tài khoản Zalo: " + senderText,
        "• Trạng thái hiện tại: " + rec.trangThai,
        "• Link giấy tiếp nhận: " + qrTargetUrl
      ].forEach(function(line) {
        styleFont(body.appendParagraph(line), 12, false, false, DocumentApp.HorizontalAlignment.LEFT);
      });

      body.appendParagraph("");
      styleFont(body.appendParagraph("II. NỘI DUNG HỒ SƠ ĐÃ TIẾP NHẬN"), 13, true, false, DocumentApp.HorizontalAlignment.LEFT);
      if (rec.extraFields && rec.extraFields.length > 0) {
        const rows = [["STT", "Hạng mục thông tin", "Nội dung đã khai báo"]];
        rec.extraFields.forEach(function(ef, idx) {
          rows.push([String(idx + 1), ef.label, ef.value || "(Chưa cung cấp)"]);
        });
        const tbl = body.appendTable(rows);
        tbl.setBorderWidth(1);
        for (let r = 0; r < tbl.getNumRows(); r++) {
          const rowObj = tbl.getRow(r);
          rowObj.getCell(0).setWidth(40);
          rowObj.getCell(1).setWidth(160);
          rowObj.getCell(2).setWidth(270);
          for (let c = 0; c < 3; c++) {
            styleFont(rowObj.getCell(c).getChild(0).asParagraph(), 11, r === 0, false, c === 0 ? DocumentApp.HorizontalAlignment.CENTER : DocumentApp.HorizontalAlignment.LEFT);
          }
        }
      } else {
        styleFont(body.appendParagraph(rec.noiDung), 12, false, false, DocumentApp.HorizontalAlignment.LEFT);
      }

      const fallbackDanFiles = (filesInfo && filesInfo.nguoiDan) ? filesInfo.nguoiDan : [];
      if (fallbackDanFiles.length > 0) {
        body.appendParagraph("");
        styleFont(body.appendParagraph("III. TÀI LIỆU & HÌNH ẢNH ĐÍNH KÈM"), 13, true, false, DocumentApp.HorizontalAlignment.LEFT);
        fallbackDanFiles.forEach(function(f, idx) {
          styleFont(body.appendParagraph((idx + 1) + ". " + f.name + " (" + f.size + ")"), 11, false, false, DocumentApp.HorizontalAlignment.LEFT);
        });
        const fallbackGallery = collectReceiptImageItems(fallbackDanFiles, 12);
        insertImageGalleryIntoContainer(body, -1, fallbackGallery, false);
      }

      body.appendParagraph("");
      const signTable = body.appendTable([
        [
          "CÔNG DÂN\n(Ký, ghi rõ họ tên)",
          "Phường Ba Đình, ngày " + ngay + " tháng " + thang + " năm " + nam + "\nXÁC NHẬN CỦA HỆ THỐNG TIẾP NHẬN\nBAN CHẤP HÀNH CHI ĐOÀN ĐBDC SỐ IV"
        ]
      ]);
      signTable.setBorderWidth(0);
      const leftSigCell = signTable.getRow(0).getCell(0);
      const rightSigCell = signTable.getRow(0).getCell(1);
      leftSigCell.setWidth(220);
      rightSigCell.setWidth(250);
      for (let p = 0; p < leftSigCell.getNumChildren(); p++) {
        styleFont(leftSigCell.getChild(p).asParagraph(), 11, p === 0, p > 0, DocumentApp.HorizontalAlignment.CENTER);
      }
      for (let p = 0; p < rightSigCell.getNumChildren(); p++) {
        styleFont(rightSigCell.getChild(p).asParagraph(), 11, p > 0, p === 0, DocumentApp.HorizontalAlignment.CENTER);
      }
      if (sigInfo && sigInfo.name) {
        _appendHandwrittenSignatureBlock(leftSigCell, -1, sigInfo, true, sigFont);
      }

      doc.saveAndClose();
      docFile = DriveApp.getFileById(doc.getId());
      docFile.moveTo(folders.canBoFolder);
    }

    const pdfBlob = docFile.getAs(MimeType.PDF).setName(pdfName);
    let pdfFile = null;
    if (pdfFileId) {
      const patchRes = UrlFetchApp.fetch(
        "https://www.googleapis.com/upload/drive/v3/files/" + pdfFileId + "?uploadType=media",
        {
          method: "patch",
          headers: { Authorization: "Bearer " + ScriptApp.getOAuthToken() },
          contentType: "application/pdf",
          payload: pdfBlob.getBytes(),
          muteHttpExceptions: true
        }
      );
      if (patchRes.getResponseCode() === 200) {
        pdfFile = pdfPlaceholder;
      } else {
        logDebug("PDF_PATCH_ERR", patchRes.getResponseCode() + " - " + patchRes.getContentText());
        try { pdfPlaceholder.setTrashed(true); } catch (te) {}
      }
    }

    if (!pdfFile) {
      pdfFile = folders.canBoFolder.createFile(pdfBlob);
      pdfFile.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
      pdfFileId = pdfFile.getId();
      pdfViewUrl = buildPrivateDocumentUrl(pdfFileId);
      pdfDownloadUrl = "https://drive.google.com/uc?export=download&id=" + pdfFileId;
      shortPdfUrl = shortenUrlWithIsGd(pdfViewUrl);
    }

    appendChatLog(maHoSo, "Ban Chấp hành (Hệ thống)", "[Đã cấp Giấy tiếp nhận (PDF)] " + pdfName + " - " + pdfViewUrl, eventId);
    _invalidateRecordFilesCache(maHoSo, eventId);

    sendFileToZalo(
      rec.chatId,
      pdfBlob,
      pdfName,
      pdfDownloadUrl,
      "Giấy xác nhận tiếp nhận hồ sơ [" + maHoSo + "] từ Chi Đoàn 04 - Phường Ba Đình.\nXem/tải tài liệu: " + (shortPdfUrl || pdfViewUrl)
    );
    setLastAdminContactRecord(rec.chatId, maHoSo, eventId);

    return { ok: true, fileName: pdfName, pdfUrl: shortPdfUrl || pdfViewUrl, shortPdfUrl: shortPdfUrl || pdfViewUrl };
  } catch (err) {
    logDebug("RECEIPT_GEN_ERR", err.toString());
    return { ok: false, error: err.toString() };
  }
}

function issueReceiptFromWeb(maHoSo, eventId, adminNote) {
  if (adminNote !== undefined) {
    saveAdminNote(maHoSo, eventId, adminNote);
  }
  const res = generateAndSendReceipt(maHoSo, eventId, "");
  if (!res.ok) throw new Error(res.error || "Không tạo được Giấy tiếp nhận.");
  return res;
}

function sendPhoto(chatId, photoUrl, caption) {
  let finalPhotoUrl = String(photoUrl || "").trim();
  const driveMatch = finalPhotoUrl.match(/https:\/\/drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]+)/);
  if (driveMatch) {
    finalPhotoUrl = "https://drive.google.com/uc?export=view&id=" + driveMatch[1];
  }
  const url = getBaseUrl() + "/sendPhoto";
  const payload = {
    chat_id: String(chatId),
    photo: finalPhotoUrl,
    caption: String(caption || "").substring(0, 2000)
  };
  const options = {
    method: "post",
    contentType: "application/json",
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  };
  const res = UrlFetchApp.fetch(url, options);
  try {
    const json = JSON.parse(res.getContentText());
    if (!json.ok) {
      logDebug("SEND_PHOTO_ERR", res.getContentText());
      if (caption) sendMessage(chatId, caption);
    }
  } catch (e) {
    if (caption) sendMessage(chatId, caption);
  }
}

// ================= RÚT GỌN & GIẢI MÃ LIÊN KẾT IS.GD (CÓ CACHE + FALLBACK AN TOÀN) =================
function shortenUrlWithIsGd(longUrl) {
  const raw = String(longUrl || "").trim();
  if (!/^https?:\/\//i.test(raw)) return raw;
  if (/^https?:\/\/(?:is\.gd|v\.gd|tinyurl\.com)\//i.test(raw)) return raw;

  let cKey = "";
  let cache = null;
  try {
    const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, raw);
    cKey = "ISGD_" + Utilities.base64EncodeWebSafe(digest);
    cache = CacheService.getScriptCache();
    const hit = cache.get(cKey);
    if (hit && /^https?:\/\/(?:is\.gd|v\.gd|tinyurl\.com)\//i.test(hit)) return hit;
  } catch (e) {}

  const providers = [
    {
      url: "https://is.gd/create.php?format=simple&url=" + encodeURIComponent(raw),
      rx: /^https?:\/\/is\.gd\/[a-zA-Z0-9_-]+$/i
    },
    {
      url: "https://v.gd/create.php?format=simple&url=" + encodeURIComponent(raw),
      rx: /^https?:\/\/v\.gd\/[a-zA-Z0-9_-]+$/i
    },
    {
      url: "https://tinyurl.com/api-create.php?url=" + encodeURIComponent(raw),
      rx: /^https?:\/\/tinyurl\.com\/[a-zA-Z0-9_-]+$/i
    }
  ];

  let lastErr = "";
  for (let p = 0; p < providers.length; p++) {
    // Mạch ngắt lỗi (Circuit Breaker): nếu nhà cung cấp vừa lỗi trong 5 phút qua -> bỏ qua ngay, sang provider kế tiếp
    try {
      if (cache && cache.get("SHORT_SKIP_" + p)) continue;
    } catch (ceSkip) {}
    try {
      const res = UrlFetchApp.fetch(providers[p].url, { method: "get", muteHttpExceptions: true });
      if (res.getResponseCode() === 200) {
        const shortUrl = String(res.getContentText() || "").trim();
        if (providers[p].rx.test(shortUrl)) {
          try {
            if (cache && cKey) {
              cache.put(cKey, shortUrl, 21600);
              cache.put("ISGD_REV_" + shortUrl.toLowerCase(), raw, 21600);
            }
          } catch (ce) {}
          return shortUrl;
        }
        lastErr = "BODY:" + shortUrl;
      } else {
        lastErr = "HTTP_" + res.getResponseCode();
      }
      try { if (cache) cache.put("SHORT_SKIP_" + p, "1", 300); } catch (ceMark) {}
    } catch (err) {
      lastErr = String(err);
      try { if (cache) cache.put("SHORT_SKIP_" + p, "1", 300); } catch (ceMark2) {}
    }
  }

  if (lastErr) logDebug("SHORTURL_ALL_FAILED", lastErr + " | " + raw);
  return raw;
}

function resolveIsGdUrl(maybeShortUrl) {
  let raw = String(maybeShortUrl || "").trim();
  if (!raw) return "";
  if (/^(?:is\.gd|v\.gd)\/[a-zA-Z0-9_-]+/i.test(raw)) {
    raw = "https://" + raw;
  }
  const m = raw.match(/https?:\/\/(?:is\.gd|v\.gd)\/[a-zA-Z0-9_-]+/i);
  if (!m) return raw;
  const shortUrl = m[0];

  let cache = null;
  const revKey = "ISGD_REV_" + shortUrl.toLowerCase();
  try {
    cache = CacheService.getScriptCache();
    const cachedTarget = cache.get(revKey);
    if (cachedTarget) return cachedTarget;
  } catch (e) {}

  try {
    const res = UrlFetchApp.fetch(shortUrl, {
      method: "get",
      followRedirects: false,
      muteHttpExceptions: true
    });
    const code = res.getResponseCode();
    if (code >= 300 && code < 400) {
      const headers = res.getHeaders() || {};
      const loc = headers.Location || headers.location || "";
      if (loc) {
        try { if (cache) cache.put(revKey, String(loc), 21600); } catch (ce) {}
        return String(loc);
      }
    }
  } catch (err) {
    logDebug("ISGD_RESOLVE_ERR", String(err));
  }

  return shortUrl;
}

function fetchQrCodeBlob(qrData, sizePx) {
  const txt = String(qrData || "").trim();
  if (!txt) return null;
  const px = Number(sizePx || 220);
  const providers = [
    "https://api.qrserver.com/v1/create-qr-code/?size=" + px + "x" + px + "&margin=4&data=" + encodeURIComponent(txt),
    "https://quickchart.io/qr?size=" + px + "&margin=1&text=" + encodeURIComponent(txt)
  ];
  for (let i = 0; i < providers.length; i++) {
    try {
      const res = UrlFetchApp.fetch(providers[i], { method: "get", muteHttpExceptions: true });
      if (res.getResponseCode() === 200) {
        const blob = res.getBlob();
        if (blob && blob.getBytes().length > 100) {
          return blob.setName("qr_hoso.png");
        }
      }
    } catch (e) {}
  }
  return null;
}

function buildShortUploadUrl(maHoSo, eventId) {
  const ma = String(maHoSo || "").trim();
  if (!ma) return "";
  const ev = String(eventId || "DEFAULT").trim() || "DEFAULT";
  const fullUrl = WEBHOOK_URL + "?page=nop-file&ma=" + encodeURIComponent(ma) + "&event=" + encodeURIComponent(ev);
  return shortenUrlWithIsGd(fullUrl);
}

// ================= GỬI TIN NHẮN QUA ZALO BOT API =================
function sendMessage(chatId, text) {
  const url = getBaseUrl() + "/sendMessage";
  const payload = { chat_id: String(chatId), text: text };
  const options = {
    method: "post",
    contentType: "application/json",
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  };
  UrlFetchApp.fetch(url, options);
}

// ================= KÍCH HOẠT QUYỀN GOOGLE DOCS (CHẠY 1 LẦN TRONG EDITOR) =================
function kichHoatQuyenDocs() {
  const id = extractDocIdFromUrl(DEFAULT_RECEIPT_DOC_URL);
  if (id) {
    const doc = DocumentApp.openById(id);
    Logger.log("Đã kết nối thành công Google Docs mẫu: " + doc.getName());
  } else {
    const d = DocumentApp.create("Test_Quyen_Docs");
    DriveApp.getFileById(d.getId()).setTrashed(true);
    Logger.log("Đã kích hoạt thành công quyền Google Docs!");
  }
}

// ================= ĐĂNG KÝ WEBHOOK =================
function setWebhook() {
  const url = getBaseUrl() + "/setWebhook";
  const payload = { url: WEBHOOK_URL, secret_token: getSignatureSecret() };
  const options = {
    method: "post",
    contentType: "application/json",
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  };
  const response = UrlFetchApp.fetch(url, options);
  Logger.log("setWebhook: " + response.getContentText());
}
