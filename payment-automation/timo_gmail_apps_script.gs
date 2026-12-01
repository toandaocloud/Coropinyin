/**
 * CoroPinyin — Tự động duyệt thanh toán Timo Digital Bank qua Gmail (v3.1 Bulletproof)
 * ====================================================================================
 * Nâng cấp v3.1 Bulletproof:
 * - Tìm trực tiếp email từ Timo / BVBank trong 2 ngày gần nhất (`from:(timo.vn OR bvbank.net.vn) newer_than:2d`),
 *   KHÔNG dùng từ khóa `CORO` (Gmail không tìm tiền tố COROxxxxxx) và KHÔNG lọc `is:unread`
 *   (nên dù bạn đã mở đọc mail trên điện thoại hay Gmail thì đơn vẫn tự duyệt bình thường!).
 * - Chống gửi trùng bằng `CacheService` + `PropertiesService` (lưu 120 messageId gần nhất),
 *   kết hợp khóa chống trùng idempotent (`markOrderPaidIfPending`) trên Vercel/Supabase.
 * - Bọc `try/catch` toàn bộ `LockService`, `CacheService`, `PropertiesService`, `GmailApp`,
 *   `UrlFetchApp`, `checkTimoPaymentEmails()`, `doGet()`, `doPost()` + giới hạn chạy cứng `25s`
 *   để loại bỏ vĩnh viễn lỗi "We're sorry, a server error occurred" của Google Apps Script.
 */

const WEBHOOK_URL = 'https://coropinyin.vercel.app/api/payment-webhook';
const WEBHOOK_SECRET = 'THAY_BANG_WEBHOOK_SECRET_TREN_VERCEL_CUA_BAN';

// Truy vấn an toàn tuyệt đối: KHÔNG thêm `CORO` và KHÔNG lọc `is:unread`
const GMAIL_SEARCH_QUERY = 'from:(timo.vn OR bvbank.net.vn) newer_than:2d';
const MAX_THREADS_PER_RUN = 10;
const MAX_RUN_MS = 25000;
const PROPS_KEY = 'PROCESSED_MSG_IDS';
const MAX_STORED_IDS = 120;

function safeCacheGet_(cache, key) {
  if (!cache) return null;
  try {
    return cache.get(key);
  } catch (err) {
    Logger.log('CacheService.get warning: ' + err);
    return null;
  }
}

function safeCachePut_(cache, key, val, ttlSec) {
  if (!cache) return;
  try {
    cache.put(key, val, ttlSec);
  } catch (err) {
    Logger.log('CacheService.put warning: ' + err);
  }
}

function loadProcessedSet_() {
  const set = {};
  try {
    const raw = PropertiesService.getScriptProperties().getProperty(PROPS_KEY);
    if (raw) {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) {
        for (let i = 0; i < arr.length; i++) set[arr[i]] = true;
      }
    }
  } catch (err) {
    Logger.log('PropertiesService load warning: ' + err);
  }
  return set;
}

function saveProcessedSet_(setObj) {
  try {
    const keys = Object.keys(setObj);
    const trimmed = keys.length > MAX_STORED_IDS ? keys.slice(keys.length - MAX_STORED_IDS) : keys;
    PropertiesService.getScriptProperties().setProperty(PROPS_KEY, JSON.stringify(trimmed));
  } catch (err) {
    Logger.log('PropertiesService save warning: ' + err);
  }
}

function runTimoSync_(targetOrderCode) {
  if (!WEBHOOK_SECRET || WEBHOOK_SECRET === 'THAY_BANG_WEBHOOK_SECRET_TREN_VERCEL_CUA_BAN') {
    return { ok: false, error: 'WEBHOOK_SECRET not configured' };
  }

  const startedAt = Date.now();
  let lock = null;
  let hasLock = false;
  try {
    lock = LockService.getScriptLock();
    hasLock = lock.tryLock(1500);
    if (!hasLock) {
      return { ok: true, skipped: 'locked', processed: 0, matchedOrder: false };
    }
  } catch (lockErr) {
    Logger.log('LockService transient warning (continuing safely): ' + lockErr);
  }

  let cache = null;
  try {
    cache = CacheService.getScriptCache();
  } catch (cacheErr) {
    Logger.log('CacheService init warning: ' + cacheErr);
  }

  const processedSet = loadProcessedSet_();
  let setDirty = false;
  let processed = 0;
  let matchedOrder = false;
  let timedOutBudget = false;
  const cleanTarget = String(targetOrderCode || '').trim().toUpperCase();

  try {
    let threads = [];
    try {
      threads = GmailApp.search(GMAIL_SEARCH_QUERY, 0, MAX_THREADS_PER_RUN);
    } catch (searchErr) {
      Logger.log('Gmail search transient error (ignored): ' + searchErr);
      return { ok: false, transientError: String(searchErr), processed: 0, matchedOrder: false };
    }

    if (!threads || !threads.length) {
      return { ok: true, processed: 0, matchedOrder: false };
    }

    for (let t = 0; t < threads.length; t++) {
      if (Date.now() - startedAt > MAX_RUN_MS) {
        timedOutBudget = true;
        break;
      }

      let messages = [];
      try {
        messages = threads[t].getMessages();
      } catch (msgErr) {
        Logger.log('getMessages transient error: ' + msgErr);
        continue;
      }

      for (let m = 0; m < messages.length; m++) {
        if (Date.now() - startedAt > MAX_RUN_MS) {
          timedOutBudget = true;
          break;
        }

        const msg = messages[m];
        try {
          const msgId = msg.getId();
          const cacheKey = 'timo_msg_' + msgId;
          if (processedSet[msgId] || safeCacheGet_(cache, cacheKey)) continue;

          const subject = msg.getSubject() || '';
          const body = msg.getPlainBody() || '';
          const combined = subject + ' ' + body;

          const codeMatch = combined.match(/CORO[\s_-]*([A-Z0-9]{6})/i);
          if (!codeMatch) {
            // Đánh dấu bỏ qua các mail Timo không chứa mã đơn (VD: chi tiêu, quảng cáo...)
            processedSet[msgId] = true;
            setDirty = true;
            safeCachePut_(cache, cacheKey, '1', 21600);
            continue;
          }

          const normalizedCode = ('CORO' + codeMatch[1]).toUpperCase();
          if (cleanTarget && normalizedCode === cleanTarget) {
            matchedOrder = true;
          }

          const payload = {
            source: 'gmail-apps-script-v3',
            messageId: msgId,
            subject: subject,
            body: body,
          };

          const res = UrlFetchApp.fetch(WEBHOOK_URL, {
            method: 'post',
            contentType: 'application/json',
            headers: {
              Authorization: 'Apikey ' + WEBHOOK_SECRET,
            },
            payload: JSON.stringify(payload),
            muteHttpExceptions: true,
          });

          const status = res.getResponseCode();
          const respText = res.getContentText();
          Logger.log('Message ' + msgId + ' (' + normalizedCode + ') -> HTTP ' + status + ': ' + respText);

          if (status === 200) {
            processedSet[msgId] = true;
            setDirty = true;
            safeCachePut_(cache, cacheKey, '1', 21600);
            try {
              if (msg.isUnread()) msg.markRead();
            } catch (readErr) {
              Logger.log('markRead warning: ' + readErr);
            }
            processed++;
          }
        } catch (itemErr) {
          Logger.log('Message loop error (ignored): ' + itemErr);
        }
      }
    }

    if (setDirty) {
      saveProcessedSet_(processedSet);
    }

    return {
      ok: true,
      processed: processed,
      matchedOrder: matchedOrder,
      budgetStop: timedOutBudget,
      ms: Date.now() - startedAt,
    };
  } catch (outerErr) {
    Logger.log('runTimoSync_ unexpected error (handled): ' + outerErr);
    return { ok: false, error: String(outerErr), processed: processed, matchedOrder: matchedOrder };
  } finally {
    if (lock && hasLock) {
      try {
        lock.releaseLock();
      } catch (e) {}
    }
  }
}

function checkTimoPaymentEmails() {
  try {
    const result = runTimoSync_('');
    Logger.log('Trigger sync result: ' + JSON.stringify(result));
  } catch (err) {
    Logger.log('checkTimoPaymentEmails guarded error: ' + err);
  }
}

function setupStableTrigger() {
  const existing = ScriptApp.getProjectTriggers();
  let removed = 0;
  for (let i = 0; i < existing.length; i++) {
    if (existing[i].getHandlerFunction() === 'checkTimoPaymentEmails') {
      ScriptApp.deleteTrigger(existing[i]);
      removed++;
    }
  }
  ScriptApp.newTrigger('checkTimoPaymentEmails')
    .timeBased()
    .everyMinutes(5)
    .create();
  Logger.log('Đã dọn ' + removed + ' trigger cũ và cài trigger 5 phút ổn định cho checkTimoPaymentEmails.');
}

function jsonOut_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function doGet(e) {
  try {
    const params = (e && e.parameter) || {};
    if (!WEBHOOK_SECRET || params.secret !== WEBHOOK_SECRET) {
      return jsonOut_({ ok: false, error: 'unauthorized' });
    }
    const result = runTimoSync_(params.orderCode || '');
    return jsonOut_(result);
  } catch (err) {
    return jsonOut_({ ok: false, error: String(err) });
  }
}

function doPost(e) {
  try {
    let body = {};
    try {
      body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    } catch (err) {
      body = {};
    }
    const secret = body.secret || (e && e.parameter && e.parameter.secret) || '';
    if (!WEBHOOK_SECRET || secret !== WEBHOOK_SECRET) {
      return jsonOut_({ ok: false, error: 'unauthorized' });
    }
    const result = runTimoSync_(body.orderCode || '');
    return jsonOut_(result);
  } catch (err) {
    return jsonOut_({ ok: false, error: String(err) });
  }
}

function testWebhookConnection() {
  if (!WEBHOOK_SECRET || WEBHOOK_SECRET === 'THAY_BANG_WEBHOOK_SECRET_TREN_VERCEL_CUA_BAN') {
    throw new Error('Hay dan dung WEBHOOK_SECRET truoc khi test!');
  }
  const res = UrlFetchApp.fetch(WEBHOOK_URL, {
    method: 'post',
    contentType: 'application/json',
    headers: {
      Authorization: 'Apikey ' + WEBHOOK_SECRET,
    },
    payload: JSON.stringify({
      source: 'gmail-apps-script-test',
      text: 'Kiem tra ket noi Webhook CoroPinyin (khong co ma don)',
    }),
    muteHttpExceptions: true,
  });
  Logger.log('Test ket noi -> HTTP ' + res.getResponseCode() + ': ' + res.getContentText());
}
