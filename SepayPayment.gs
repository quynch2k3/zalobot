// ================= THANH TOÁN QR VIETQR (CHUYỂN KHOẢN NGÂN HÀNG) =================
// Quy trình thủ công - KHÔNG cần API token / webhook / kết nối SePay:
// 1. Tạo ảnh QR VietQR từ tài khoản ngân hàng của Chi Đoàn (mặc định chỉ ảnh QR - qronly)
// 2. Gửi ảnh QR qua Zalo cho người dân
// 3. Người dân chuyển khoản và gửi lại biên lai / xác nhận qua tin nhắn Zalo
//    -> hệ thống tự đánh dấu "Đã nhận biên lai - chờ kiểm tra" và nhắn người dân chờ
// 4. Cán bộ kiểm tra biên lai / tài khoản ngân hàng rồi bấm "Xác nhận đã thanh toán"
//    -> hệ thống ghi nhật ký, lưu lịch sử hồ sơ và báo Zalo cho người dân

var SEPAY_QR_ENDPOINT = "https://vietqr.app/img";
var SEPAY_PAYMENT_SHEET = "ThanhToan";
var SEPAY_ALLOWED_TEMPLATES = { qronly: 1, compact: 1, standee: 1 };

var SEPAY_STATUS_PENDING = "Chờ thanh toán";
var SEPAY_STATUS_SENT = "Đã gửi QR";
var SEPAY_STATUS_RECEIPT = "Đã nhận biên lai - chờ kiểm tra";
var SEPAY_STATUS_PAID = "Đã thanh toán";
var SEPAY_STATUS_REPLACED = "Đã thay thế";

var SEPAY_PAYMENT_HEADERS = [
  "Thời gian", "Mã đơn", "Mã hồ sơ", "Số tiền", "Nội dung CK",
  "Chat ID", "Trạng thái", "Xác nhận / Mã GD", "Biên lai / Ghi chú", "Sự kiện"
];

function getSepayConfig() {
  var props = PropertiesService.getScriptProperties();
  return {
    bank: String(props.getProperty("SEPAY_BANK") || "").trim(),
    accountNumber: String(props.getProperty("SEPAY_ACCOUNT_NUMBER") || "").trim(),
    accountName: String(props.getProperty("SEPAY_ACCOUNT_NAME") || "").trim(),
    qrTemplate: String(props.getProperty("SEPAY_QR_TEMPLATE") || "qronly").trim() || "qronly"
  };
}

function getSepayConfigForAdmin() {
  var cfg = getSepayConfig();
  return {
    bank: cfg.bank,
    accountNumber: cfg.accountNumber,
    accountName: cfg.accountName,
    qrTemplate: SEPAY_ALLOWED_TEMPLATES[cfg.qrTemplate] ? cfg.qrTemplate : "qronly"
  };
}

function saveSepayConfig(payload) {
  var p = payload || {};
  var props = PropertiesService.getScriptProperties();
  if (p.bank !== undefined) props.setProperty("SEPAY_BANK", String(p.bank || "").trim());
  if (p.accountNumber !== undefined) props.setProperty("SEPAY_ACCOUNT_NUMBER", String(p.accountNumber || "").trim());
  if (p.accountName !== undefined) props.setProperty("SEPAY_ACCOUNT_NAME", String(p.accountName || "").trim());
  if (p.qrTemplate !== undefined) {
    var tpl = String(p.qrTemplate || "").trim().toLowerCase();
    props.setProperty("SEPAY_QR_TEMPLATE", SEPAY_ALLOWED_TEMPLATES[tpl] ? tpl : "qronly");
  }
  // Dọn cấu hình API / webhook cũ (không còn sử dụng)
  try {
    props.deleteProperty("SEPAY_API_TOKEN");
    props.deleteProperty("SEPAY_WEBHOOK_TOKEN");
  } catch (e) {}
  return { ok: true };
}

/**
 * Sinh link ảnh QR VietQR động từ tài khoản ngân hàng đã cấu hình.
 * template=qronly: chỉ ảnh QR; compact: kèm logo; standee: bố cục in quầy.
 */
function buildVietQrImageUrl(amount, description, cfg) {
  var c = cfg || getSepayConfig();
  if (!c.accountNumber || !c.bank) return "";
  var url = SEPAY_QR_ENDPOINT +
    "?acc=" + encodeURIComponent(c.accountNumber) +
    "&bank=" + encodeURIComponent(c.bank);
  var amt = Math.round(Number(amount) || 0);
  if (amt > 0) url += "&amount=" + encodeURIComponent(String(amt));
  var des = String(description || "").substring(0, 94);
  if (des) url += "&des=" + encodeURIComponent(des);
  var tpl = SEPAY_ALLOWED_TEMPLATES[c.qrTemplate] ? c.qrTemplate : "qronly";
  url += "&template=" + encodeURIComponent(tpl);
  if (tpl !== "qronly" && c.accountName) {
    url += "&holder=" + encodeURIComponent(c.accountName) + "&showinfo=true&fullacc=true";
  }
  return url;
}

// ================= NHẬT KÝ THANH TOÁN (SHEET "ThanhToan") =================
function _getOrCreatePaymentLogSheet() {
  var ss = getOrCreateSpreadsheet();
  var sheet = ss.getSheetByName(SEPAY_PAYMENT_SHEET);
  if (!sheet) sheet = ss.insertSheet(SEPAY_PAYMENT_SHEET);
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(SEPAY_PAYMENT_HEADERS);
    sheet.getRange(1, 1, 1, SEPAY_PAYMENT_HEADERS.length).setFontWeight("bold").setBackground("#f0f0f0");
  } else if (sheet.getLastColumn() < SEPAY_PAYMENT_HEADERS.length) {
    sheet.getRange(1, SEPAY_PAYMENT_HEADERS.length).setValue("Sự kiện").setFontWeight("bold").setBackground("#f0f0f0");
  }
  return sheet;
}

function _appendPaymentRowRaw(sheet, row) {
  var r = sheet.getLastRow() + 1;
  var out = Array.isArray(row) ? row.slice() : [];
  while (out.length < SEPAY_PAYMENT_HEADERS.length) out.push("");
  sheet.getRange(r, 1, 1, SEPAY_PAYMENT_HEADERS.length).setValues([out.slice(0, SEPAY_PAYMENT_HEADERS.length)]);
  sheet.getRange(r, 1).setNumberFormat("@");
  sheet.getRange(r, 2).setNumberFormat("@");
  sheet.getRange(r, 6).setNumberFormat("@");
  sheet.getRange(r, 8).setNumberFormat("@");
  sheet.getRange(r, 9).setNumberFormat("@");
  sheet.getRange(r, 10).setNumberFormat("@");
  return r;
}

function _appendPaymentLog(row) {
  try {
    return withScriptLock(function() {
      return _appendPaymentRowRaw(_getOrCreatePaymentLogSheet(), row);
    });
  } catch (e) {
    logDebug("SEPAY_LOG_ERR", String(e));
    return -1;
  }
}

function _paymentRowToInfo(rowData, cfg) {
  var c = cfg || getSepayConfig();
  var status = String(rowData[6] || "").trim() || SEPAY_STATUS_PENDING;
  var amount = Number(rowData[3] || 0) || 0;
  var orderInfo = String(rowData[4] || "");
  var qrImageUrl = "";
  try { qrImageUrl = buildVietQrImageUrl(amount, orderInfo, c); } catch (e) {}
  return {
    ok: true,
    found: true,
    env: "VIETQR",
    orderId: String(rowData[1] || ""),
    maHoSo: String(rowData[2] || ""),
    amount: amount,
    orderInfo: orderInfo,
    chatId: String(rowData[5] || ""),
    status: status,
    paid: status === SEPAY_STATUS_PAID,
    confirmInfo: String(rowData[7] || ""),
    receiptLog: String(rowData[8] || ""),
    eventId: String(rowData[9] || ""),
    createdAt: String(rowData[0] || ""),
    bank: c.bank,
    accountNumber: c.accountNumber,
    accountName: c.accountName,
    qrCodeUrl: qrImageUrl,
    qrSource: qrImageUrl,
    qrImageUrl: qrImageUrl,
    payUrl: ""
  };
}

function _resolveEventIdForPayment(maHoSo, eventHint) {
  var ma = String(maHoSo || "").trim();
  var hint = String(eventHint || "").trim();
  if (ma) {
    // Ưu tiên tiền tố mã hồ sơ trùng ID sự kiện (VD SK01-0001 -> SK01)
    var prefix = ma.split("-")[0];
    if (prefix && prefix.toUpperCase() !== "HS") {
      try {
        if (typeof findEventById === "function" && findEventById(prefix)) return prefix;
      } catch (e) {}
    }
  }
  if (hint && hint !== "DEFAULT") return hint;
  if (ma) {
    try {
      var hit = _lookupExactRecordByCode(ma, hint, "Thanh toán");
      if (hit && hit.eventId) return hit.eventId;
    } catch (e2) {}
  }
  return hint || "DEFAULT";
}

function _rememberPaymentRequest(info) {
  try {
    var props = PropertiesService.getScriptProperties();
    var payload = JSON.stringify({
      orderId: info.orderId || "",
      maHoSo: info.maHoSo || "",
      chatId: info.chatId || "",
      eventId: info.eventId || "DEFAULT",
      amount: info.amount || 0,
      content: info.orderInfo || "",
      at: Date.now()
    });
    if (info.maHoSo) props.setProperty("PAY_LAST_" + info.maHoSo, payload);
    if (info.chatId) props.setProperty("PAY_LAST_CHAT_" + info.chatId, payload);
    if (info.orderId) props.setProperty("PAY_LAST_ORDER_" + info.orderId, payload);
  } catch (e) {}
}

function _getRememberedPayment(key) {
  if (!key) return null;
  try {
    var raw = PropertiesService.getScriptProperties().getProperty("PAY_LAST_" + key);
    return raw ? JSON.parse(raw) : null;
  } catch (e) {
    return null;
  }
}

/**
 * Tạo yêu cầu thanh toán VietQR: sinh link ảnh QR, lưu nhật ký và ghi nhớ ngữ cảnh hồ sơ.
 * @param {Object} params { amount, orderInfo, maHoSo, chatId, eventId }
 */
function createSepayQrPayment(params) {
  try {
    var p = params || {};
    var cfg = getSepayConfig();
    if (!cfg.accountNumber || !cfg.bank) {
      return { ok: false, error: "Chưa cấu hình Số tài khoản và Ngân hàng nhận tiền. Vào mục 'Thanh toán QR' để nhập trước." };
    }
    var amountNum = Math.max(1000, Math.round(Number(p.amount || 10000)));
    var maHoSoClean = String(p.maHoSo || "").trim().replace(/[^a-zA-Z0-9_-]/g, "");
    var orderId = (maHoSoClean ? (maHoSoClean + "_") : "CD04_") + "PAY_" + Date.now();
    var orderInfo = String(p.orderInfo || "").trim() || ((maHoSoClean ? maHoSoClean + " " : "") + "THANH TOAN");
    orderInfo = orderInfo.substring(0, 94);
    var qrImageUrl = buildVietQrImageUrl(amountNum, orderInfo, cfg);
    var chatId = String(p.chatId || "").trim();
    var eventId = _resolveEventIdForPayment(maHoSoClean, p.eventId || "DEFAULT");
    var createdAt = _fmtDateFastGmt7(new Date(), true);

    var info = {
      ok: true,
      env: "VIETQR",
      orderId: orderId,
      amount: amountNum,
      orderInfo: orderInfo,
      maHoSo: maHoSoClean,
      chatId: chatId,
      eventId: eventId,
      status: SEPAY_STATUS_PENDING,
      paid: false,
      receiptLog: "",
      confirmInfo: "",
      bank: cfg.bank,
      accountNumber: cfg.accountNumber,
      accountName: cfg.accountName,
      qrCodeUrl: qrImageUrl,
      qrSource: qrImageUrl,
      qrImageUrl: qrImageUrl,
      payUrl: "",
      createdAt: createdAt
    };

    withScriptLock(function() {
      var sheet = _getOrCreatePaymentLogSheet();
      // Các yêu cầu cũ chưa thanh toán của cùng hồ sơ -> đánh dấu đã thay thế
      if (maHoSoClean) {
        var last = sheet.getLastRow();
        if (last > 1) {
          var rows = sheet.getRange(2, 1, last - 1, 10).getValues();
          for (var i = 0; i < rows.length; i++) {
            var st = String(rows[i][6] || "").trim();
            if (String(rows[i][2] || "").trim() === maHoSoClean &&
                (st === SEPAY_STATUS_PENDING || st === SEPAY_STATUS_SENT)) {
              sheet.getRange(i + 2, 7).setValue(SEPAY_STATUS_REPLACED);
            }
          }
        }
      }
      _appendPaymentRowRaw(sheet, [
        createdAt, orderId, maHoSoClean, amountNum, orderInfo, chatId,
        SEPAY_STATUS_PENDING, "", "", eventId
      ]);
    });

    _rememberPaymentRequest(info);
    return info;
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

/**
 * Gửi ảnh QR VietQR qua Zalo cho người dân và cập nhật trạng thái "Đã gửi QR".
 */
function sendSepayQrToZalo(chatId, paymentInfo) {
  try {
    var cid = String(chatId || "").trim();
    if (!cid) return { ok: false, error: "Thiếu Chat ID Zalo người nhận." };
    var info = paymentInfo || {};
    var cfg = getSepayConfig();
    var qrImg = String(info.qrImageUrl || info.qrCodeUrl || "").trim();
    if (!qrImg && info.amount && info.orderInfo) qrImg = buildVietQrImageUrl(info.amount, info.orderInfo, cfg);
    if (!qrImg) return { ok: false, error: "Không có dữ liệu mã QR để gửi." };

    // Nếu đơn đã được xác nhận thanh toán thì không gửi lại QR nữa
    try {
      var preOid = String(info.orderId || "").trim();
      if (preOid) {
        var preSheet = _getOrCreatePaymentLogSheet();
        var preLast = preSheet.getLastRow();
        if (preLast > 1) {
          var preRows = preSheet.getRange(2, 1, preLast - 1, 10).getValues();
          for (var pi = preRows.length - 1; pi >= 0; pi--) {
            if (String(preRows[pi][1] || "").trim() === preOid) {
              if (String(preRows[pi][6] || "").trim() === SEPAY_STATUS_PAID) {
                return { ok: false, error: "Đơn thanh toán này đã được xác nhận. Không thể gửi lại mã QR." };
              }
              break;
            }
          }
        }
      }
    } catch (preErr) {}

    var bank = info.bank || cfg.bank;
    var acc = info.accountNumber || cfg.accountNumber;
    var accName = info.accountName || cfg.accountName;
    var amountFormatted = Number(info.amount || 0).toLocaleString("vi-VN") + " đ";
    var lines = [
      "💳 YÊU CẦU THANH TOÁN CHUYỂN KHOẢN (VIETQR)",
      "• Số tiền: " + amountFormatted,
      "• Nội dung: " + (info.orderInfo || "Thanh toán hồ sơ")
    ];
    if (bank) lines.push("• Ngân hàng: " + bank);
    if (acc) lines.push("• Số TK: " + acc);
    if (accName) lines.push("• Chủ TK: " + accName);
    if (info.maHoSo) lines.push("• Mã hồ sơ: " + info.maHoSo);
    lines.push("");
    lines.push("Quý khách quét mã QR ở trên bằng ứng dụng ngân hàng bất kỳ (hỗ trợ VietQR) và chuyển khoản đúng số tiền + nội dung.");
    lines.push("Sau khi chuyển khoản, vui lòng GỬI LẠI BIÊN LAI / CHỨNG TỪ chuyển khoản ngay trong cuộc trò chuyện này để Chi Đoàn kiểm tra và xác nhận thanh toán nhé. Cảm ơn bạn!");

    var caption = lines.join("\n");
    var sentVia = "";
    if (typeof sendPhoto === "function") {
      sendPhoto(cid, qrImg, caption);
      sentVia = "sendPhoto";
    } else if (typeof sendMessage === "function") {
      sendMessage(cid, caption + "\nẢnh QR: " + qrImg);
      sentVia = "sendMessage";
    } else {
      return { ok: false, error: "Không tìm thấy hàm gửi tin nhắn Zalo." };
    }

    var newStatus = SEPAY_STATUS_SENT;
    var updatedPayment = null;
    try {
      var oid = String(info.orderId || "").trim();
      if (oid) {
        withScriptLock(function() {
          var sheet = _getOrCreatePaymentLogSheet();
          var last = sheet.getLastRow();
          if (last <= 1) return;
          var rows = sheet.getRange(2, 1, last - 1, 10).getValues();
          for (var i = rows.length - 1; i >= 0; i--) {
            if (String(rows[i][1] || "").trim() === oid) {
              var st = String(rows[i][6] || "").trim();
              if (st === SEPAY_STATUS_PENDING || st === SEPAY_STATUS_SENT || !st) {
                sheet.getRange(i + 2, 7).setValue(SEPAY_STATUS_SENT);
                if (!String(rows[i][5] || "").trim()) {
                  sheet.getRange(i + 2, 6).setNumberFormat("@").setValue(cid);
                  rows[i][5] = cid;
                }
                rows[i][6] = SEPAY_STATUS_SENT;
                newStatus = SEPAY_STATUS_SENT;
              } else {
                newStatus = st;
              }
              updatedPayment = _paymentRowToInfo(rows[i]);
              break;
            }
          }
        });
      }
    } catch (ue) {
      logDebug("SEPAY_UPDATE_SENT_ERR", String(ue));
    }
    if (updatedPayment) updatedPayment.eventId = _resolveEventIdForPayment(updatedPayment.maHoSo, updatedPayment.eventId || info.eventId);

    return {
      ok: true,
      sentVia: sentVia,
      qrImageUrl: qrImg,
      status: newStatus,
      payment: updatedPayment
    };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

/**
 * Nhận diện tin nhắn văn bản có phải là xác nhận / gửi biên lai thanh toán.
 */
function isSepayReceiptText(text) {
  var raw = String(text || "").trim();
  if (!raw) return false;
  var t = raw.toLowerCase();
  if (t.length > 400) t = t.substring(0, 400);
  if (/^(menu|\/start|hi|hello|xin chào|xin chao|thoát|thoat|quay lại|quay lai|hủy|huy|hồ sơ|ho so)\b/.test(t)) return false;
  var hasStrong = /(biên lai|bien lai|biên nhận|bien nhan|chứng từ|chung tu|xứng từ|xung tu|đã chuyển|da chuyen|đã ck(\s|$|[.,!])|da ck(\s|$|[.,!])|ck rồi|ck roi|ck xong|chuyển rồi|chuyen roi|chuyển khoản rồi|chuyen khoan roi|chuyển tiền rồi|chuyen tien roi|đã thanh toán|da thanh toan|thanh toán rồi|thanh toan roi|thanh toán xong|thanh toan xong|đã nộp|da nop|đã gửi biên lai|da gui bien lai|gửi biên lai|gui bien lai|xác nhận thanh toán|xac nhan thanh toan|xác nhận đã chuyển|xac nhan da chuyen|đã chuyển khoản|da chuyen khoan|chuyển khoản xong|chuyen khoan xong)/i;
  if (!hasStrong.test(t)) return false;
  // Bỏ qua câu hỏi / hướng dẫn chung
  if (/(hướng dẫn|huong dan|bao giờ|bao gio|như thế nào|nhu the nao|ở đâu|o dau|\?)/.test(t) &&
      !/(đã chuyển|da chuyen|đã ck|da ck|đã thanh toán|da thanh toan|đã nộp|da nop|gửi biên lai|gui bien lai|biên lai|bien lai)/.test(t)) {
    return false;
  }
  return true;
}

/**
 * Đánh dấu nhật ký thanh toán là "Đã nhận biên lai - chờ kiểm tra".
 * @param {string} chatId
 * @param {string} maHoSo (có thể rỗng -> tìm theo chatId)
 * @param {string} eventId
 * @param {Object} info { type: "text"|"media", text, fileName, fileUrl }
 * @param {string} displayName
 */
function _markSepayReceipt(chatId, maHoSo, eventId, info, displayName) {
  try {
    var cid = String(chatId || "").trim();
    var ma = String(maHoSo || "").trim();
    var payload = info || {};
    var isMedia = payload.type === "media";

    var result = withScriptLock(function() {
      var sheet = _getOrCreatePaymentLogSheet();
      var last = sheet.getLastRow();
      if (last <= 1) return null;
      var rows = sheet.getRange(2, 1, last - 1, 10).getValues();
      var targetIdx = -1;

      // Ưu tiên tìm theo mã hồ sơ
      if (ma) {
        for (var i = rows.length - 1; i >= 0; i--) {
          var st = String(rows[i][6] || "").trim();
          var eligible = (st === SEPAY_STATUS_SENT || st === SEPAY_STATUS_RECEIPT);
          if (!eligible) continue;
          if (!isMedia && st === SEPAY_STATUS_RECEIPT) continue;
          if (String(rows[i][2] || "").trim() === ma) { targetIdx = i; break; }
        }
      }
      // Tìm theo chatId
      if (targetIdx === -1 && cid) {
        for (var j = rows.length - 1; j >= 0; j--) {
          var st2 = String(rows[j][6] || "").trim();
          var eligible2 = (st2 === SEPAY_STATUS_SENT || st2 === SEPAY_STATUS_RECEIPT);
          if (!eligible2) continue;
          if (!isMedia && st2 === SEPAY_STATUS_RECEIPT) continue;
          if (String(rows[j][5] || "").trim() === cid) { targetIdx = j; break; }
        }
      }
      if (targetIdx === -1) return null;

      var row = rows[targetIdx];
      var curStatus = String(row[6] || "").trim();
      var firstReceipt = curStatus !== SEPAY_STATUS_RECEIPT;
      var now = _fmtDateFastGmt7(new Date(), true);
      var line = isMedia
        ? ("[Biên lai/tệp lúc " + now + "] " + (payload.fileName || "Tệp đính kèm") + (payload.fileUrl ? (" - " + payload.fileUrl) : ""))
        : ("[Tin nhắn xác nhận lúc " + now + "] " + String(payload.text || "").substring(0, 500));
      var oldLog = String(row[8] || "");
      var newLog = (oldLog ? oldLog + "\n" : "") + line;
      if (newLog.length > 4500) newLog = newLog.slice(-4500);

      if (firstReceipt) sheet.getRange(targetIdx + 2, 7).setValue(SEPAY_STATUS_RECEIPT);
      sheet.getRange(targetIdx + 2, 9).setNumberFormat("@").setValue(newLog);

      var rowCopy = row.slice();
      rowCopy[6] = SEPAY_STATUS_RECEIPT;
      rowCopy[8] = newLog;
      return {
        marked: true,
        firstReceipt: firstReceipt,
        orderId: String(row[1] || ""),
        maHoSo: String(row[2] || ""),
        amount: Number(row[3] || 0),
        orderInfo: String(row[4] || ""),
        chatId: String(row[5] || "") || cid,
        eventId: String(row[9] || ""),
        info: _paymentRowToInfo(rowCopy)
      };
    });

    if (!result) return null;
    var evId = _resolveEventIdForPayment(result.maHoSo, result.eventId || eventId);
    result.eventId = evId;
    result.info.eventId = evId;

    if (!isMedia && result.maHoSo && typeof appendChatLog === "function") {
      try {
        var sender = displayName ? (String(displayName) + " (Zalo)") : "Người dân / Đoàn viên (Zalo)";
        appendChatLog(result.maHoSo, sender, String(payload.text || ""), evId);
      } catch (le) {}
    }
    if (result.firstReceipt) {
      if (result.maHoSo && typeof appendChatLog === "function") {
        try {
          appendChatLog(result.maHoSo, "Hệ thống Thanh toán (VietQR)", "[Đã nhận biên lai/xác nhận thanh toán - chờ cán bộ kiểm tra]", evId);
        } catch (le2) {}
      }
      if (result.chatId && typeof sendMessage === "function") {
        try {
          sendMessage(
            result.chatId,
            "📨 Đã nhận biên lai/xác nhận thanh toán của bạn" +
            (result.maHoSo ? (" cho hồ sơ [" + result.maHoSo + "]") : "") + ".\n" +
            "Cán bộ Chi Đoàn sẽ kiểm tra và xác nhận thanh toán sớm nhất. Bạn vui lòng chờ trong giây lát nhé!"
          );
        } catch (se) {}
      }
    }
    return result;
  } catch (err) {
    logDebug("SEPAY_RECEIPT_ERR", String(err));
    return null;
  }
}

/**
 * Hook từ doPost khi người dân nhắn tin văn bản: phát hiện xác nhận / gửi biên lai.
 * Trả về true nếu đã xử lý (doPost dừng luồng xử lý thông thường).
 */
function maybeMarkPaymentReceiptFromText(chatId, text, eventId, displayName) {
  try {
    if (!isSepayReceiptText(text)) return false;
    var res = _markSepayReceipt(chatId, "", eventId, { type: "text", text: text }, displayName);
    return Boolean(res && res.marked);
  } catch (e) {
    logDebug("SEPAY_RECEIPT_TEXT_ERR", String(e));
    return false;
  }
}

/**
 * Hook từ pipeline media: phát hiện người dân gửi ảnh/tệp biên lai.
 */
function maybeMarkPaymentReceiptFromMedia(chatId, maHoSo, eventId, info) {
  try {
    var res = _markSepayReceipt(chatId, maHoSo, eventId, {
      type: "media",
      fileName: (info && info.fileName) || "",
      fileUrl: (info && info.fileUrl) || ""
    }, "");
    return Boolean(res && res.marked);
  } catch (e) {
    logDebug("SEPAY_RECEIPT_MEDIA_ERR", String(e));
    return false;
  }
}

/**
 * Lấy yêu cầu thanh toán mới nhất của hồ sơ (dùng hiển thị trong trang chi tiết hồ sơ).
 */
function getSepayLatestPaymentForRecord(maHoSo, eventId) {
  try {
    var ma = String(maHoSo || "").trim();
    if (!ma) return null;
    var sheet = _getOrCreatePaymentLogSheet();
    var last = sheet.getLastRow();
    if (last <= 1) return null;
    var rows = sheet.getRange(2, 1, last - 1, 10).getValues();
    for (var i = rows.length - 1; i >= 0; i--) {
      if (String(rows[i][2] || "").trim() === ma) {
        var info = _paymentRowToInfo(rows[i]);
        var ev = String(rows[i][9] || "").trim();
        if (!ev) ev = _resolveEventIdForPayment(ma, eventId || "");
        info.eventId = ev || "DEFAULT";
        return info;
      }
    }
    return null;
  } catch (e) {
    logDebug("SEPAY_GET_LATEST_ERR", String(e));
    return null;
  }
}

function _sepStatusMessage(status) {
  var st = String(status || "").trim();
  if (st === SEPAY_STATUS_PAID) return "Đã thanh toán (cán bộ đã xác nhận).";
  if (st === SEPAY_STATUS_RECEIPT) return "Người dân đã gửi biên lai/xác nhận - chờ cán bộ kiểm tra và xác nhận.";
  if (st === SEPAY_STATUS_SENT) return "Đã gửi mã QR qua Zalo - chờ người dân chuyển khoản và gửi lại biên lai.";
  if (st === SEPAY_STATUS_REPLACED) return "Yêu cầu này đã được thay thế bằng mã QR mới.";
  if (st === SEPAY_STATUS_PENDING) return "Đã tạo mã QR - chưa gửi cho người dân.";
  return st || "Chưa có yêu cầu thanh toán.";
}

/**
 * Tra cứu trạng thái thanh toán trong nhật ký nội bộ (không gọi API bên ngoài).
 */
function querySepayPaymentStatus(orderId, maHoSo, eventId) {
  try {
    var oid = String(orderId || "").trim();
    var ma = String(maHoSo || "").trim();
    var sheet = _getOrCreatePaymentLogSheet();
    var last = sheet.getLastRow();
    var found = null;
    if (last > 1) {
      var rows = sheet.getRange(2, 1, last - 1, 10).getValues();
      if (oid) {
        for (var i = rows.length - 1; i >= 0; i--) {
          if (String(rows[i][1] || "").trim() === oid) { found = rows[i]; break; }
        }
      }
      if (!found && ma) {
        for (var j = rows.length - 1; j >= 0; j--) {
          if (String(rows[j][2] || "").trim() === ma) { found = rows[j]; break; }
        }
      }
    }
    if (!found) {
      return { ok: true, found: false, paid: false, status: "", message: "Chưa có yêu cầu thanh toán." };
    }
    var info = _paymentRowToInfo(found);
    if (!info.eventId || info.eventId === "DEFAULT") {
      info.eventId = _resolveEventIdForPayment(info.maHoSo, eventId || "");
    }
    return {
      ok: true,
      found: true,
      paid: info.paid,
      status: info.status,
      payment: info,
      message: _sepStatusMessage(info.status)
    };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

/**
 * Cán bộ xác nhận thủ công đã nhận thanh toán:
 * - Cập nhật nhật ký -> "Đã thanh toán"
 * - Ghi lịch sử trao đổi hồ sơ
 * - Gửi tin nhắn xác nhận qua Zalo cho người dân
 */
function confirmSepayPayment(orderId, maHoSo, eventId, sessionToken) {
  try {
    var oid = String(orderId || "").trim();
    var ma = String(maHoSo || "").trim();
    if (!oid && !ma) return { ok: false, error: "Thiếu mã đơn hoặc mã hồ sơ." };

    var confirmedBy = "Cán bộ";
    try {
      if (typeof verifyAdminSessionToken === "function") {
        var auth = verifyAdminSessionToken(sessionToken);
        if (auth && auth.ok && auth.user) {
          confirmedBy = String(auth.user.fullName || auth.user.username || "Cán bộ");
        }
      }
    } catch (ae) {}

    var result = withScriptLock(function() {
      var sheet = _getOrCreatePaymentLogSheet();
      var last = sheet.getLastRow();
      if (last <= 1) return null;
      var rows = sheet.getRange(2, 1, last - 1, 10).getValues();
      var targetIdx = -1;
      if (oid) {
        for (var i = rows.length - 1; i >= 0; i--) {
          if (String(rows[i][1] || "").trim() === oid) { targetIdx = i; break; }
        }
      }
      if (targetIdx === -1 && ma) {
        for (var j = rows.length - 1; j >= 0; j--) {
          var stj = String(rows[j][6] || "").trim();
          if (String(rows[j][2] || "").trim() === ma && stj !== SEPAY_STATUS_REPLACED) { targetIdx = j; break; }
        }
      }
      if (targetIdx === -1) return null;

      var row = rows[targetIdx];
      var curStatus = String(row[6] || "").trim();
      if (curStatus === SEPAY_STATUS_PAID) {
        var paidInfo = _paymentRowToInfo(row);
        return { alreadyPaid: true, info: paidInfo };
      }

      var now = _fmtDateFastGmt7(new Date(), true);
      var confirmNote = "Xác nhận thủ công bởi " + confirmedBy + " lúc " + now;
      var oldLog = String(row[8] || "");
      var newLog = (oldLog ? oldLog + "\n" : "") + "[" + confirmNote + "]";
      if (newLog.length > 4500) newLog = newLog.slice(-4500);

      sheet.getRange(targetIdx + 2, 7).setValue(SEPAY_STATUS_PAID);
      sheet.getRange(targetIdx + 2, 8).setNumberFormat("@").setValue(confirmNote);
      sheet.getRange(targetIdx + 2, 9).setNumberFormat("@").setValue(newLog);
      if (!String(row[9] || "").trim() && eventId) {
        sheet.getRange(targetIdx + 2, 10).setNumberFormat("@").setValue(String(eventId));
      }
      row[6] = SEPAY_STATUS_PAID;
      row[7] = confirmNote;
      row[8] = newLog;
      if (!String(row[9] || "").trim() && eventId) row[9] = String(eventId);

      return { alreadyPaid: false, info: _paymentRowToInfo(row), confirmedBy: confirmedBy, at: now };
    });

    if (!result || !result.info) return { ok: false, error: "Không tìm thấy yêu cầu thanh toán." };
    var info = result.info;
    var evId = _resolveEventIdForPayment(info.maHoSo, info.eventId || eventId);
    info.eventId = evId;

    if (result.alreadyPaid) {
      return { ok: true, alreadyPaid: true, paid: true, payment: info, message: "Yêu cầu này đã được xác nhận thanh toán trước đó." };
    }

    if (info.maHoSo && typeof appendChatLog === "function") {
      try {
        appendChatLog(
          info.maHoSo,
          "Hệ thống Thanh toán (VietQR)",
          "[ĐÃ XÁC NHẬN THANH TOÁN] Số tiền: " + Number(info.amount || 0).toLocaleString("vi-VN") + " đ" +
          " - Nội dung: " + (info.orderInfo || "") +
          " - Mã đơn: " + (info.orderId || "") +
          " (" + result.confirmedBy + " xác nhận lúc " + result.at + ")",
          evId
        );
      } catch (le) {}
    }

    if (info.chatId && typeof sendMessage === "function") {
      try {
        sendMessage(
          info.chatId,
          "✅ XÁC NHẬN THANH TOÁN\n" +
          "Chi Đoàn đã kiểm tra và xác nhận thanh toán của bạn" +
          (info.maHoSo ? (" cho hồ sơ [" + info.maHoSo + "]") : "") + ".\n" +
          "• Số tiền: " + Number(info.amount || 0).toLocaleString("vi-VN") + " đ\n" +
          (info.orderInfo ? ("• Nội dung: " + info.orderInfo + "\n") : "") +
          "Cảm ơn bạn đã hoàn tất thanh toán!"
        );
      } catch (se) {}
    }

    return {
      ok: true,
      alreadyPaid: false,
      paid: true,
      payment: info,
      message: "Đã xác nhận thanh toán và gửi thông báo Zalo cho người dân."
    };
  } catch (err) {
    logDebug("SEPAY_CONFIRM_ERR", String(err));
    return { ok: false, error: String(err) };
  }
}
