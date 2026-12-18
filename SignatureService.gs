// ================= MODULE XỬ LÝ CHỮ KÝ ĐIỆN TỬ & CHUYỂN SANG CHỮ KÝ TAY (SignatureService.gs) =================
// Lưu trữ, điều phối bước ký trên Zalo, vẽ nét bút ký PNG và gắn chữ ký tay vào Google Docs / PDF Giấy tiếp nhận.

function getRecordSignature(maHoSo, eventId) {
  if (!maHoSo) return null;
  try {
    const key = "SIG_DATA_" + (eventId || "DEFAULT") + "_" + maHoSo;
    const raw = PropertiesService.getScriptProperties().getProperty(key);
    if (!raw) return null;
    const obj = JSON.parse(raw);
    return (obj && obj.name) ? obj : null;
  } catch (e) {
    return null;
  }
}

function getEventSignatureFont(eventId) {
  const allowed = {
    "Great Vibes": 1,
    "WindSong": 1,
    "Alex Brush": 1,
    "Corinthia": 1,
    "Allura": 1,
    "Caveat": 1,
    "Dancing Script": 1
  };
  if (eventId && eventId !== "DEFAULT") {
    const ev = findEventById(eventId);
    const f = (ev && ev.qrConfig && ev.qrConfig.signatureFont) ? String(ev.qrConfig.signatureFont).trim() : "";
    if (allowed[f]) return f;
  }
  return "Great Vibes";
}

function _buildHandwrittenStrokeText(fullName) {
  const clean = String(fullName || "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  if (clean.length <= 14) return clean;
  const words = clean.split(" ").filter(Boolean);
  if (words.length >= 3) {
    return words[0].charAt(0).toUpperCase() + ". " + words[words.length - 1];
  }
  return clean;
}

function computeSignPageToken(maHoSo, eventId) {
  const raw = String(maHoSo || "").trim() + "|" + String(eventId || "DEFAULT").trim() + "|" + getSignatureSecret();
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, raw, Utilities.Charset.UTF_8);
  let hex = "";
  for (let i = 0; i < 8; i++) {
    const v = digest[i] < 0 ? digest[i] + 256 : digest[i];
    hex += (v < 16 ? "0" : "") + v.toString(16);
  }
  return hex;
}

function buildShortSignUrl(maHoSo, eventId) {
  const ma = String(maHoSo || "").trim();
  if (!ma) return "";
  const ev = String(eventId || "DEFAULT").trim() || "DEFAULT";
  const tok = computeSignPageToken(ma, ev);
  const fullUrl = WEBHOOK_URL + "?page=ky-ten&ma=" + encodeURIComponent(ma) + "&event=" + encodeURIComponent(ev) + "&t=" + tok;
  return shortenUrlWithIsGd(fullUrl);
}

function getPublicSignPageInfo(maHoSo, eventId, token) {
  const ma = String(maHoSo || "").trim();
  const evId = String(eventId || "DEFAULT").trim() || "DEFAULT";
  if (!ma) return { ok: false, error: "Thiếu mã hồ sơ trên đường dẫn." };

  const expectedTok = computeSignPageToken(ma, evId);
  if (token !== expectedTok) {
    return { ok: false, error: "Liên kết ký hồ sơ không hợp lệ hoặc mã xác thực không khớp." };
  }

  const info = getPublicUploadPageInfo(ma, evId);
  if (!info || !info.ok) {
    return { ok: false, error: (info && info.error) ? info.error : ("Không tìm thấy hồ sơ [" + ma + "].") };
  }

  const sigCfg = getEventSignatureSettings(info.eventId);
  const ctx = resolveContext(info.eventId, true);
  const evInfo = ctx ? ctx.eventInfo : null;
  const suggestedName = _formatSignedNamePretty(_extractSuggestedSignerName(ma, info.eventId, ""));
  const existingSig = getRecordSignature(ma, info.eventId);
  if (existingSig) {
    existingSig.font = sigCfg.signatureFont;
    existingSig.strokeText = existingSig.strokeText || _buildHandwrittenStrokeText(existingSig.name);
  }

  return {
    ok: true,
    maHoSo: ma,
    eventId: info.eventId,
    eventName: info.eventName,
    donViChuQuan: (evInfo && evInfo.donViChuQuan) ? evInfo.donViChuQuan : (info.donViChuQuan || "Đoàn TNCS Hồ Chí Minh Phường Ba Đình"),
    donViTiepNhan: (evInfo && evInfo.donViTiepNhan) ? evInfo.donViTiepNhan : (info.donViTiepNhan || "Chi Đoàn ĐBDC Số IV - Phường Ba Đình"),
    thoiGian: info.thoiGian,
    trangThai: info.trangThai,
    termsText: sigCfg.signatureTerms || "",
    signatureFont: sigCfg.signatureFont || "Great Vibes",
    allowSkip: sigCfg.signatureAllowSkip,
    suggestedName: suggestedName || "",
    existingSignature: existingSig,
    token: expectedTok
  };
}

function saveRecordSignature(maHoSo, eventId, signerName, chatId, opts) {
  if (!maHoSo || !signerName) return null;
  const now = Utilities.formatDate(new Date(), "GMT+7", "dd/MM/yyyy - HH:mm:ss");
  const cleanName = String(signerName).trim();
  const mode = (opts && opts.mode === "DRAW") ? "DRAW" : "TYPE";
  let drawFileId = "";

  if (mode === "DRAW" && opts && opts.drawingDataUrl) {
    const b64 = String(opts.drawingDataUrl).replace(/^data:image\/png;base64,/, "");
    if (b64) {
      try {
        const bytes = Utilities.base64Decode(b64);
        const folders = getOrCreateRecordFolders(maHoSo, eventId || "DEFAULT");
        const oldFiles = folders.canBoFolder.getFilesByName("ChuKyTay_" + maHoSo + ".png");
        while (oldFiles.hasNext()) {
          try { oldFiles.next().setTrashed(true); } catch (te) {}
        }
        const sigBlob = Utilities.newBlob(bytes, "image/png", "ChuKyTay_" + maHoSo + ".png");
        const sigFile = folders.canBoFolder.createFile(sigBlob);
        sigFile.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
        drawFileId = sigFile.getId();
        try { _invalidateRecordFilesCache(maHoSo, eventId || "DEFAULT"); } catch (ce) {}
      } catch (imgSaveErr) {
        logDebug("SAVE_DRAW_SIG_ERR", String(imgSaveErr));
      }
    }
  }

  const info = {
    name: cleanName,
    strokeText: _buildHandwrittenStrokeText(cleanName),
    signedAt: now,
    chatId: String(chatId || ""),
    font: getEventSignatureFont(eventId),
    mode: drawFileId ? "DRAW" : "TYPE",
    drawFileId: drawFileId
  };
  const key = "SIG_DATA_" + (eventId || "DEFAULT") + "_" + maHoSo;
  PropertiesService.getScriptProperties().setProperty(key, JSON.stringify(info));
  return info;
}

function submitCitizenSignatureStep1(payload) {
  const maHoSo = String((payload && payload.maHoSo) || "").trim();
  const eventId = String((payload && payload.eventId) || "DEFAULT").trim() || "DEFAULT";
  const token = String((payload && payload.token) || "").trim();
  const mode = (payload && payload.mode === "DRAW") ? "DRAW" : "TYPE";
  const drawingDataUrl = String((payload && payload.drawingDataUrl) || "");
  const cleanName = _formatSignedNamePretty((payload && payload.signerName) || "");

  if (!maHoSo || token !== computeSignPageToken(maHoSo, eventId)) {
    return { ok: false, error: "Phiên xác thực trang ký không hợp lệ." };
  }
  if (!cleanName || cleanName.length < 2 || /\d/.test(cleanName)) {
    return { ok: false, error: "Họ và tên ký không hợp lệ." };
  }
  if (mode === "DRAW" && drawingDataUrl.indexOf("data:image/png;base64,") !== 0) {
    return { ok: false, error: "Dữ liệu nét chữ ký trên bảng trắng chưa hợp lệ." };
  }

  const sigCfg = getEventSignatureSettings(eventId);
  if (sigCfg.signatureTerms && !(payload && payload.agreedTerms)) {
    return { ok: false, error: "Bạn cần tích xác nhận đã đọc và đồng ý với điều khoản trước khi ký." };
  }

  const rec = getRecordDetail(maHoSo, eventId);
  if (!rec) {
    return { ok: false, error: "Không tìm thấy hồ sơ [" + maHoSo + "] trên hệ thống." };
  }

  const sigInfo = saveRecordSignature(maHoSo, eventId, cleanName, rec.chatId, {
    mode: mode,
    drawingDataUrl: drawingDataUrl
  });
  clearPendingSignatureState(rec.chatId);
  setLastAdminContactRecord(rec.chatId, maHoSo, eventId);

  const methodLabel = sigInfo.mode === "DRAW" ? "Bảng trắng tự ký tay" : "Chữ ký thư pháp từ họ tên";
  const logMsg = sigCfg.signatureTerms
    ? ("[Đã ký xác nhận điều khoản qua Trang Ký] " + sigInfo.name + " (" + methodLabel + " - " + sigInfo.signedAt + ")")
    : ("[Đã ký xác nhận qua Trang Ký] " + sigInfo.name + " (" + methodLabel + " - " + sigInfo.signedAt + ")");
  appendChatLog(maHoSo, "Người dân / Đoàn viên (Trang ký)", logMsg, eventId);

  sendMessage(
    rec.chatId,
    "✍️ Đã nhận chữ ký xác nhận của [" + sigInfo.name + "] cho hồ sơ [" + maHoSo + "] qua trang ký điện tử!\n" +
    "Hệ thống đang gắn chữ ký vào Giấy tiếp nhận (PDF) và gửi cho bạn ngay..."
  );

  return {
    ok: true,
    maHoSo: maHoSo,
    eventId: eventId,
    token: token,
    signerName: sigInfo.name,
    signedAt: sigInfo.signedAt,
    mode: sigInfo.mode
  };
}

function issueCitizenReceiptStep2(maHoSo, eventId, token) {
  const ma = String(maHoSo || "").trim();
  const ev = String(eventId || "DEFAULT").trim() || "DEFAULT";
  if (!ma || String(token || "").trim() !== computeSignPageToken(ma, ev)) {
    return { ok: false, error: "Phiên xác thực xuất PDF không hợp lệ." };
  }
  const recRes = generateAndSendReceipt(ma, ev, "");
  return {
    ok: Boolean(recRes && recRes.ok),
    pdfUrl: (recRes && (recRes.shortPdfUrl || recRes.pdfUrl)) ? (recRes.shortPdfUrl || recRes.pdfUrl) : "",
    error: (recRes && !recRes.ok) ? (recRes.error || "Không tạo được PDF") : ""
  };
}

function submitCitizenSignatureFromWeb(payload) {
  const step1 = submitCitizenSignatureStep1(payload);
  if (!step1 || !step1.ok) return step1;
  const step2 = issueCitizenReceiptStep2(step1.maHoSo, step1.eventId, step1.token);
  return {
    ok: true,
    signerName: step1.signerName,
    signedAt: step1.signedAt,
    mode: step1.mode,
    pdfUrl: step2 ? (step2.pdfUrl || "") : ""
  };
}

function sendSignatureRequestFromWeb(maHoSo, eventId) {
  const ma = String(maHoSo || "").trim();
  const evId = String(eventId || "DEFAULT").trim() || "DEFAULT";
  if (!ma) throw new Error("Thiếu mã hồ sơ.");

  const rec = getRecordDetail(ma, evId);
  if (!rec) throw new Error("Không tìm thấy hồ sơ [" + ma + "].");
  if (!rec.chatId) throw new Error("Hồ sơ [" + ma + "] không có Zalo Chat ID để gửi.");

  const ctx = resolveContext(evId, true);
  const evName = ctx && ctx.eventInfo ? ctx.eventInfo.name : "Chi Đoàn 04 - Phường Ba Đình";
  const prefix = "[" + evName + "] YÊU CẦU XÁC NHẬN & KÝ TÊN HỒ SƠ [" + ma + "]\nCán bộ đã tiếp nhận/hoàn thiện thông tin hồ sơ của bạn.";

  const sigCfg = getEventSignatureSettings(evId);
  _sendSignaturePromptCore(rec.chatId, ma, evId, "", prefix, sigCfg);
  appendChatLog(ma, "Ban Chấp hành (Web)", "[Đã gửi yêu cầu xác nhận & ký tên qua Zalo]", evId);
  return { ok: true };
}

function getPendingSignatureState(chatId) {
  if (!chatId) return null;
  try {
    const raw = PropertiesService.getScriptProperties().getProperty("PENDING_SIG_" + chatId);
    if (!raw) return null;
    const obj = JSON.parse(raw);
    return (obj && obj.maHoSo) ? obj : null;
  } catch (e) {
    return null;
  }
}

function setPendingSignatureState(chatId, state) {
  if (!chatId || !state) return;
  const payload = Object.assign({}, state, { updatedAt: Date.now() });
  PropertiesService.getScriptProperties().setProperty("PENDING_SIG_" + chatId, JSON.stringify(payload));
}

function clearPendingSignatureState(chatId) {
  if (!chatId) return;
  try {
    PropertiesService.getScriptProperties().deleteProperty("PENDING_SIG_" + chatId);
  } catch (e) {}
}

function getEventSignatureSettings(eventId) {
  const def = {
    requireSignature: true,
    signatureFont: "Great Vibes",
    signatureTerms: "",
    signatureAllowSkip: true,
    noSigCompletionMsg: ""
  };
  if (!eventId || eventId === "DEFAULT") return def;
  const ev = findEventById(eventId);
  if (!ev || !ev.qrConfig) return def;
  const resolvedCfg = (typeof _resolveEventSignatureTerms === "function")
    ? _resolveEventSignatureTerms(Object.assign({}, ev.qrConfig))
    : ev.qrConfig;
  const f = String(resolvedCfg.signatureFont || "").trim();
  const allowed = { "Great Vibes": 1, "WindSong": 1, "Alex Brush": 1, "Corinthia": 1, "Allura": 1, "Caveat": 1, "Dancing Script": 1 };
  return {
    requireSignature: resolvedCfg.requireSignature !== false,
    signatureFont: allowed[f] ? f : "Great Vibes",
    signatureTerms: String(resolvedCfg.signatureTerms || "").trim(),
    signatureAllowSkip: resolvedCfg.signatureAllowSkip !== false,
    noSigCompletionMsg: String(resolvedCfg.noSigCompletionMsg || "").trim()
  };
}

function isSignatureRequiredForEvent(eventId) {
  return getEventSignatureSettings(eventId).requireSignature;
}

function _sendZaloTextChunked(chatId, text, maxChunkLen) {
  const limit = maxChunkLen || 1850;
  const str = String(text || "").trim();
  if (!str) return;
  if (str.length <= limit) {
    sendMessage(chatId, str);
    return;
  }
  const lines = str.split(/\r?\n/);
  let buf = "";
  for (let i = 0; i < lines.length; i++) {
    let ln = lines[i];
    if (ln.length > limit) {
      if (buf) {
        sendMessage(chatId, buf);
        buf = "";
      }
      for (let p = 0; p < ln.length; p += limit) {
        sendMessage(chatId, ln.substring(p, p + limit));
      }
      continue;
    }
    const candidate = buf ? (buf + "\n" + ln) : ln;
    if (candidate.length > limit) {
      sendMessage(chatId, buf);
      buf = ln;
    } else {
      buf = candidate;
    }
  }
  if (buf) sendMessage(chatId, buf);
}

function _formatSignedNamePretty(rawName) {
  let clean = String(rawName || "").trim()
    .replace(/^(?:tôi ký|toi ky|ký tên|ky ten|chữ ký|chu ky|ký lại|ky lai|ký|ky|họ tên|ho ten|tên|ten)\s*[:=\-]?\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return "";
  return clean.split(" ").map(function(w) {
    return w ? (w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()) : "";
  }).join(" ");
}

function _extractSuggestedSignerName(maHoSo, eventId, displayName) {
  try {
    const rec = getRecordDetail(maHoSo, eventId);
    const ctx = resolveContext(eventId, true);
    const fTypes = (ctx.eventInfo && ctx.eventInfo.fieldTypes) ? ctx.eventInfo.fieldTypes : {};
    if (rec && Array.isArray(rec.extraFields)) {
      for (let i = 0; i < rec.extraFields.length; i++) {
        const ef = rec.extraFields[i];
        if (ef && ef.value && detectFieldType(ef.label, fTypes) === "NAME") {
          return String(ef.value).trim();
        }
      }
    }
  } catch (e) {}
  return String(displayName || "").trim();
}

/**
 * Kích hoạt bước nhắc người dân ký tên (hoặc xuất ngay Giấy tiếp nhận nếu sự kiện không yêu cầu ký / đã ký trước đó).
 */
function completeFormAndTriggerReceiptOrSignature(chatId, maHoSo, eventId, displayName, completionPrefix) {
  const existingSig = getRecordSignature(maHoSo, eventId);
  const sigCfg = getEventSignatureSettings(eventId);
  if (!sigCfg.requireSignature || existingSig) {
    if (!sigCfg.requireSignature && !existingSig && sigCfg.noSigCompletionMsg) {
      const customMsg = sigCfg.noSigCompletionMsg.replace(/\{maHoSo\}/g, maHoSo);
      sendMessage(chatId, customMsg);
      return;
    }
    sendMessage(
      chatId,
      completionPrefix + "\n\nĐang xuất Giấy tiếp nhận hồ sơ (PDF) gửi đính kèm cho bạn."
    );
    generateAndSendReceipt(maHoSo, eventId, displayName);
    return;
  }

  _sendSignaturePromptCore(chatId, maHoSo, eventId, displayName, completionPrefix, sigCfg);
}

function _sendSignaturePromptCore(chatId, maHoSo, eventId, displayName, completionPrefix, sigCfg) {
  const suggestedName = _formatSignedNamePretty(_extractSuggestedSignerName(maHoSo, eventId, displayName));
  setPendingSignatureState(chatId, {
    maHoSo: maHoSo,
    eventId: eventId || "DEFAULT",
    displayName: displayName || "",
    suggestedName: suggestedName,
    allowSkip: sigCfg.signatureAllowSkip,
    hasTerms: !!sigCfg.signatureTerms
  });
  setLastAdminContactRecord(chatId, maHoSo, eventId || "DEFAULT");

  let termsBlock = "";
  if (sigCfg.signatureTerms) {
    termsBlock =
      "📌 LƯU Ý / ĐIỀU KHOẢN XÁC NHẬN:\n" +
      sigCfg.signatureTerms +
      "\n\n(Bằng việc nhập họ tên hoặc nhắn 'ky nhanh' để ký xác nhận bên dưới, bạn đồng ý đã đọc kỹ và tuân thủ các nội dung lưu ý/điều khoản trên.)";
  }

  let sigInstructions =
    "✍️ BƯỚC CUỐI - KÝ XÁC NHẬN HỒ SƠ:\n" +
    "Hệ thống sẽ chuyển tên bạn nhập thành CHỮ KÝ TAY, gắn trực tiếp vào Giấy tiếp nhận (PDF) và gửi lại cho bạn ngay.\n" +
    "• Cách 1: Nhắn trực tiếp HỌ VÀ TÊN của bạn tại đây để ký (VD: Nguyễn Văn A).";
  if (suggestedName) {
    sigInstructions += "\n• Cách 2: Nhắn 'ky nhanh' để ký ngay bằng tên [" + suggestedName + "].";
  }
  if (sigCfg.signatureAllowSkip) {
    sigInstructions += "\n• Hoặc nhắn 'bo qua ky' nếu muốn nhận biên nhận chưa có chữ ký.";
  } else {
    sigInstructions += "\n⚠️ Lưu ý: Sự kiện này yêu cầu ký xác nhận trước khi cấp Giấy tiếp nhận.";
  }

  const combinedMsg = [completionPrefix, termsBlock, sigInstructions].filter(Boolean).join("\n\n");
  const isTermsTooLong = Boolean(sigCfg.signatureTerms && (sigCfg.signatureTerms.length > 750 || combinedMsg.length > 1800));

  if (isTermsTooLong) {
    const signUrl = buildShortSignUrl(maHoSo, eventId || "DEFAULT");
    setPendingSignatureState(chatId, {
      maHoSo: maHoSo,
      eventId: eventId || "DEFAULT",
      displayName: displayName || "",
      suggestedName: suggestedName,
      allowSkip: sigCfg.signatureAllowSkip,
      hasTerms: true,
      longTermsPageOnly: true,
      signUrl: signUrl
    });

    const skipNote = sigCfg.signatureAllowSkip
      ? "\n\n(Hoặc nhắn 'bo qua ky' nếu bạn muốn nhận biên nhận chưa có chữ ký.)"
      : "\n\n⚠️ Sự kiện này yêu cầu đọc lưu ý/điều khoản và ký xác nhận trước khi cấp Giấy tiếp nhận.";
    sendMessage(
      chatId,
      completionPrefix +
      "\n\n📌 LƯU Ý / ĐIỀU KHOẢN & KÝ XÁC NHẬN HỒ SƠ:\n" +
      "Vì nội dung lưu ý/điều khoản khá dài, vui lòng mở trang xác nhận chuyên biệt dưới đây để đọc đầy đủ và ký tên (chọn nhập tên tạo chữ ký hoặc tự ký tay trên bảng trắng):\n" +
      signUrl +
      "\n\nSau khi ký xong trên trang này, hệ thống sẽ tự động gắn chữ ký vào văn bản và gửi Giấy tiếp nhận (PDF) về Zalo cho bạn ngay!" +
      skipNote
    );
    return;
  }

  sendMessage(chatId, combinedMsg);
}

/**
 * Xử lý tin nhắn người dân nhập tên để ký (hoặc lệnh "ky lai: Tên mới").
 */
function handlePendingSignatureReply(chatId, rawText, displayName) {
  const raw = String(rawText || "").trim();
  const norm = normalizeVi(raw);
  if (!raw) return null;

  // Cho phép người dân vẫn dùng menu / sửa / xem lại hồ sơ bình thường trước khi ký
  if (/^(menu|\/start|huong dan)$/.test(norm)) return null;
  if (/^(sua|sua lai|chinh sua|nhap sai|sai roi|quay lai|lui lai)\b/.test(norm)) return null;

  const pending = getPendingSignatureState(chatId);

  // Hỗ trợ chủ động đổi/ký lại chữ ký sau khi đã xong hồ sơ (VD: "ky ten: Trần Văn B" hoặc "ky lai")
  const explicitSignMatch = raw.match(/^(?:ký lại|ky lai|ký tên|ky ten|chữ ký|chu ky|ký|ky)\s*(?:[:=\-]\s*(.+))?$/i);
  if (!pending) {
    if (!explicitSignMatch) return null;
    const targetRec = resolveTargetRecordForCitizenReply(chatId, getUserEventContext(chatId));
    if (!targetRec || !targetRec.maHoSo) return null;
    const typedAfterPrefix = _formatSignedNamePretty(explicitSignMatch[1] || "");
    if (!typedAfterPrefix) {
      const sug = _formatSignedNamePretty(_extractSuggestedSignerName(targetRec.maHoSo, targetRec.eventId, displayName));
      setPendingSignatureState(chatId, {
        maHoSo: targetRec.maHoSo,
        eventId: targetRec.eventId,
        displayName: displayName || "",
        suggestedName: sug
      });
      return "Vui lòng nhập HỌ VÀ TÊN bạn muốn ký cho hồ sơ [" + targetRec.maHoSo + "]" + (sug ? (" (hoặc nhắn 'ky nhanh' để dùng tên [" + sug + "])") : "") + ":";
    }
    const sigSaved = saveRecordSignature(targetRec.maHoSo, targetRec.eventId, typedAfterPrefix, chatId);
    const logSender0 = displayName ? (displayName + " (Zalo)") : "Người dân / Đoàn viên (Zalo)";
    appendChatLog(targetRec.maHoSo, logSender0, "[Đã ký xác nhận điện tử] Chữ ký tay: " + sigSaved.name, targetRec.eventId);
    sendMessage(chatId, "Đã cập nhật chữ ký tay [" + sigSaved.name + "] cho hồ sơ [" + targetRec.maHoSo + "]. Đang xuất lại Giấy tiếp nhận (PDF) gửi cho bạn...");
    generateAndSendReceipt(targetRec.maHoSo, targetRec.eventId, displayName);
    return "__SENT__";
  }

  // Bỏ qua ký tên -> chỉ cho phép nếu sự kiện cho phép bỏ qua
  if (/^(bo qua|bo qua ky|khong ky|ko ky|skip|chua ky)$/.test(norm)) {
    if (pending.allowSkip === false) {
      if (pending.longTermsPageOnly && pending.signUrl) {
        return "Sự kiện này bắt buộc đọc lưu ý/điều khoản và ký xác nhận trước khi cấp Giấy tiếp nhận.\nVui lòng mở đường link sau để đọc điều khoản và ký tên:\n" + pending.signUrl;
      }
      return "Sự kiện này bắt buộc ký xác nhận" + (pending.hasTerms ? " (đã đọc lưu ý/điều khoản)" : "") + " trước khi cấp Giấy tiếp nhận.\nVui lòng nhập HỌ VÀ TÊN của bạn" + (pending.suggestedName ? (" hoặc nhắn 'ky nhanh' để ký bằng tên [" + pending.suggestedName + "]") : "") + ":";
    }
    clearPendingSignatureState(chatId);
    sendMessage(chatId, "Đã bỏ qua bước ký tên cho hồ sơ [" + pending.maHoSo + "]. Hệ thống đang xuất Giấy tiếp nhận (PDF) gửi cho bạn...");
    generateAndSendReceipt(pending.maHoSo, pending.eventId, displayName || pending.displayName);
    return "__SENT__";
  }

  // Nếu điều khoản dài đang chờ người dân ký trên trang HTML chuyên biệt -> nhắc mở đúng trang ký đó
  if (pending.longTermsPageOnly && pending.signUrl) {
    return "Hồ sơ [" + pending.maHoSo + "] cần bạn đọc đầy đủ Lưu ý/Điều khoản và ký xác nhận trên trang chuyên biệt:\n" +
      pending.signUrl +
      (pending.allowSkip !== false ? "\n\n(Hoặc nhắn 'bo qua ky' nếu muốn nhận biên nhận chưa có chữ ký.)" : "");
  }

  let signerName = "";
  if (/^(ky nhanh|ky luon|dong y|xac nhan|ok|1)$/.test(norm)) {
    if (pending.suggestedName) {
      signerName = pending.suggestedName;
    } else {
      return "Chưa có sẵn tên trên hồ sơ để ký nhanh. Bạn vui lòng gõ trực tiếp HỌ VÀ TÊN của bạn (VD: Nguyễn Văn A) để tạo chữ ký tay:";
    }
  } else {
    signerName = _formatSignedNamePretty(raw);
  }

  if (!signerName || signerName.length < 2 || /\d/.test(signerName) || raw.indexOf("?") !== -1) {
    const skipHint = pending.allowSkip === false ? "" : ", hoặc nhắn 'bo qua ky'";
    return "Tên dùng để ký chưa hợp lệ (không chứa số hoặc dấu hỏi). Vui lòng nhập đúng HỌ VÀ TÊN của bạn (VD: Nguyễn Văn A)" + skipHint + ":";
  }

  clearPendingSignatureState(chatId);
  const sigInfo = saveRecordSignature(pending.maHoSo, pending.eventId, signerName, chatId);
  const logSender = displayName ? (displayName + " (Zalo)") : "Người dân / Đoàn viên (Zalo)";
  const logMsg = pending.hasTerms
    ? ("[Đã ký xác nhận điện tử & đồng ý điều khoản sự kiện] Chữ ký tay: " + sigInfo.name + " (" + sigInfo.signedAt + ")")
    : ("[Đã ký xác nhận điện tử] Chữ ký tay: " + sigInfo.name + " (" + sigInfo.signedAt + ")");
  appendChatLog(pending.maHoSo, logSender, logMsg, pending.eventId);

  sendMessage(
    chatId,
    "✍️ Đã chuyển [" + sigInfo.name + "] thành CHỮ KÝ TAY và gắn vào hồ sơ [" + pending.maHoSo + "]!\n" +
    "Hệ thống đang xuất Giấy tiếp nhận hồ sơ (PDF) hoàn chỉnh gửi cho bạn ngay..."
  );
  generateAndSendReceipt(pending.maHoSo, pending.eventId, displayName || pending.displayName);
  return "__SENT__";
}

/**
 * Tạo nét gạch chân uốn lượn mực xanh bút bi (PNG thuần JS, không cần API ngoài) để đi kèm chữ ký tay trên Google Docs/PDF.
 */
function _buildSignatureFlourishPngBlob() {
  try {
    const w = 180, h = 14;
    const rgba = new Array(w * h * 4);
    for (let i = 0; i < rgba.length; i++) rgba[i] = 0;

    const putPixel = function(x, y, a) {
      const xi = Math.round(x), yi = Math.round(y);
      if (xi < 0 || xi >= w || yi < 0 || yi >= h) return;
      const idx = (yi * w + xi) * 4;
      const alpha = Math.min(255, Math.max(rgba[idx + 3], Math.round(a * 255)));
      rgba[idx] = 29;
      rgba[idx + 1] = 78;
      rgba[idx + 2] = 216;
      rgba[idx + 3] = alpha;
    };
    const drawBrush = function(cx, cy, r) {
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const d = Math.sqrt(dx * dx + dy * dy);
          if (d <= r + 0.6) {
            putPixel(cx + dx, cy + dy, Math.max(0, Math.min(1, r + 0.6 - d)));
          }
        }
      }
    };

    for (let i = 0; i <= 240; i++) {
      const t = i / 240;
      const x = 14 + t * 152;
      const y = 8.5 - 3.6 * Math.sin(t * Math.PI * 0.92) + 1.3 * Math.sin(t * Math.PI * 2.1);
      const radius = 0.7 + 0.5 * Math.sin(t * Math.PI);
      drawBrush(x, y, radius);
    }

    const crcTable = [];
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      crcTable[n] = c >>> 0;
    }
    const crc32 = function(arr) {
      let c = 0xffffffff;
      for (let i = 0; i < arr.length; i++) c = crcTable[(c ^ arr[i]) & 0xff] ^ (c >>> 8);
      return (c ^ 0xffffffff) >>> 0;
    };
    const adler32 = function(arr) {
      let s1 = 1, s2 = 0;
      for (let i = 0; i < arr.length; i++) {
        s1 = (s1 + arr[i]) % 65521;
        s2 = (s2 + s1) % 65521;
      }
      return ((s2 << 16) | s1) >>> 0;
    };
    const u32 = function(v) { return [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]; };
    const chunk = function(typeStr, data) {
      const t = [typeStr.charCodeAt(0), typeStr.charCodeAt(1), typeStr.charCodeAt(2), typeStr.charCodeAt(3)];
      const body = t.concat(data);
      return u32(data.length).concat(body, u32(crc32(body)));
    };

    const rawScan = [];
    for (let y = 0; y < h; y++) {
      rawScan.push(0);
      for (let x = 0; x < w * 4; x++) rawScan.push(rgba[y * w * 4 + x]);
    }
    const len = rawScan.length;
    const zlib = [0x78, 0x01, 0x01, len & 255, (len >>> 8) & 255, (~len) & 255, ((~len) >>> 8) & 255]
      .concat(rawScan, u32(adler32(rawScan)));
    const ihdr = u32(w).concat(u32(h), [8, 6, 0, 0, 0]);
    const unsignedPng = [137, 80, 78, 71, 13, 10, 26, 10]
      .concat(chunk("IHDR", ihdr), chunk("IDAT", zlib), chunk("IEND", []));
    const signedBytes = unsignedPng.map(function(b) { return b > 127 ? b - 256 : b; });
    return Utilities.newBlob(signedBytes, "image/png", "chu_ky_tay.png");
  } catch (e) {
    return null;
  }
}

function _appendHandwrittenSignatureBlock(container, insertIdx, sigInfo, compactMode, preferredFont) {
  if (!container || !sigInfo || !sigInfo.name) return;
  let cursor = (typeof insertIdx === "number" && insertIdx >= 0) ? insertIdx : -1;
  const addPara = function(txt) {
    if (cursor >= 0 && typeof container.insertParagraph === "function") {
      const p = container.insertParagraph(cursor, txt);
      cursor++;
      return p;
    }
    return container.appendParagraph(txt);
  };

  const fontName = String(preferredFont || sigInfo.font || "Great Vibes").trim() || "Great Vibes";
  const strokeDisplay = sigInfo.strokeText || _buildHandwrittenStrokeText(sigInfo.name);
  const sLen = strokeDisplay.length;
  let handSize = 32;
  if (sLen <= 5) handSize = compactMode ? 54 : 58;
  else if (sLen <= 10) handSize = compactMode ? 42 : 46;
  else if (sLen <= 16) handSize = compactMode ? 32 : 36;
  else handSize = compactMode ? 26 : 30;

  // 1. Nếu là chữ ký tay tự vẽ từ bảng trắng (PNG trên Drive) -> chèn thẳng ảnh chữ ký với kích thước cân xứng
  let drawPlaced = false;
  if (sigInfo.mode === "DRAW" && sigInfo.drawFileId) {
    try {
      const drawBlob = DriveApp.getFileById(sigInfo.drawFileId).getBlob();
      const pDraw = addPara("");
      pDraw.setAlignment(DocumentApp.HorizontalAlignment.CENTER);
      pDraw.setSpacingBefore(6).setSpacingAfter(4);
      const inlineSig = pDraw.appendInlineImage(drawBlob);
      const natW = inlineSig.getWidth() || 320;
      const natH = inlineSig.getHeight() || 120;
      const maxW = compactMode ? 175 : 210;
      const maxH = compactMode ? 78 : 92;
      const ratio = Math.min(maxW / natW, maxH / natH, 1.4);
      inlineSig.setWidth(Math.max(50, Math.round(natW * ratio)));
      inlineSig.setHeight(Math.max(24, Math.round(natH * ratio)));
      drawPlaced = true;
    } catch (drawErr) {
      logDebug("DRAW_SIG_EMBED_ERR", String(drawErr));
    }
  }

  // Nếu là chữ ký tạo từ họ tên (hoặc dự phòng nếu ảnh vẽ lỗi) -> nét thư pháp cỡ lớn màu xanh mực ký (#1F549B)
  if (!drawPlaced) {
    const pHand = addPara(strokeDisplay);
    pHand.setAlignment(DocumentApp.HorizontalAlignment.CENTER);
    pHand.setFontFamily(fontName);
    pHand.setFontSize(handSize);
    pHand.setItalic(false);
    pHand.setBold(false);
    pHand.setSpacingBefore(8).setSpacingAfter(6);
    try { pHand.editAsText().setForegroundColor("#1F549B"); } catch (ce) {}
  }

  // 2. Họ tên in rõ ràng (cố định màu đen đậm để không bị dính màu xanh của nét ký phía trên) & dấu thời gian
  const pName = addPara(sigInfo.name);
  pName.setAlignment(DocumentApp.HorizontalAlignment.CENTER);
  pName.setFontFamily("Times New Roman");
  pName.setFontSize(11);
  pName.setBold(true).setItalic(false);
  try { pName.editAsText().setForegroundColor("#0F172A"); } catch (ne) {}
  pName.setSpacingBefore(2).setSpacingAfter(1);

  if (sigInfo.signedAt) {
    const pTime = addPara("(Ký điện tử: " + sigInfo.signedAt + ")");
    pTime.setAlignment(DocumentApp.HorizontalAlignment.CENTER);
    pTime.setFontFamily("Times New Roman");
    pTime.setFontSize(8.5);
    pTime.setItalic(true).setBold(false);
    try { pTime.editAsText().setForegroundColor("#475569"); } catch (te) {}
    pTime.setSpacingBefore(0).setSpacingAfter(0);
  }
}

function insertCitizenSignatureIntoDoc(doc, sigInfo, preferredFont) {
  if (!doc) return;
  const body = doc.getBody();
  if (!body) return;

  const sigTags = ["{{CHU_KY_CONG_DAN}}", "{{CHU_KY_NGUOI_NOP}}", "{{CHU_KY}}"];
  let placedExplicit = false;

  sigTags.forEach(function(tag) {
    const pattern = escapeRegexForDoc(tag);
    let guard = 0;
    let found = body.findText(pattern);
    while (found && guard < 10) {
      guard++;
      placedExplicit = true;
      if (!sigInfo || !sigInfo.name) {
        body.replaceText(pattern, "");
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
          _appendHandwrittenSignatureBlock(container, idx + 1, sigInfo, isCell, preferredFont);
          if (!String(para.getText() || "").trim() && container.getNumChildren() > 1) {
            try { para.removeFromParent(); } catch (re) {}
          }
        } else {
          _appendHandwrittenSignatureBlock(body, -1, sigInfo, false, preferredFont);
        }
      } catch (e) {
        body.replaceText(pattern, sigInfo ? sigInfo.name : "");
        break;
      }
      found = body.findText(pattern);
    }
  });

  if (placedExplicit || !sigInfo || !sigInfo.name) return;

  // Tự động nhận diện vị trí "CÔNG DÂN" (hoặc "NGƯỜI NỘP HỒ SƠ") ở phần chữ ký cuối mẫu Docs hiện tại
  const labelPatterns = ["CÔNG DÂN", "NGƯỜI NỘP HỒ SƠ", "NGƯỜI ĐĂNG KÝ", "NGƯỜI NỘP"];
  for (let p = 0; p < labelPatterns.length; p++) {
    const pat = escapeRegexForDoc(labelPatterns[p]);
    let match = body.findText(pat);
    let lastMatch = null;
    while (match) {
      lastMatch = match;
      match = body.findText(pat, match);
    }
    if (lastMatch) {
      try {
        let el = lastMatch.getElement();
        let para = el.getParent();
        while (para && para.getType() !== DocumentApp.ElementType.PARAGRAPH && para.getType() !== DocumentApp.ElementType.BODY_SECTION) {
          para = para.getParent();
        }
        if (para && para.getParent()) {
          const parent = para.getParent();
          if (parent.getType() === DocumentApp.ElementType.TABLE_CELL) {
            const pIdx = parent.getChildIndex(para);
            _appendHandwrittenSignatureBlock(parent, pIdx + 1, sigInfo, true, preferredFont);
            return;
          } else if (typeof parent.getChildIndex === "function") {
            const pIdx2 = parent.getChildIndex(para);
            _appendHandwrittenSignatureBlock(parent, pIdx2 + 1, sigInfo, false, preferredFont);
            return;
          }
        }
      } catch (locErr) {
        logDebug("AUTO_SIG_INSERT_ERR", String(locErr));
      }
    }
  }

  _appendHandwrittenSignatureBlock(body, -1, sigInfo, false, preferredFont);
}
