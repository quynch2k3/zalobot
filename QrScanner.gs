// =========================================================================
// MODULE QUÉT & TRÍCH XUẤT MÃ QR TỪ ẢNH ZALO (ĐỘC LẬP)
// Phối hợp cấu hình động từ Index.html thông qua getBotSettings() & Code.gs
// Kỹ thuật giải mã đa tầng giúp tăng tỷ lệ đọc mã nhỏ, nghiêng hoặc rung mờ:
//   1) Chuẩn hóa dung lượng ảnh qua Drive thumbnail API nếu ảnh gốc > 950KB
//   2) Quét song song 3 engine khác kiến trúc (ZBar + ZXing TRY_HARDER + QRServer)
//   3) Tháp đa tỷ lệ (Multi-Scale Pyramid: 1600px, 1024px, 640px) khi ảnh mờ/nhiễu
//   4) Hỗ trợ API nâng cao tùy chọn & tự bóc tách theo quy tắc cài đặt ở Index
// =========================================================================

var QR_MAX_DIRECT_BYTES = 950 * 1024;
var QR_PYRAMID_SIZES = [1024, 640];

/**
 * Tải Blob media từ tin nhắn Zalo mà không ghi ngay lên Drive.
 */
function fetchZaloMediaBlob(media) {
  try {
    let downloadUrl = media.url;
    if (!downloadUrl && media.fileId) {
      const res = UrlFetchApp.fetch(getBaseUrl() + "/getFile?file_id=" + encodeURIComponent(media.fileId), {
        muteHttpExceptions: true
      });
      const json = JSON.parse(res.getContentText());
      if (json.ok && json.result && json.result.file_path) {
        downloadUrl = "https://bot-api.zaloplatforms.com/file/bot" + getBotToken() + "/" + json.result.file_path;
      }
    }
    if (!downloadUrl) return { ok: false, downloadUrl: "" };

    const fetchRes = UrlFetchApp.fetch(downloadUrl, {
      muteHttpExceptions: true,
      followRedirects: true,
      headers: { "User-Agent": "Mozilla/5.0" }
    });

    if (fetchRes.getResponseCode() !== 200) {
      logDebug("ZALO_FETCH_ERR_" + fetchRes.getResponseCode(), downloadUrl + " | " + fetchRes.getContentText());
      return { ok: false, downloadUrl: downloadUrl };
    }

    const blob = fetchRes.getBlob().setName(media.name || ("anh_zalo_" + Date.now() + ".jpg"));
    const mime = String(blob.getContentType() || "").toLowerCase();
    const fname = String(media.name || "").toLowerCase();
    const isImage = Boolean(
      media.isImage ||
      mime.indexOf("image/") === 0 ||
      /\.(jpg|jpeg|png|gif|webp|bmp)$/i.test(fname)
    );

    return { ok: true, blob: blob, downloadUrl: downloadUrl, isImage: isImage };
  } catch (err) {
    logDebug("QR_FETCH_MEDIA_ERR", String(err));
    return { ok: false, downloadUrl: (media && media.url) ? media.url : "" };
  }
}

/**
 * Lưu Blob đã tải vào thư mục NguoiDan của hồ sơ và trả về metadata + id Drive.
 */
function saveMediaBlobToRecord(maHoSo, blob, mediaName, eventId, chatId) {
  try {
    const folders = getOrCreateRecordFolders(maHoSo, eventId);
    const file = folders.danFolder.createFile(blob.setName(mediaName || blob.getName() || ("tep_" + Date.now() + ".jpg")));
    if (typeof _invalidateRecordFilesCache === "function") _invalidateRecordFilesCache(maHoSo, eventId);
    const privUrl = buildPrivateDocumentUrl(file.getId());
    appendChatLog(maHoSo, "Người dân / Đoàn viên (Zalo)", "[Đã gửi tệp qua Zalo] " + file.getName() + " - " + privUrl, eventId);
    if (typeof maybeMarkPaymentReceiptFromMedia === "function") {
      try {
        maybeMarkPaymentReceiptFromMedia(chatId || "", maHoSo, eventId, { fileName: file.getName(), fileUrl: privUrl });
      } catch (payMediaErr) {}
    }
    return { id: file.getId(), name: file.getName(), url: privUrl };
  } catch (err) {
    logDebug("QR_SAVE_BLOB_ERR", String(err));
    return null;
  }
}

/**
 * Giải mã HTML entities trong kết quả trả về từ ZXing.
 */
function _decodeHtmlEntitiesForQr(str) {
  return String(str || "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, function(_, n) { return String.fromCharCode(Number(n)); })
    .replace(/&#x([0-9a-fA-F]+);/g, function(_, h) { return String.fromCharCode(parseInt(h, 16)); })
    .replace(/&amp;/g, "&");
}

function _parseZxingDecoderHtml(html) {
  const s = String(html || "");
  if (!s || s.indexOf("No Barcode Found") !== -1) return "";
  const mRaw = s.match(/Raw text<\/td>\s*<td[^>]*>\s*<pre[^>]*>([\s\S]*?)<\/pre>/i) ||
    s.match(/Parsed Result<\/td>\s*<td[^>]*>\s*<pre[^>]*>([\s\S]*?)<\/pre>/i);
  if (!mRaw) return "";
  return _decodeHtmlEntitiesForQr(mRaw[1]).trim();
}

function _parseDecoderResponse(engineName, res) {
  if (!res || res.getResponseCode() !== 200) return "";
  const text = String(res.getContentText("UTF-8") || "").trim();
  if (!text) return "";

  try {
    if (engineName === "AISENSE_ZBAR") {
      const j = JSON.parse(text);
      return j && j.qrcode_content ? String(j.qrcode_content).trim() : "";
    }
    if (engineName === "QRSERVER_ZXING") {
      const arr = JSON.parse(text);
      if (Array.isArray(arr) && arr[0] && Array.isArray(arr[0].symbol) && arr[0].symbol[0]) {
        const sym = arr[0].symbol[0];
        if (sym.data && !sym.error) return String(sym.data).trim();
      }
      return "";
    }
    if (engineName === "ZXING_TRY_HARDER") {
      return _parseZxingDecoderHtml(text);
    }
    if (engineName === "CUSTOM_API") {
      if (text.charAt(0) === "{" || text.charAt(0) === "[") {
        const jc = JSON.parse(text);
        if (jc.data) return String(jc.data).trim();
        if (jc.qrcode_content) return String(jc.qrcode_content).trim();
        if (jc.text) return String(jc.text).trim();
        if (jc.result) return String(jc.result).trim();
        if (Array.isArray(jc) && jc[0] && jc[0].symbol && jc[0].symbol[0] && jc[0].symbol[0].data) {
          return String(jc[0].symbol[0].data).trim();
        }
        return "";
      }
      return text;
    }
  } catch (e) {}
  return "";
}

/**
 * Lấy danh sách ảnh đa tỷ lệ (=s1600, =s1024, =s640) thông qua thumbnailLink của Google Drive.
 * Không cần bật thêm scope ngoài; giúp khử nhiễu JPEG / làm rõ cạnh ô vuông QR khi bị rung mờ.
 */
function _fetchDriveMultiScaleBlobs(driveFileId, sizesArr) {
  if (!driveFileId || !sizesArr || sizesArr.length === 0) return [];
  const token = ScriptApp.getOAuthToken();
  const metaRes = UrlFetchApp.fetch(
    "https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(driveFileId) + "?fields=thumbnailLink",
    {
      method: "get",
      headers: { Authorization: "Bearer " + token },
      muteHttpExceptions: true
    }
  );
  if (metaRes.getResponseCode() !== 200) return [];

  let thumbUrl = "";
  try {
    const meta = JSON.parse(metaRes.getContentText());
    thumbUrl = meta && meta.thumbnailLink ? String(meta.thumbnailLink) : "";
  } catch (e) {}
  if (!thumbUrl) return [];

  const fetchReqs = sizesArr.map(function(sz) {
    const scaledUrl = /=s\d+/.test(thumbUrl)
      ? thumbUrl.replace(/=s\d+.*$/, "=s" + sz)
      : (thumbUrl + "=s" + sz);
    return {
      url: scaledUrl,
      method: "get",
      headers: { Authorization: "Bearer " + token },
      muteHttpExceptions: true
    };
  });

  const out = [];
  const responses = UrlFetchApp.fetchAll(fetchReqs);
  for (let i = 0; i < responses.length; i++) {
    if (responses[i].getResponseCode() === 200) {
      const b = responses[i].getBlob().setName("scale_" + sizesArr[i] + ".jpg");
      if (b.getBytes().length > 200) {
        out.push({ label: sizesArr[i] + "px", blob: b });
      }
    }
  }
  return out;
}

/**
 * Gửi một hoặc nhiều ảnh song song qua UrlFetchApp.fetchAll tới các engine giải mã.
 */
function _runQrDecoderBatch(variants, enginesList, customApiUrl) {
  const jobs = [];
  for (let v = 0; v < variants.length; v++) {
    const item = variants[v];
    const byteLen = item.blob.getBytes().length;

    if (customApiUrl && /^https?:\/\//i.test(customApiUrl)) {
      jobs.push({
        engine: "CUSTOM_API",
        scaleLabel: item.label,
        req: {
          url: customApiUrl,
          method: "post",
          payload: { file: item.blob },
          muteHttpExceptions: true
        }
      });
    }

    if (enginesList.indexOf("AISENSE_ZBAR") !== -1 && byteLen <= 4 * 1024 * 1024) {
      jobs.push({
        engine: "AISENSE_ZBAR",
        scaleLabel: item.label,
        req: {
          url: "https://aisenseapi.com/services/v1/qrcode_decode",
          method: "post",
          payload: { qrcode_image: item.blob },
          muteHttpExceptions: true
        }
      });
    }

    if (enginesList.indexOf("ZXING_TRY_HARDER") !== -1 && byteLen <= 5 * 1024 * 1024) {
      jobs.push({
        engine: "ZXING_TRY_HARDER",
        scaleLabel: item.label,
        req: {
          url: "https://zxing.org/w/decode",
          method: "post",
          payload: { f: item.blob },
          muteHttpExceptions: true
        }
      });
    }

    if (enginesList.indexOf("QRSERVER_ZXING") !== -1 && byteLen <= 980 * 1024) {
      jobs.push({
        engine: "QRSERVER_ZXING",
        scaleLabel: item.label,
        req: {
          url: "https://api.qrserver.com/v1/read-qr-code/",
          method: "post",
          payload: { file: item.blob },
          muteHttpExceptions: true
        }
      });
    }
  }

  if (jobs.length === 0) return null;

  const responses = UrlFetchApp.fetchAll(jobs.map(function(j) { return j.req; }));
  for (let i = 0; i < responses.length; i++) {
    const decoded = _parseDecoderResponse(jobs[i].engine, responses[i]);
    if (decoded) {
      return {
        ok: true,
        text: decoded,
        engine: jobs[i].engine,
        scaleLabel: jobs[i].scaleLabel
      };
    }
  }
  return null;
}

/**
 * Pipeline giải mã QR chuyên sâu cho ảnh thẻ nhỏ, nghiêng hoặc rung mờ.
 */
function decodeQrFromImageBlobDeep(blob, existingDriveFileId, options) {
  const started = Date.now();
  if (!blob) return { ok: false, elapsedMs: 0 };

  const opts = options || {};
  const deepScan = opts.deepScan !== false;
  const customApiUrl = String(opts.customApiUrl || "").trim();

  let tempFile = null;
  let workingDriveId = existingDriveFileId || "";

  try {
    const ensureTempDriveId = function() {
      if (workingDriveId) return workingDriveId;
      tempFile = DriveApp.createFile(blob.setName("qr_tmp_" + Date.now() + ".jpg"));
      workingDriveId = tempFile.getId();
      return workingDriveId;
    };

    // Bước 1: Nếu ảnh quá nặng (> 950KB), tạo bản nén nét 1600px từ Drive để mọi engine không từ chối dung lượng
    let primaryVariants = [];
    if (blob.getBytes().length <= QR_MAX_DIRECT_BYTES) {
      primaryVariants.push({ label: "Gốc", blob: blob });
    } else {
      const scaled1600 = _fetchDriveMultiScaleBlobs(ensureTempDriveId(), [1600]);
      if (scaled1600.length > 0) {
        primaryVariants = scaled1600;
      } else {
        primaryVariants.push({ label: "Gốc", blob: blob });
      }
    }

    // Bước 2: Quét Tầng 1 siêu tốc bằng ZBar + QRServer (tách ZXing.org chậm ra tầng 3 để không kéo nghẽn fetchAll)
    const fastHit = _runQrDecoderBatch(
      primaryVariants,
      ["AISENSE_ZBAR", "QRSERVER_ZXING"],
      customApiUrl
    );
    if (fastHit) {
      fastHit.elapsedMs = Date.now() - started;
      return fastHit;
    }

    // Bước 3: Chế độ chuyên sâu (Tháp đa tỷ lệ 1024px & 640px) xử lý ảnh thẻ QR bé hoặc rung mờ
    let pyramidForFallback = null;
    if (deepScan) {
      const dId = ensureTempDriveId();
      const targetScales = QR_PYRAMID_SIZES;
      const pyramid = _fetchDriveMultiScaleBlobs(dId, targetScales);
      if (pyramid.length > 0) {
        pyramidForFallback = pyramid;
        const deepHit = _runQrDecoderBatch(
          pyramid,
          ["AISENSE_ZBAR", "QRSERVER_ZXING"],
          customApiUrl
        );
        if (deepHit) {
          deepHit.elapsedMs = Date.now() - started;
          return deepHit;
        }
      }
    }

    // Bước 4 (Fallback cuối cùng cho ca cực khó): gọi ZXing TRY_HARDER trên biến thể tối ưu 1024px/Gốc
    if (opts.tryHarderFallback !== false) {
      const zxingCandidate = (pyramidForFallback && pyramidForFallback.length > 0)
        ? [pyramidForFallback[0]]
        : [primaryVariants[0]];
      const hardHit = _runQrDecoderBatch(
        zxingCandidate,
        ["ZXING_TRY_HARDER"],
        ""
      );
      if (hardHit) {
        hardHit.elapsedMs = Date.now() - started;
        return hardHit;
      }
    }
  } catch (err) {
    logDebug("QR_DECODE_DEEP_ERR", String(err));
  } finally {
    if (tempFile) {
      try { tempFile.setTrashed(true); } catch (te) {}
    }
  }

  return { ok: false, elapsedMs: Date.now() - started };
}

/**
 * Giải mã an toàn chuỗi Hex UTF-8 (thường dùng trong mã QR Thẻ BHYT, một số đơn vị BHXH)
 * sang chuỗi Tiếng Việt có dấu chuẩn, tránh nhận nhầm số CCCD / SĐT / Ngày tháng.
 */
function _decodeHexUtf8Safe(rawSegment, forceHex) {
  const orig = String(rawSegment || "").trim();
  if (!orig) return { decoded: false, value: orig };

  let candidate = orig;
  let hadTrailingDollar = false;
  if (/\$+$/.test(candidate) && candidate.length > 6) {
    hadTrailingDollar = true;
    candidate = candidate.replace(/\$+$/, "").trim();
  }
  candidate = candidate.replace(/^0x/i, "").replace(/\\x/gi, "").replace(/%/g, "");

  const isSpacedHexPairs = /^([0-9a-fA-F]{2}\s+)+[0-9a-fA-F]{2}$/.test(candidate);
  const clean = (forceHex || isSpacedHexPairs) ? candidate.replace(/\s+/g, "") : candidate;

  if (clean.length < (forceHex ? 2 : 6) || clean.length % 2 !== 0) {
    return { decoded: false, value: orig };
  }
  if (!/^[0-9a-fA-F]+$/.test(clean)) {
    return { decoded: false, value: orig };
  }
  // Không tự động giải mã chuỗi thuần số (CCCD, SĐT, ddMMyyyy) khi ở chế độ AUTO
  if (!forceHex && !/[a-fA-F]/.test(clean)) {
    return { decoded: false, value: orig };
  }

  try {
    const pairs = clean.match(/.{2}/g);
    if (!pairs) return { decoded: false, value: orig };
    const text = decodeURIComponent("%" + pairs.join("%"));
    if (!text || text.indexOf("\uFFFD") !== -1) {
      return { decoded: false, value: orig };
    }
    if (/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/.test(text)) {
      return { decoded: false, value: orig };
    }
    if (!forceHex) {
      if (!/[a-zA-Z\u00C0-\u1EF9]/.test(text)) {
        return { decoded: false, value: orig };
      }
    }
    return { decoded: true, value: text.trim() + (hadTrailingDollar ? "" : "") };
  } catch (e) {
    return { decoded: false, value: orig };
  }
}

/**
 * Tách dữ liệu QR và ánh xạ theo đúng quy tắc người dùng tự cài đặt ở Index.html.
 */
function parseQrByIndexConfig(qrText, settings) {
  const raw = String(qrText || "").trim();
  const cfg = settings || defaultQrConfig();
  const delimMode = String(cfg.qrDelimiter || "AUTO");
  const autoDecodeHex = cfg.qrDecodeHexUtf8 !== false;

  let parts = [];
  if (delimMode === "NONE") {
    parts = [raw];
  } else if (delimMode === "\\n" || delimMode === "NEWLINE") {
    parts = raw.split(/\r?\n/).map(function(s) { return s.trim(); });
  } else if (delimMode === "|" || delimMode === ";" || delimMode === ",") {
    parts = raw.split(delimMode).map(function(s) { return s.trim(); });
  } else {
    // AUTO: Chọn ký tự phân tách xuất hiện tự nhiên nhiều phần nhất
    const pipes = raw.indexOf("|") !== -1 ? raw.split("|").map(function(s) { return s.trim(); }) : [];
    const lines = raw.indexOf("\n") !== -1 ? raw.split(/\r?\n/).map(function(s) { return s.trim(); }) : [];
    const semis = raw.indexOf(";") !== -1 ? raw.split(";").map(function(s) { return s.trim(); }) : [];
    const candidates = [pipes, lines, semis];
    let best = [];
    for (let i = 0; i < candidates.length; i++) {
      if (candidates[i].length > best.length) best = candidates[i];
    }
    parts = best.length >= 2 ? best : [raw];
  }

  const rules = Array.isArray(cfg.qrFieldRules) ? cfg.qrFieldRules : [];
  const ruleMap = {};
  rules.forEach(function(r) {
    const idx = Number(r && r.index);
    const target = String((r && r.targetField) || "").trim();
    const decodeMode = String((r && r.decodeMode) || "AUTO").toUpperCase();
    if (idx >= 1 && target) {
      ruleMap[idx] = { targetField: target, decodeMode: decodeMode };
    }
  });

  const decodedParts = [];
  const mappedFields = [];
  const indexedParts = [];
  for (let i = 0; i < parts.length; i++) {
    const partIndex = i + 1;
    const rawVal = parts[i];
    const rule = ruleMap[partIndex] || null;
    const targetName = rule ? rule.targetField : "";
    const dMode = rule ? rule.decodeMode : "AUTO";

    let val = rawVal;
    let hexDecoded = false;
    if (dMode === "HEX_UTF8") {
      const hexRes = _decodeHexUtf8Safe(rawVal, true);
      val = hexRes.value;
      hexDecoded = hexRes.decoded;
    } else if (dMode !== "RAW" && autoDecodeHex) {
      const autoHexRes = _decodeHexUtf8Safe(rawVal, false);
      val = autoHexRes.value;
      hexDecoded = autoHexRes.decoded;
    }

    decodedParts.push(val);
    indexedParts.push({
      index: partIndex,
      value: val,
      rawValue: rawVal,
      hexDecoded: hexDecoded,
      decodeMode: dMode,
      targetField: targetName
    });
    if (targetName && val) {
      mappedFields.push({ label: targetName, value: val });
    }
  }

  return {
    raw: raw,
    parts: decodedParts,
    indexedParts: indexedParts,
    mappedFields: mappedFields,
    hasMapping: mappedFields.length > 0
  };
}

function _formatQrParsedSummary(parsedQr) {
  if (!parsedQr) return "";
  if (parsedQr.hasMapping) {
    return parsedQr.mappedFields.map(function(m) {
      return "- " + m.label + ": " + m.value;
    }).join("\n");
  }
  if (parsedQr.parts.length > 1) {
    return parsedQr.parts.map(function(v, idx) {
      return "- Mục " + (idx + 1) + ": " + (v || "(Trống)");
    }).join("\n");
  }
  return parsedQr.raw;
}

/**
 * Chuẩn hóa giá trị QR khi ghi vào một cột cụ thể (nếu cột thuộc dạng Ngày/SĐT/Email thì tự định dạng).
 */
function _normalizeValueForTargetCol(colName, val, fieldTypes) {
  const rawVal = String(val || "").trim();
  if (!rawVal) return "";
  try {
    const fType = detectFieldType(colName, fieldTypes);
    if (fType === "GENDER") {
      if (rawVal === "1") return "Nam";
      if (rawVal === "2") return "Nữ";
    }
    if (fType === "DATE" && /^\d{8}$/.test(rawVal)) {
      // Hỗ trợ chuỗi ngày dính liền dạng ddMMyyyy phổ biến trong QR thẻ
      const d = rawVal.slice(0, 2) + "/" + rawVal.slice(2, 4) + "/" + rawVal.slice(4, 8);
      const parsed8 = smartParseField(colName, d, fieldTypes);
      if (parsed8 && parsed8.ok) return parsed8.value;
    }
    const parsed = smartParseField(colName, rawVal, fieldTypes);
    if (parsed && parsed.ok) return parsed.value;
  } catch (e) {}
  return rawVal;
}

/**
 * Tìm cột đích trong bảng HoSo thông minh (chịu được trường hợp đổi tên nhẹ hoặc thêm chú thích trong ngoặc).
 */
function _resolveHeaderColumnSmart(headers, ruleLabel, evFields, evFieldTypes) {
  const target = String(ruleLabel || "").trim();
  if (!target || !headers || headers.length <= 7) return null;

  const normCore = function(s) {
    return normalizeVi(String(s || "").replace(/\([^)]*\)/g, " ")).replace(/\s+/g, " ").trim();
  };

  // Ưu tiên khớp đúng thứ tự các trường đang hoạt động của sự kiện trước
  if (Array.isArray(evFields) && evFields.length > 0) {
    const activeSet = {};
    for (let i = 0; i < evFields.length; i++) {
      const fn = String(evFields[i] || "").trim();
      const idx = headers.indexOf(fn);
      if (idx >= 7) activeSet[idx] = fn;
    }

    // 1. Khớp chính xác / khớp không dấu trên cột đang hoạt động
    const tNorm = normalizeVi(target);
    const tCore = normCore(target);
    for (let c = 7; c < headers.length; c++) {
      if (!activeSet[c]) continue;
      if (headers[c] === target || normalizeVi(headers[c]) === tNorm) {
        return { name: headers[c], col: c + 1, idx0: c };
      }
    }
    for (let c = 7; c < headers.length; c++) {
      if (!activeSet[c]) continue;
      if (tCore && normCore(headers[c]) === tCore) {
        return { name: headers[c], col: c + 1, idx0: c };
      }
    }
    // 2. Dùng bộ khớp gợi ý tự nhiên của sự kiện (loại ngoặc, nhận diện SĐT/CCCD/Ngày sinh...)
    try {
      const naturalHit = findFieldByNaturalHint(evFields, target, evFieldTypes || {});
      if (naturalHit && naturalHit.name) {
        const hIdx = headers.indexOf(naturalHit.name);
        if (hIdx >= 7) return { name: headers[hIdx], col: hIdx + 1, idx0: hIdx };
      }
    } catch (ne) {}
  }

  // 3. Dự phòng dò trên toàn bộ headers từ cột 8 trở đi
  const tNorm2 = normalizeVi(target);
  const tCore2 = normCore(target);
  for (let c = 7; c < headers.length; c++) {
    if (headers[c] && (headers[c] === target || normalizeVi(headers[c]) === tNorm2)) {
      return { name: headers[c], col: c + 1, idx0: c };
    }
  }
  for (let c = 7; c < headers.length; c++) {
    if (headers[c] && tCore2 && normCore(headers[c]) === tCore2) {
      return { name: headers[c], col: c + 1, idx0: c };
    }
  }
  return null;
}

/**
 * Khi sự kiện có nhiều loại QR khác nhau (VD: QR CCCD + QR BHYT), chọn đúng bộ quy tắc khớp với nội dung QR vừa quét được.
 */
function _selectBestQrConfigForScannedText(qrText, fallbackCfg, evObj, preferredFieldName, atQrStep) {
  if (!evObj || !evObj.qrConfig || !evObj.qrConfig.fieldQrMap) return fallbackCfg;
  const mapObj = evObj.qrConfig.fieldQrMap;
  const base = evObj.qrConfig || fallbackCfg;
  const evFields = Array.isArray(evObj.fields) ? evObj.fields : [];
  const evTypes = evObj.fieldTypes || {};

  const scoreCandidate = function(subCfg, isPreferred) {
    if (!subCfg || !Array.isArray(subCfg.qrFieldRules) || subCfg.qrFieldRules.length === 0) return -1;
    const mergedCfg = Object.assign({}, base, subCfg);
    const parsed = parseQrByIndexConfig(qrText, mergedCfg);
    if (!parsed || !parsed.hasMapping) return 0;

    let score = isPreferred ? 2 : 0;
    const partCount = (parsed.parts || []).length;
    parsed.mappedFields.forEach(function(m) {
      const fType = detectFieldType(m.label, evTypes);
      const valStr = String(m.value || "").trim();
      if (!valStr) return;
      // Chỉ tính điểm nếu giá trị hợp với kiểu dữ liệu cột đích
      if (fType === "DATE") {
        const cleanVal = _normalizeValueForTargetCol(m.label, valStr, evTypes);
        if (/^\d{2}\/\d{2}\/\d{4}$/.test(cleanVal)) score += 3;
        else score -= 1;
      } else if (fType === "GENDER") {
        const g = normalizeVi(valStr);
        if (g === "nam" || g === "nu" || valStr === "1" || valStr === "2") score += 3;
        else score -= 1;
      } else if (fType === "NAME") {
        if (!/\d/.test(valStr) && valStr.split(/\s+/).length >= 2) score += 3;
        else score -= 1;
      } else {
        score += 2;
      }
      if (evFields.length > 0 && _resolveHeaderColumnSmart(["", "", "", "", "", "", ""].concat(evFields), m.label, evFields, evTypes)) {
        score += 1;
      }
    });

    // Thưởng thêm nếu số phần tách thực tế khớp với max rule index
    const maxRuleIdx = subCfg.qrFieldRules.reduce(function(acc, r) { return Math.max(acc, Number(r && r.index) || 0); }, 0);
    if (partCount >= 10 && maxRuleIdx >= 8) score += 3;
    else if (partCount >= 5 && partCount <= 8 && maxRuleIdx <= 8) score += 2;
    return score;
  };

  if (atQrStep && preferredFieldName && mapObj[preferredFieldName]) {
    const prefCfg = Object.assign({}, base, mapObj[preferredFieldName]);
    const prefScore = scoreCandidate(mapObj[preferredFieldName], true);
    // Nếu cấu hình bước hiện tại khớp tốt (>= 3 điểm), giữ nguyên cấu hình của chính bước đó
    if (prefScore >= 3) return prefCfg;
  }

  let bestCfg = fallbackCfg;
  let bestScore = scoreCandidate(fallbackCfg, false);
  Object.keys(mapObj).forEach(function(fn) {
    const sub = mapObj[fn];
    const sc = scoreCandidate(sub, fn === preferredFieldName);
    if (sc > bestScore) {
      bestScore = sc;
      bestCfg = Object.assign({}, base, sub);
    }
  });
  return bestCfg;
}

/**
 * So sánh 2 giá trị cũ - mới một cách thông minh (bỏ qua khác biệt hoa/thường, dấu thanh,
 * khoảng trắng thừa, +84 vs 0 với SĐT, hay ddMMyyyy vs dd/MM/yyyy với Ngày).
 */
function _valuesEquivalentSmart(oldVal, newVal, colName, fieldTypes) {
  const aRaw = String(oldVal || "").trim();
  const bRaw = String(newVal || "").trim();
  if (!aRaw || !bRaw) return false;
  if (aRaw === bRaw) return true;

  const aNorm = _normalizeValueForTargetCol(colName, aRaw, fieldTypes);
  const bNorm = _normalizeValueForTargetCol(colName, bRaw, fieldTypes);
  if (normalizeVi(aNorm) === normalizeVi(bNorm)) return true;

  const fType = detectFieldType(colName, fieldTypes);
  if (fType === "PHONE" || fType === "CCCD") {
    const aDig = aNorm.replace(/\D/g, "");
    const bDig = bNorm.replace(/\D/g, "");
    if (aDig && bDig && aDig === bDig) return true;
  }
  return false;
}

/**
 * Tự động đánh dấu hoàn tất (bỏ qua không hỏi lại) đối với các trường QR_IMAGE phía sau
 * nếu TOÀN BỘ các cột đích mà trường QR đó thu thập đã được điền đầy đủ từ trước.
 */
function _autoSkipSatisfiedQrFields(ev, sheetHS, targetRow, headers, rowAfter, qrConfig, sourceNote) {
  if (!ev || !ev.fields || !qrConfig || !qrConfig.fieldQrMap) return [];
  const skipped = [];
  for (let i = 0; i < ev.fields.length; i++) {
    const fn = ev.fields[i];
    if (detectFieldType(fn, ev.fieldTypes) !== "QR_IMAGE") continue;
    const hIdx = headers.indexOf(fn);
    if (hIdx === -1) continue;
    const curSelfVal = formatCellDisplay(rowAfter[hIdx]).trim();
    if (curSelfVal && curSelfVal !== "(Chưa cung cấp)") continue;

    const subCfg = qrConfig.fieldQrMap[fn];
    const subRules = (subCfg && Array.isArray(subCfg.qrFieldRules)) ? subCfg.qrFieldRules : [];
    const targetCols = subRules
      .map(function(r) { return String((r && r.targetField) || "").trim(); })
      .filter(Boolean);
    if (targetCols.length === 0) continue;

    let allTargetsFilled = true;
    for (let t = 0; t < targetCols.length; t++) {
      const resolvedCol = _resolveHeaderColumnSmart(headers, targetCols[t], ev.fields, ev.fieldTypes);
      if (!resolvedCol) { allTargetsFilled = false; break; }
      const v = formatCellDisplay(rowAfter[resolvedCol.idx0]).trim();
      if (!v || v === "(Chưa cung cấp)") {
        allTargetsFilled = false;
        break;
      }
    }

    if (allTargetsFilled) {
      setTextCellValue(sheetHS, targetRow, hIdx + 1, sourceNote || "Đã tự động đối chiếu từ dữ liệu trước (Bỏ qua quét lại)");
      rowAfter[hIdx] = sourceNote || "Đã tự động đối chiếu từ dữ liệu trước (Bỏ qua quét lại)";
      skipped.push(fn);
    }
  }
  return skipped;
}

function _buildQrConflictPromptMessage(conflicts) {
  const lines = conflicts.map(function(c, i) {
    return (i + 1) + ". " + c.label + ":\n   • Đã có trước: " + c.oldVal + "\n   • Mới quét: " + c.newVal;
  });
  return "PHÁT HIỆN THÔNG TIN KHÁC VỚI LẦN QUÉT / NHẬP TRƯỚC:\n" +
    lines.join("\n") +
    "\n\nBạn muốn xử lý thế nào?\n" +
    "- Nhắn '1' (hoặc 'giu') để GIỮ LẠI dữ liệu cũ\n" +
    "- Nhắn '2' (hoặc 'moi') để CẬP NHẬT theo dữ liệu mới";
}

/**
 * Điền các trường đã ánh xạ từ QR vào hồ sơ đang mở trên Sheet (chống lặp, bỏ qua trường trùng,
 * và phát hiện xung đột dữ liệu để hỏi xác nhận từ người dân).
 */
function applyQrParsedToOpenRecord(maHoSo, eventId, parsedQr, displayName, qrImageUrl, advanceStepIfQrField) {
  const ctx = resolveContext(eventId);
  const sheetHS = ctx.ss.getSheetByName(SHEET_HOSO);
  const ev = (eventId && eventId !== "DEFAULT") ? findEventById(eventId) : null;
  const evFields = (ev && Array.isArray(ev.fields)) ? ev.fields : [];

  if (evFields.length > 0) {
    syncEventSheetColumns(ctx.ss, evFields);
  }

  let dataHS = sheetHS.getDataRange().getValues();
  let headers = dataHS[0].map(function(h) { return String(h).trim(); });
  let targetRow = -1;
  for (let i = dataHS.length - 1; i >= 1; i--) {
    if (String(dataHS[i][0]) === String(maHoSo)) {
      targetRow = i + 1;
      break;
    }
  }
  if (targetRow === -1) return { ok: false };

  const now = Utilities.formatDate(new Date(), "GMT+7", "dd/MM/yyyy HH:mm:ss");
  const updatedList = [];
  const matchedSameList = [];
  const conflictsList = [];
  const fieldTypes = (ev && ev.fieldTypes) ? ev.fieldTypes : {};
  const existingRowVals = sheetHS.getRange(targetRow, 1, 1, headers.length).getValues()[0];

  if (parsedQr.hasMapping) {
    parsedQr.mappedFields.forEach(function(item) {
      const targetCol = _resolveHeaderColumnSmart(headers, item.label, evFields, fieldTypes);
      if (!targetCol) return;

      const cleanVal = _normalizeValueForTargetCol(targetCol.name, item.value, fieldTypes);
      if (!cleanVal) return;

      const oldVal = formatCellDisplay(existingRowVals[targetCol.idx0]).trim();
      if (!oldVal || oldVal === "(Chưa cung cấp)") {
        // Ô còn trống -> điền mới
        setTextCellValue(sheetHS, targetRow, targetCol.col, cleanVal);
        existingRowVals[targetCol.idx0] = cleanVal;
        updatedList.push({ label: targetCol.name, value: cleanVal });
      } else if (_valuesEquivalentSmart(oldVal, cleanVal, targetCol.name, fieldTypes)) {
        // Đã có trước và trùng khớp -> tự động bỏ qua
        matchedSameList.push({ label: targetCol.name, value: oldVal });
      } else {
        // Bất thường: dữ liệu mới khác dữ liệu đã lưu -> lưu danh sách hỏi xác nhận, chưa ghi đè vội
        conflictsList.push({
          label: targetCol.name,
          col: targetCol.col,
          oldVal: oldVal,
          newVal: cleanVal
        });
      }
    });
  }

  // Lưu/kiểm tra lịch sử quét QR theo từng hồ sơ để phát hiện trùng lặp hoặc khác biệt kể cả khi đã điền xong form
  const histKey = "QR_HIST_" + (eventId || "DEFAULT") + "_" + maHoSo;
  let prevQrList = [];
  try {
    const rawHist = PropertiesService.getScriptProperties().getProperty(histKey);
    if (rawHist) prevQrList = JSON.parse(rawHist) || [];
  } catch (he) {}
  const exactPrevMatch = prevQrList.some(function(h) { return h && h.raw === parsedQr.raw; });
  const hasDifferentPrevQr = prevQrList.length > 0 && !exactPrevMatch;

  // Lưu bản ghi QR hiện tại vào lịch sử hồ sơ (giữ tối đa 10 lần gần nhất)
  try {
    prevQrList.push({
      raw: parsedQr.raw,
      parts: parsedQr.parts,
      at: now
    });
    if (prevQrList.length > 10) prevQrList = prevQrList.slice(prevQrList.length - 10);
    PropertiesService.getScriptProperties().setProperty(histKey, JSON.stringify(prevQrList));
  } catch (se) {}

  // Nếu sự kiện đang đứng ở một trường kiểu QR_IMAGE hoặc MEDIA, ghi nhận tệp/link rút gọn vào ô trường đó
  let stepFieldFilled = false;
  let formCompletedNow = false;
  let nextQuestionPrompt = "";
  let conflictPrompt = "";
  let autoSkippedQrFields = [];
  const shortMediaUrl = qrImageUrl ? shortenUrlWithIsGd(qrImageUrl) : "";
  const chatId = String(dataHS[targetRow - 1][2]);

  if (ev && evFields.length > 0) {
    const formState = getUserFormState(chatId, eventId);
    if (formState && String(formState.maHoSo) === String(maHoSo)) {
      const curStep = Number(formState.step) || 0;
      const isEditingOne = typeof formState.editingIndex === "number" && formState.editingIndex >= 0 && formState.editingIndex < evFields.length;
      const activeIdx = isEditingOne ? formState.editingIndex : curStep;
      if (activeIdx < evFields.length) {
        const curField = evFields[activeIdx];
        const curType = detectFieldType(curField, fieldTypes);
        if (advanceStepIfQrField && (curType === "QR_IMAGE" || curType === "MEDIA")) {
          const targetColIdx = headers.indexOf(curField) + 1;
          if (targetColIdx > 0) {
            const cellSummary = shortMediaUrl
              ? ((curType === "QR_IMAGE" ? "Đã quét QR (" : "Đã gửi tệp (") + shortMediaUrl + ")")
              : parsedQr.raw.substring(0, 200);
            setTextCellValue(sheetHS, targetRow, targetColIdx, cellSummary);
            existingRowVals[targetColIdx - 1] = cellSummary;
            stepFieldFilled = true;
          }
        }
      }

      // Kiểm tra các trường QR phía sau đã đủ toàn bộ cột đích chưa -> tự động bỏ qua không hỏi lại
      autoSkippedQrFields = _autoSkipSatisfiedQrFields(
        ev,
        sheetHS,
        targetRow,
        headers,
        existingRowVals,
        ev.qrConfig,
        shortMediaUrl ? ("Đã đủ dữ liệu từ QR trước (" + shortMediaUrl + ")") : ""
      );

      if (conflictsList.length === 0) {
        if (isEditingOne && (updatedList.length > 0 || matchedSameList.length > 0 || stepFieldFilled)) {
          if (curStep < evFields.length) {
            setUserFormState(chatId, eventId, { maHoSo: maHoSo, step: curStep });
            nextQuestionPrompt = "\n\nTiếp tục " + buildStepPromptText(curStep, evFields.length, evFields[curStep], fieldTypes, false);
          } else {
            clearUserFormState(chatId, eventId);
          }
        } else {
          // Tìm ô còn trống kế tiếp (dùng ngay mảng existingRowVals vừa cập nhật để tránh độ trễ đồng bộ Sheet)
          const rowAfter = existingRowVals;
          let nextEmpty = -1;
          for (let i = 0; i < evFields.length; i++) {
            if (!_isCitizenAskedField(ev, evFields[i])) continue;
            const hIdx = headers.indexOf(evFields[i]);
            const valStr = hIdx === -1 ? "" : String(rowAfter[hIdx] || "").trim();
            if (hIdx === -1 || !valStr) {
              nextEmpty = i;
              break;
            }
          }

          if (nextEmpty !== -1 && (updatedList.length > 0 || matchedSameList.length > 0 || stepFieldFilled || autoSkippedQrFields.length > 0)) {
            setUserFormState(chatId, eventId, { maHoSo: maHoSo, step: nextEmpty });
            nextQuestionPrompt = "\n\n" + buildStepPromptText(nextEmpty, evFields.length, evFields[nextEmpty], fieldTypes, false);
          } else if (nextEmpty === -1 && (updatedList.length > 0 || matchedSameList.length > 0 || stepFieldFilled)) {
            formCompletedNow = true;
            updateHoSoSummary(sheetHS, targetRow, headers, evFields, displayName);
            clearUserFormState(chatId, eventId);
            setUserEventContext(chatId, "DEFAULT");
          }
        }
      }
    }

    // Luôn xử lý hỏi xác nhận xung đột dù người dân đang nhập form hay đã hoàn tất các bước trước đó
    if (conflictsList.length > 0) {
      const curFs = getUserFormState(chatId, eventId);
      const resumeStep = curFs ? (Number(curFs.step) || 0) : evFields.length;
      setUserFormState(chatId, eventId, {
        maHoSo: maHoSo,
        step: resumeStep,
        pendingQrConflicts: conflictsList
      });
      if (eventId && eventId !== "DEFAULT") {
        setUserEventContext(chatId, eventId);
      }
      conflictPrompt = _buildQrConflictPromptMessage(conflictsList);
    }
  } else if (updatedList.length > 0) {
    const summaryAdd = updatedList.map(function(u) { return u.label + ": " + u.value; }).join(" | ");
    const oldNoiDung = String(dataHS[targetRow - 1][3] || "");
    if (oldNoiDung.indexOf(summaryAdd) === -1) {
      sheetHS.getRange(targetRow, 4).setValue(oldNoiDung ? (oldNoiDung + "\n[QR] " + summaryAdd) : ("[QR] " + summaryAdd));
    }
  }

  if ((updatedList.length > 0 || stepFieldFilled || autoSkippedQrFields.length > 0) && ev && evFields.length > 0 && !formCompletedNow) {
    updateHoSoSummary(sheetHS, targetRow, headers, evFields, displayName);
  }

  sheetHS.getRange(targetRow, 7).setValue(now);

  return {
    ok: true,
    updatedList: updatedList,
    matchedSameList: matchedSameList,
    conflictsList: conflictsList,
    conflictPrompt: conflictPrompt,
    exactPrevMatch: exactPrevMatch,
    hasDifferentPrevQr: hasDifferentPrevQr,
    autoSkippedQrFields: autoSkippedQrFields,
    qrFieldFilled: stepFieldFilled,
    formCompletedNow: formCompletedNow,
    nextQuestionPrompt: nextQuestionPrompt
  };
}

/**
 * Xử lý câu trả lời của người dân khi hệ thống phát hiện xung đột dữ liệu giữa lần quét/nhập trước và lần quét QR này.
 */
function handlePendingQrConflictReply(chatId, eventId, rawText, displayName) {
  if (!eventId || eventId === "DEFAULT") return null;
  const formState = getUserFormState(chatId, eventId);
  if (!formState || !Array.isArray(formState.pendingQrConflicts) || formState.pendingQrConflicts.length === 0) {
    return null;
  }

  const conflicts = formState.pendingQrConflicts;
  const maHS = formState.maHoSo;
  const ev = findEventById(eventId);
  const norm = normalizeVi(rawText).replace(/[^\w\s:,]/g, "").trim();

  // Nhận diện nhanh chọn chung cho tất cả: 1 / giữ / giữ cũ / cũ  HOẶC  2 / mới / cập nhật / lấy mới
  const isKeepAll = /^(1|giu|giu cu|giu lai|giu nguyen|cu|dung cu|lay cu|khong doi|ko doi)$/.test(norm);
  const isUseNewAll = /^(2|moi|lay moi|dung moi|cap nhat|doi moi|thay the|ok moi)$/.test(norm);

  let decisions = null;
  if (isKeepAll) {
    decisions = conflicts.map(function() { return "KEEP"; });
  } else if (isUseNewAll) {
    decisions = conflicts.map(function() { return "NEW"; });
  } else {
    // Hỗ trợ chọn lẻ từng mục dạng "1 giu, 2 moi" hoặc "1: moi"
    const perMap = {};
    const pairRe = /(\d+)\s*[:=]?\s*(giu(?:\s*cu|\s*lai)?|cu|moi|cap\s*nhat|1|2)/g;
    let m;
    while ((m = pairRe.exec(norm)) !== null) {
      const idx1 = Number(m[1]);
      if (idx1 >= 1 && idx1 <= conflicts.length) {
        const act = m[2];
        perMap[idx1 - 1] = /^(moi|cap\s*nhat|2)$/.test(act) ? "NEW" : "KEEP";
      }
    }
    if (Object.keys(perMap).length > 0) {
      decisions = conflicts.map(function(_, i) { return perMap[i] || "KEEP"; });
    }
  }

  if (!decisions) {
    return "Bạn vui lòng chọn:\n" +
      "- Nhắn '1' (hoặc 'giu') để GIỮ LẠI dữ liệu cũ\n" +
      "- Nhắn '2' (hoặc 'moi') để CẬP NHẬT theo dữ liệu mới quét\n\n" +
      conflicts.map(function(c, i) { return (i + 1) + ". " + c.label + ": Cũ [" + c.oldVal + "] / Mới [" + c.newVal + "]"; }).join("\n");
  }

  const ctx = resolveContext(eventId);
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

  const keptNames = [];
  const updatedNames = [];
  const now = Utilities.formatDate(new Date(), "GMT+7", "dd/MM/yyyy HH:mm:ss");
  const logSender = displayName ? (displayName + " (Zalo - Xác nhận QR)") : "Người dân / Đoàn viên (Zalo)";

  if (targetRow !== -1) {
    for (let i = 0; i < conflicts.length; i++) {
      const cf = conflicts[i];
      if (decisions[i] === "NEW") {
        setTextCellValue(sheetHS, targetRow, cf.col, cf.newVal);
        updatedNames.push(cf.label + ": " + cf.newVal);
      } else {
        keptNames.push(cf.label + ": " + cf.oldVal);
      }
    }
    sheetHS.getRange(targetRow, 7).setValue(now);

    const logParts = [];
    if (updatedNames.length > 0) logParts.push("[Cập nhật theo QR mới] " + updatedNames.join("; "));
    if (keptNames.length > 0) logParts.push("[Giữ dữ liệu cũ] " + keptNames.join("; "));
    appendChatLog(maHS, logSender, logParts.join("\n"), eventId);

    if (ev && ev.fields && ev.fields.length > 0) {
      const rowAfter = sheetHS.getRange(targetRow, 1, 1, headers.length).getValues()[0];
      _autoSkipSatisfiedQrFields(ev, sheetHS, targetRow, headers, rowAfter, ev.qrConfig, "Đã xác nhận từ dữ liệu QR");
      const finalRowVals = sheetHS.getRange(targetRow, 1, 1, headers.length).getValues()[0];
      let nextEmpty = -1;
      for (let k = 0; k < ev.fields.length; k++) {
        if (!_isCitizenAskedField(ev, ev.fields[k])) continue;
        const hIdx = headers.indexOf(ev.fields[k]);
        if (hIdx === -1 || !String(finalRowVals[hIdx] || "").trim()) {
          nextEmpty = k;
          break;
        }
      }

      const confirmLines = [];
      if (keptNames.length > 0) confirmLines.push("Đã giữ nguyên: " + keptNames.join(", "));
      if (updatedNames.length > 0) confirmLines.push("Đã cập nhật mới: " + updatedNames.join(", "));

      if (nextEmpty !== -1) {
        setUserFormState(chatId, eventId, { maHoSo: maHS, step: nextEmpty });
        updateHoSoSummary(sheetHS, targetRow, headers, ev.fields, displayName);
        return confirmLines.join("\n") + "\n\n" + buildStepPromptText(nextEmpty, ev.fields.length, ev.fields[nextEmpty], ev.fieldTypes, false);
      }

      updateHoSoSummary(sheetHS, targetRow, headers, ev.fields, displayName);
      clearUserFormState(chatId, eventId);
      setUserEventContext(chatId, "DEFAULT");
      completeFormAndTriggerReceiptOrSignature(
        chatId,
        maHS,
        eventId,
        displayName,
        "HOÀN TẤT ĐĂNG KÝ [" + maHS + "]!\n" + confirmLines.join("\n") + "\n(Nếu muốn sửa mục nào trước khi ký, bạn nhắn 'sửa')"
      );
      return "__SENT__";
    }
  }

  setUserFormState(chatId, eventId, { maHoSo: maHS, step: formState.step || 0 });
  return "Đã ghi nhận lựa chọn của bạn cho hồ sơ [" + maHS + "].";
}

/**
 * Lấy thông tin trường hiện tại của người dân nếu đang ở giữa form sự kiện.
 */
function getCurrentEventStepInfo(chatId, eventId) {
  if (!eventId || eventId === "DEFAULT") return null;
  const ev = findEventById(eventId);
  if (!ev || !ev.fields || ev.fields.length === 0) return null;
  const fs = getUserFormState(chatId, eventId);
  if (!fs) return null;
  const step = Number(fs.step) || 0;
  if (typeof fs.editingIndex === "number" && fs.editingIndex >= 0 && fs.editingIndex < ev.fields.length) {
    const fnEdit = ev.fields[fs.editingIndex];
    return {
      fieldName: fnEdit,
      fieldType: detectFieldType(fnEdit, ev.fieldTypes),
      stepIndex: fs.editingIndex,
      isEditingOne: true
    };
  }
  if (step < ev.fields.length) {
    const fn = ev.fields[step];
    return {
      fieldName: fn,
      fieldType: detectFieldType(fn, ev.fieldTypes),
      stepIndex: step,
      isEditingOne: false
    };
  }
  return null;
}

function isUserAtQrEventField(chatId, eventId) {
  const info = getCurrentEventStepInfo(chatId, eventId);
  return !!(info && info.fieldType === "QR_IMAGE");
}

function getEventQrSettings(eventId) {
  if (!eventId || eventId === "DEFAULT") return defaultQrConfig();
  const ev = findEventById(eventId);
  if (ev && ev.qrConfig) return sanitizeQrConfig(ev.qrConfig);
  return defaultQrConfig();
}

/**
 * Lấy cấu hình QR áp dụng riêng cho từng trường QR_IMAGE (nếu có), ngược lại dùng cấu hình QR của sự kiện.
 */
function getEffectiveQrSettingsForStep(eventId, fieldName) {
  const baseCfg = getEventQrSettings(eventId);
  const fn = String(fieldName || "").trim();
  if (fn && baseCfg.fieldQrMap && baseCfg.fieldQrMap[fn]) {
    const sub = baseCfg.fieldQrMap[fn];
    return Object.assign({}, baseCfg, {
      qrDeepScan: sub.qrDeepScan !== false,
      qrDecodeHexUtf8: sub.qrDecodeHexUtf8 !== false,
      qrAutoFillRecord: sub.qrAutoFillRecord !== false,
      qrReplyCitizen: sub.qrReplyCitizen !== false,
      qrDelimiter: sub.qrDelimiter || baseCfg.qrDelimiter || "AUTO",
      qrCustomApiUrl: sub.qrCustomApiUrl || baseCfg.qrCustomApiUrl || "",
      qrFieldRules: Array.isArray(sub.qrFieldRules) ? sub.qrFieldRules : []
    });
  }
  return baseCfg;
}

/**
 * Ghi nhận Ảnh/Tệp đính kèm cho trường kiểu MEDIA (VD: Ảnh CCCD mặt trước/sau, file PDF) và tự động chuyển sang bước kế tiếp.
 */
function recordMediaStepSubmission(maHoSo, eventId, stepInfo, savedFile, displayName) {
  if (!stepInfo || !stepInfo.fieldName) return { recorded: false };
  const ev = findEventById(eventId);
  if (!ev || !ev.fields || ev.fields.length === 0) return { recorded: false };

  const ctx = resolveContext(eventId);
  syncEventSheetColumns(ctx.ss, ev.fields);
  const sheetHS = ctx.ss.getSheetByName(SHEET_HOSO);
  const dataHS = sheetHS.getDataRange().getValues();
  const headers = dataHS[0].map(function(h) { return String(h).trim(); });

  let targetRow = -1;
  let chatId = "";
  for (let i = dataHS.length - 1; i >= 1; i--) {
    if (String(dataHS[i][0]) === String(maHoSo)) {
      targetRow = i + 1;
      chatId = String(dataHS[i][2]);
      break;
    }
  }
  if (targetRow === -1) return { recorded: false };

  const colIdx = headers.indexOf(stepInfo.fieldName) + 1;
  if (colIdx <= 0) return { recorded: false };

  const shortUrl = (savedFile && savedFile.url) ? shortenUrlWithIsGd(savedFile.url) : "";
  const cellVal = savedFile
    ? (savedFile.name + (shortUrl ? (" (" + shortUrl + ")") : ""))
    : "Đã gửi tệp";
  setTextCellValue(sheetHS, targetRow, colIdx, cellVal);

  const now = Utilities.formatDate(new Date(), "GMT+7", "dd/MM/yyyy HH:mm:ss");
  sheetHS.getRange(targetRow, 7).setValue(now);

  const formState = getUserFormState(chatId, eventId);
  let formCompletedNow = false;
  let nextQuestionPrompt = "";

  if (formState && String(formState.maHoSo) === String(maHoSo)) {
    const resumeStep = Number(formState.step) || 0;
    if (stepInfo.isEditingOne) {
      if (resumeStep < ev.fields.length) {
        setUserFormState(chatId, eventId, { maHoSo: maHoSo, step: resumeStep });
        nextQuestionPrompt = "\n\nTiếp tục " + buildStepPromptText(resumeStep, ev.fields.length, ev.fields[resumeStep], ev.fieldTypes, false);
      } else {
        clearUserFormState(chatId, eventId);
      }
      updateHoSoSummary(sheetHS, targetRow, headers, ev.fields, displayName);
    } else {
      const rowAfter = sheetHS.getRange(targetRow, 1, 1, headers.length).getValues()[0];
      let nextEmpty = -1;
      for (let i = stepInfo.stepIndex + 1; i < ev.fields.length; i++) {
        if (!_isCitizenAskedField(ev, ev.fields[i])) continue;
        const hIdx = headers.indexOf(ev.fields[i]);
        if (hIdx === -1 || !String(rowAfter[hIdx] || "").trim()) {
          nextEmpty = i;
          break;
        }
      }
      if (nextEmpty === -1) {
        for (let i = 0; i < stepInfo.stepIndex; i++) {
          if (!_isCitizenAskedField(ev, ev.fields[i])) continue;
          const hIdx = headers.indexOf(ev.fields[i]);
          if (hIdx === -1 || !String(rowAfter[hIdx] || "").trim()) {
            nextEmpty = i;
            break;
          }
        }
      }

      if (nextEmpty !== -1) {
        setUserFormState(chatId, eventId, { maHoSo: maHoSo, step: nextEmpty });
        updateHoSoSummary(sheetHS, targetRow, headers, ev.fields, displayName);
        nextQuestionPrompt = "\n\n" + buildStepPromptText(nextEmpty, ev.fields.length, ev.fields[nextEmpty], ev.fieldTypes, false);
      } else {
        formCompletedNow = true;
        updateHoSoSummary(sheetHS, targetRow, headers, ev.fields, displayName);
        clearUserFormState(chatId, eventId);
        setUserEventContext(chatId, "DEFAULT");
      }
    }
  }

  return {
    recorded: true,
    formCompletedNow: formCompletedNow,
    nextQuestionPrompt: nextQuestionPrompt
  };
}

/**
 * Hàm điều phối chính được gọi từ Code.gs khi người dân gửi ảnh / tệp qua Zalo.
 * Hỗ trợ cấu hình QR riêng từng trường (QR_IMAGE) và thu thập ảnh/tệp thay văn bản (MEDIA).
 */
function handleZaloMediaWithQrPipeline(data, message, media, chatId, activeEventId, displayName, botSettings) {
  const botCfg = botSettings || getBotSettings();
  const resolvedTarget = resolveTargetRecordForCitizenReply(chatId, activeEventId);
  let mediaEventId = resolvedTarget ? resolvedTarget.eventId : (activeEventId || "DEFAULT");
  let targetMaHS = resolvedTarget ? resolvedTarget.maHoSo : null;

  const stepInfo = getCurrentEventStepInfo(chatId, mediaEventId);
  const atQrStep = !!(stepInfo && stepInfo.fieldType === "QR_IMAGE");
  const atMediaStep = !!(stepInfo && stepInfo.fieldType === "MEDIA");

  // Nếu đang đứng ở bước MEDIA hoặc quét ảnh tự do trong sự kiện -> tự dò cấu hình QR phù hợp từ trường QR_IMAGE
  let qrCfg = getEffectiveQrSettingsForStep(mediaEventId, atQrStep ? stepInfo.fieldName : "");
  const evObjForMedia = (mediaEventId && mediaEventId !== "DEFAULT") ? findEventById(mediaEventId) : null;
  const hasEventQrFields = Boolean(
    evObjForMedia && Array.isArray(evObjForMedia.fields) && evObjForMedia.fields.some(function(fn) {
      return detectFieldType(fn, evObjForMedia.fieldTypes) === "QR_IMAGE";
    })
  );
  if (!atQrStep && (!qrCfg.qrFieldRules || qrCfg.qrFieldRules.length === 0) && evObjForMedia && Array.isArray(evObjForMedia.fields) && evObjForMedia.qrConfig && evObjForMedia.qrConfig.fieldQrMap) {
    const startIdx = stepInfo ? (stepInfo.stepIndex + 1) : 0;
    const fOrder = evObjForMedia.fields.slice(startIdx).concat(evObjForMedia.fields.slice(0, startIdx));
    for (let fi = 0; fi < fOrder.length; fi++) {
      const candFn = fOrder[fi];
      if (detectFieldType(candFn, evObjForMedia.fieldTypes) !== "QR_IMAGE") continue;
      const subMap = evObjForMedia.qrConfig.fieldQrMap[candFn];
      if (subMap && subMap.qrFieldRules && subMap.qrFieldRules.length > 0) {
        qrCfg = Object.assign({}, qrCfg, subMap);
        break;
      }
    }
  }
  const shouldAttemptQr = Boolean(qrCfg.qrEnabled || atQrStep || hasEventQrFields);

  // Nếu sự kiện hiện tại không bật quét QR và cũng không ở trường QR_IMAGE -> lưu file bình thường (và chuyển bước nếu ở trường MEDIA)
  if (!shouldAttemptQr) {
    if (!targetMaHS) {
      if (botCfg.autoCreateOnMessage) {
        const senderTag = displayName ? ("[" + displayName + "] ") : "";
        targetMaHS = saveRecordToSheet(chatId, senderTag + "Gửi tệp đính kèm: " + media.name, activeEventId);
        mediaEventId = activeEventId;
      } else {
        sendMessage(chatId, "Bạn vui lòng gửi thông tin hồ sơ trước theo cú pháp: hoso: [Họ tên] - [SĐT] - [Nội dung], sau đó mới gửi kèm ảnh/tệp nhé!");
        return ContentService.createTextOutput("OK");
      }
    }
    const savedNormal = saveZaloMediaToDrive(targetMaHS, media, mediaEventId, chatId);
    if (savedNormal) {
      if (atMediaStep) {
        const mRes = recordMediaStepSubmission(targetMaHS, mediaEventId, stepInfo, savedNormal, displayName);
        if (mRes.formCompletedNow) {
          completeFormAndTriggerReceiptOrSignature(
            chatId,
            targetMaHS,
            mediaEventId,
            displayName,
            "HOÀN TẤT ĐĂNG KÝ [" + targetMaHS + "]!\nĐã ghi nhận [" + stepInfo.fieldName + "] và lưu đầy đủ hồ sơ."
          );
        } else {
          sendMessage(
            chatId,
            "Đã nhận [" + stepInfo.fieldName + "] (" + savedNormal.name + ") cho hồ sơ [" + targetMaHS + "]." +
            (mRes.nextQuestionPrompt || "")
          );
        }
      } else {
        sendMessage(chatId, "Đã nhận và lưu tệp [" + savedNormal.name + "] vào hồ sơ " + targetMaHS + ".");
      }
    } else {
      logDebug("SAVE_MEDIA_FAIL", data ? JSON.stringify(data) : "");
      sendMessage(chatId, "Hệ thống chưa tải được tệp từ Zalo. Vui lòng thử gửi lại.");
    }
    touchUserActivity(chatId, true);
    return ContentService.createTextOutput("OK");
  }

  // Bắt đầu tải ảnh từ Zalo 1 lần dùng chung cho cả lưu Drive và quét QR
  const dl = fetchZaloMediaBlob(media);
  if (!dl.ok || !dl.blob) {
    logDebug("SAVE_MEDIA_FAIL", data ? JSON.stringify(data) : "");
    sendMessage(chatId, "Hệ thống chưa tải được tệp từ Zalo. Vui lòng thử gửi lại.");
    return ContentService.createTextOutput("OK");
  }

  // Nếu không phải định dạng ảnh (VD PDF/Word/Video file) -> lưu thẳng vào hồ sơ (và ghi bước MEDIA nếu đang ở bước MEDIA)
  if (!dl.isImage) {
    if (!targetMaHS) {
      if (botCfg.autoCreateOnMessage) {
        const senderTag0 = displayName ? ("[" + displayName + "] ") : "";
        targetMaHS = saveRecordToSheet(chatId, senderTag0 + "Gửi tệp đính kèm: " + media.name, activeEventId);
        mediaEventId = activeEventId;
      } else {
        sendMessage(chatId, "Bạn vui lòng gửi thông tin hồ sơ trước rồi mới gửi tệp nhé!");
        return ContentService.createTextOutput("OK");
      }
    }
    const savedDoc = saveMediaBlobToRecord(targetMaHS, dl.blob, media.name, mediaEventId, chatId);
    if (savedDoc) {
      if (atMediaStep) {
        const docStepRes = recordMediaStepSubmission(targetMaHS, mediaEventId, stepInfo, savedDoc, displayName);
        if (docStepRes.formCompletedNow) {
          completeFormAndTriggerReceiptOrSignature(
            chatId,
            targetMaHS,
            mediaEventId,
            displayName,
            "HOÀN TẤT ĐĂNG KÝ [" + targetMaHS + "]!\nĐã ghi nhận [" + stepInfo.fieldName + "] và lưu đầy đủ hồ sơ."
          );
        } else {
          sendMessage(
            chatId,
            "Đã nhận [" + stepInfo.fieldName + "] (" + savedDoc.name + ") cho hồ sơ [" + targetMaHS + "]." +
            (docStepRes.nextQuestionPrompt || "")
          );
        }
      } else if (atQrStep) {
        sendMessage(
          chatId,
          "Đã lưu tệp [" + savedDoc.name + "] vào hồ sơ [" + targetMaHS + "], nhưng mục [" + stepInfo.fieldName + "] yêu cầu ảnh chụp chứa Mã QR. Vui lòng gửi ảnh chụp mã QR hoặc nhắn 'bỏ qua':"
        );
      } else {
        sendMessage(chatId, "Đã nhận và lưu tệp [" + savedDoc.name + "] vào hồ sơ " + targetMaHS + ".");
      }
    }
    touchUserActivity(chatId, true);
    return ContentService.createTextOutput("OK");
  }

  // Trường hợp A: Chưa có hồ sơ đang mở -> quét QR trước để tránh tạo trùng hồ sơ nếu chỉ dùng để tra cứu
  if (!targetMaHS) {
    const preScan = decodeQrFromImageBlobDeep(dl.blob, "", {
      deepScan: qrCfg.qrDeepScan,
      customApiUrl: qrCfg.qrCustomApiUrl
    });

    if (preScan.ok && qrCfg.qrLookupRecord) {
      const hit = resolveSmartRecordSearch(preScan.text);
      if (hit) {
        const det = getRecordDetail(hit.maHoSo, hit.eventId);
        if (det) {
          const msgInfo = formatRecordForZalo({
            maHoSo: hit.maHoSo,
            sourceName: hit.eventName,
            trangThai: det.trangThai,
            extra: (det.extraFields || []).map(function(ef) { return ef.label + ": " + (ef.value || "(Chưa cung cấp)"); }),
            noiDung: det.noiDung,
            phanHoi: det.phanHoi
          });
          sendMessage(chatId, "KẾT QUẢ QUÉT MÃ QR:\n\n" + msgInfo);
          touchUserActivity(chatId, true);
          return ContentService.createTextOutput("OK");
        }
      }
    }

    if (botCfg.autoCreateOnMessage) {
      const senderTag1 = displayName ? ("[" + displayName + "] ") : "";
      const initSummary = preScan.ok
        ? (senderTag1 + "Gửi ảnh quét mã QR: " + preScan.text.substring(0, 120))
        : (senderTag1 + "Gửi ảnh đính kèm: " + media.name);
      targetMaHS = saveRecordToSheet(chatId, initSummary, activeEventId);
      mediaEventId = activeEventId;
      const savedNew = saveMediaBlobToRecord(targetMaHS, dl.blob, media.name, mediaEventId, chatId);

      if (preScan.ok) {
        const parsedQrNew = parseQrByIndexConfig(preScan.text, qrCfg);
        const logLabel = displayName ? (displayName + " (Zalo - Quét QR)") : "Hệ thống Quét QR";
        appendChatLog(targetMaHS, logLabel, "[Kết quả quét QR]\n" + _formatQrParsedSummary(parsedQrNew), mediaEventId);
        if (qrCfg.qrAutoFillRecord) {
          applyQrParsedToOpenRecord(targetMaHS, mediaEventId, parsedQrNew, displayName, savedNew ? savedNew.url : "", false);
        }
        if (qrCfg.qrReplyCitizen) {
          sendMessage(
            chatId,
            "Đã lưu ảnh vào hồ sơ [" + targetMaHS + "] và trích xuất thông tin từ mã QR:\n" +
            _formatQrParsedSummary(parsedQrNew)
          );
        } else if (savedNew) {
          sendMessage(chatId, "Đã nhận và lưu tệp [" + savedNew.name + "] vào hồ sơ " + targetMaHS + ".");
        }
      } else if (savedNew) {
        sendMessage(chatId, "Đã nhận và lưu tệp [" + savedNew.name + "] vào hồ sơ " + targetMaHS + ".");
      }
      touchUserActivity(chatId, true);
      return ContentService.createTextOutput("OK");
    }

    if (preScan.ok) {
      const parsedOnly = parseQrByIndexConfig(preScan.text, qrCfg);
      sendMessage(chatId, "NỘI DUNG ĐỌC ĐƯỢC TỪ MÃ QR:\n" + _formatQrParsedSummary(parsedOnly));
    } else {
      sendMessage(chatId, "Chưa đọc được mã QR từ ảnh và bạn chưa có hồ sơ mở. Vui lòng chụp sát, rõ nét mã QR hoặc gửi thông tin theo cú pháp: hoso: [Họ tên] - [SĐT] - [Nội dung].");
    }
    touchUserActivity(chatId, true);
    return ContentService.createTextOutput("OK");
  }

  // Trường hợp B: Đang có hồ sơ mở (hoặc đang điền form sự kiện) -> Lưu ảnh 1 lần trước, sau đó quét QR tối ưu theo ngữ cảnh bước
  const saved = saveMediaBlobToRecord(targetMaHS, dl.blob, media.name, mediaEventId, chatId);
  const isMediaOnlyStep = Boolean(atMediaStep && !atQrStep);
  const scanRes = decodeQrFromImageBlobDeep(dl.blob, saved ? saved.id : "", {
    deepScan: isMediaOnlyStep ? false : qrCfg.qrDeepScan,
    tryHarderFallback: !isMediaOnlyStep,
    customApiUrl: qrCfg.qrCustomApiUrl
  });

  if (scanRes.ok) {
    const effectiveQrCfg = _selectBestQrConfigForScannedText(
      scanRes.text,
      qrCfg,
      evObjForMedia,
      atQrStep ? stepInfo.fieldName : "",
      atQrStep
    );
    const parsedQr = parseQrByIndexConfig(scanRes.text, effectiveQrCfg);
    const qrLogSender = displayName ? (displayName + " (Zalo - Quét QR)") : "Hệ thống Quét QR";
    appendChatLog(targetMaHS, qrLogSender, "[Kết quả quét QR]\n" + _formatQrParsedSummary(parsedQr), mediaEventId);

    // Nếu QR chứa mã hồ sơ / đường link tra cứu của 1 hồ sơ KHÁC -> tra cứu nhanh, không nhầm thẻ CCCD/BHYT của hồ sơ hiện tại
    const looksLikeRecordLookupQr = /((?:HS|SK)[0-9A-Z\-_]{4,}|\/exec|drive\.google\.com|is\.gd)/i.test(String(scanRes.text || ""));
    if (!atQrStep && effectiveQrCfg.qrLookupRecord && looksLikeRecordLookupQr) {
      const hitOther = resolveSmartRecordSearch(scanRes.text);
      if (hitOther && (hitOther.maHoSo !== targetMaHS || hitOther.eventId !== mediaEventId)) {
        const detOther = getRecordDetail(hitOther.maHoSo, hitOther.eventId);
        if (detOther) {
          const msgOther = formatRecordForZalo({
            maHoSo: hitOther.maHoSo,
            sourceName: hitOther.eventName,
            trangThai: detOther.trangThai,
            extra: (detOther.extraFields || []).map(function(ef) { return ef.label + ": " + (ef.value || "(Chưa cung cấp)"); }),
            noiDung: detOther.noiDung,
            phanHoi: detOther.phanHoi
          });
          sendMessage(chatId, "Đã lưu ảnh vào hồ sơ [" + targetMaHS + "].\n\nTRA CỨU MÃ QR TRÊN ẢNH:\n" + msgOther);
          touchUserActivity(chatId, true);
          return ContentService.createTextOutput("OK");
        }
      }
    }

    let applyRes = { updatedList: [], matchedSameList: [], conflictsList: [], conflictPrompt: "", exactPrevMatch: false, hasDifferentPrevQr: false, autoSkippedQrFields: [], formCompletedNow: false, nextQuestionPrompt: "" };
    const shouldAdvanceOnStep = Boolean(atQrStep || atMediaStep);
    if (effectiveQrCfg.qrAutoFillRecord || shouldAdvanceOnStep || (evObjForMedia && evObjForMedia.fields && evObjForMedia.fields.length > 0)) {
      applyRes = applyQrParsedToOpenRecord(
        targetMaHS,
        mediaEventId,
        parsedQr,
        displayName,
        saved ? saved.url : "",
        shouldAdvanceOnStep
      );
    }

    if (applyRes.conflictPrompt) {
      let conflictMsg = "Đã lưu ảnh cho hồ sơ [" + targetMaHS + "]";
      if (applyRes.updatedList && applyRes.updatedList.length > 0) {
        conflictMsg += " và điền mới " + applyRes.updatedList.length + " mục:\n" +
          applyRes.updatedList.map(function(u) { return "- " + u.label + ": " + u.value; }).join("\n");
      }
      conflictMsg += ".\n\n" + applyRes.conflictPrompt;
      sendMessage(chatId, conflictMsg);
    } else if (applyRes.formCompletedNow) {
      completeFormAndTriggerReceiptOrSignature(
        chatId,
        targetMaHS,
        mediaEventId,
        displayName,
        "HOÀN TẤT ĐĂNG KÝ [" + targetMaHS + "]!\nĐã quét mã QR và tự động điền thông tin đầy đủ:\n" +
        _formatQrParsedSummary(parsedQr) + "\n(Nếu muốn sửa mục nào trước khi ký, bạn nhắn 'sửa')"
      );
    } else if (effectiveQrCfg.qrReplyCitizen || atQrStep || applyRes.exactPrevMatch || applyRes.hasDifferentPrevQr) {
      let msg = "";
      if (applyRes.updatedList && applyRes.updatedList.length > 0) {
        msg = "Đã nhận ảnh và tự động điền " + applyRes.updatedList.length + " mục cho hồ sơ [" + targetMaHS + "]:\n" +
          applyRes.updatedList.map(function(u) { return "- " + u.label + ": " + u.value; }).join("\n");
        if (applyRes.matchedSameList && applyRes.matchedSameList.length > 0) {
          msg += "\n(Đã đối chiếu trùng khớp & bỏ qua " + applyRes.matchedSameList.length + " mục đã có trước đó)";
        }
      } else if (applyRes.matchedSameList && applyRes.matchedSameList.length > 0) {
        msg = "Thông tin từ mã QR lần này TRÙNG KHỚP hoàn toàn với " + applyRes.matchedSameList.length + " mục đã lưu trong hồ sơ [" + targetMaHS + "] (giữ nguyên dữ liệu cũ).";
      } else if (applyRes.exactPrevMatch) {
        msg = "CẢNH BÁO TRÙNG MÃ QR: Mã QR trên ảnh này giống hệt mã bạn đã quét trước đó cho hồ sơ [" + targetMaHS + "]:\n" + _formatQrParsedSummary(parsedQr);
      } else if (applyRes.hasDifferentPrevQr) {
        msg = "LƯU Ý: Nội dung mã QR vừa quét KHÁC với mã QR đã quét trước đó trong hồ sơ [" + targetMaHS + "]:\n" + _formatQrParsedSummary(parsedQr);
      } else {
        msg = "Đã nhận ảnh và trích xuất mã QR cho hồ sơ [" + targetMaHS + "]:\n" + _formatQrParsedSummary(parsedQr);
      }
      if (applyRes.autoSkippedQrFields && applyRes.autoSkippedQrFields.length > 0) {
        msg += "\n(Tự động bỏ qua không hỏi lại: " + applyRes.autoSkippedQrFields.join(", ") + ")";
      }
      if (applyRes.nextQuestionPrompt) {
        msg += applyRes.nextQuestionPrompt;
      }
      sendMessage(chatId, msg);
    } else if (atMediaStep) {
      sendMessage(
        chatId,
        "Đã nhận [" + stepInfo.fieldName + "] cho hồ sơ [" + targetMaHS + "]." +
        (applyRes.nextQuestionPrompt || "")
      );
    } else if (saved) {
      sendMessage(chatId, "Đã nhận và lưu tệp [" + saved.name + "] vào hồ sơ " + targetMaHS + ".");
    }
  } else {
    // Ảnh không đọc được QR
    if (atQrStep) {
      sendMessage(
        chatId,
        "Đã lưu ảnh [" + (saved ? saved.name : media.name) + "] vào hồ sơ [" + targetMaHS + "], nhưng hệ thống chưa nhận diện rõ mã QR.\n" +
        "Bạn vui lòng đưa camera lại gần mã QR, giữ chắc tay cho rõ nét rồi chụp gửi lại nhé (hoặc nhắn 'bỏ qua')."
      );
    } else if (atMediaStep && saved) {
      const mRes2 = recordMediaStepSubmission(targetMaHS, mediaEventId, stepInfo, saved, displayName);
      if (mRes2.formCompletedNow) {
        completeFormAndTriggerReceiptOrSignature(
          chatId,
          targetMaHS,
          mediaEventId,
          displayName,
          "HOÀN TẤT ĐĂNG KÝ [" + targetMaHS + "]!\nĐã ghi nhận [" + stepInfo.fieldName + "] và lưu đầy đủ hồ sơ."
        );
      } else {
        sendMessage(
          chatId,
          "Đã nhận [" + stepInfo.fieldName + "] (" + saved.name + ") cho hồ sơ [" + targetMaHS + "]." +
          (mRes2.nextQuestionPrompt || "")
        );
      }
    } else if (saved) {
      sendMessage(chatId, "Đã nhận và lưu tệp [" + saved.name + "] vào hồ sơ " + targetMaHS + ".");
    }
  }

  touchUserActivity(chatId, true);
  return ContentService.createTextOutput("OK");
}

/**
 * Endpoint cho phép cán bộ test thử quét ảnh QR ngay trong từng Sự kiện trên Index.html.
 */
function testScanQrFromWeb(base64Data, mimeType, fileName, previewSettings) {
  const b64 = String(base64Data || "").replace(/^data:[^;]+;base64,/, "");
  if (!b64) throw new Error("Không có dữ liệu ảnh để kiểm tra.");
  const bytes = Utilities.base64Decode(b64);
  const blob = Utilities.newBlob(bytes, mimeType || "image/jpeg", fileName || "test_qr.jpg");

  const cfg = previewSettings ? sanitizeQrConfig(previewSettings) : defaultQrConfig();

  const scanRes = decodeQrFromImageBlobDeep(blob, "", {
    deepScan: cfg.qrDeepScan !== false,
    customApiUrl: cfg.qrCustomApiUrl || ""
  });

  if (!scanRes.ok) {
    return {
      ok: false,
      elapsedMs: scanRes.elapsedMs,
      error: "Không đọc được mã QR trong ảnh này. Hãy thử ảnh rõ nét hơn hoặc chụp gần vùng chứa mã QR."
    };
  }

  const parsed = parseQrByIndexConfig(scanRes.text, cfg);
  return {
    ok: true,
    raw: parsed.raw,
    parts: parsed.parts,
    indexedParts: parsed.indexedParts,
    mappedFields: parsed.mappedFields,
    engine: scanRes.engine,
    scaleLabel: scanRes.scaleLabel,
    elapsedMs: scanRes.elapsedMs
  };
}

function scanRecordDriveFileQr(fileId, maHoSo, eventId, preferredFieldName) {
  const fId = String(fileId || "").trim();
  if (!fId) return { ok: false, error: "Thiếu ID tệp ảnh trên Drive." };

  const evId = String(eventId || "DEFAULT").trim() || "DEFAULT";
  const ev = (evId !== "DEFAULT") ? findEventById(evId) : null;
  const fallbackCfg = (ev && ev.qrConfig) ? ev.qrConfig : getBotSettings();

  let blob = null;
  try {
    blob = DriveApp.getFileById(fId).getBlob();
  } catch (e) {
    return { ok: false, error: "Không đọc được tệp từ Google Drive: " + e.message };
  }

  const qrRes = decodeQrFromImageBlobDeep(blob, fId, {
    deepScan: fallbackCfg.qrDeepScan !== false,
    customApiUrl: fallbackCfg.qrCustomApiUrl || ""
  });
  if (!qrRes || !qrRes.ok || !qrRes.text) {
    return { ok: false, error: "Không tìm thấy mã QR rõ nét trong ảnh này." };
  }

  const bestCfg = _selectBestQrConfigForScannedText(qrRes.text, fallbackCfg, ev, preferredFieldName || "", false);
  const parsed = parseQrByIndexConfig(qrRes.text, bestCfg);
  const evFields = (ev && Array.isArray(ev.fields)) ? ev.fields : [];
  const evFieldTypes = (ev && ev.fieldTypes) ? ev.fieldTypes : {};

  const mapped = [];
  if (parsed && parsed.ok && Array.isArray(parsed.mappedFields)) {
    parsed.mappedFields.forEach(function(item) {
      if (!item || !item.label) return;
      const targetLabel = _resolveHeaderColumnSmart(evFields, item.label, evFields, evFieldTypes) || item.label;
      const normVal = _normalizeValueForTargetCol(targetLabel, item.value, evFieldTypes);
      if (normVal) {
        mapped.push({ label: targetLabel, value: normVal });
      }
    });
  }

  return {
    ok: true,
    qrText: qrRes.text,
    fields: mapped
  };
}
