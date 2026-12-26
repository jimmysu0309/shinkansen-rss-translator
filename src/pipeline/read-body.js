// read-body.js — 讀 HTTP 回應本文:邊讀邊算大小(超過上限立刻中止)+ 非 UTF-8 編碼的保底解碼。
// feed 抓取(fetch-feed.js)與全文抓取(full-text.js)共用。
//
// 為什麼不直接 resp.text():
//   1. 大小護欄:text() 會先把整份本文讀進記憶體才回來,事後再比長度已經來不及 ——
//      沒宣告 content-length 的超大回應(影音檔、無限串流)照樣吃爆記憶體。這裡逐塊累計,超過就 cancel。
//   2. 編碼:text() 一律當 UTF-8 解。Big5 / GBK / Shift_JIS 的舊站會整篇變亂碼,而且亂碼照樣送翻、照樣扣 token。
//
// 解碼規則(刻意保守,既有來源零行為變化):
//   - 位元組本身是合法 UTF-8 → 一律照 UTF-8 解,不管標頭宣告什麼(很多伺服器標頭寫 ISO-8859-1 但內容其實是 UTF-8)
//   - 不是合法 UTF-8 → 才採信宣告的編碼:Content-Type 標頭 → XML 宣告 encoding= → <meta charset>
//   - 宣告的編碼認不得或沒宣告 → 退回寬鬆 UTF-8(同 resp.text() 的行為)
//
// 訊號層次:
//   ✓ 超過上限回 null、合法 UTF-8 不受錯誤標頭影響、Big5 / GBK 依宣告解碼
//   ✗ 不驗:沒宣告編碼的舊站(不猜編碼,維持原行為)

const SNIFF_BYTES = 2048;

function declaredCharset(resp, bytes) {
  const header = resp.headers?.get?.('content-type') || '';
  const fromHeader = /charset\s*=\s*["']?([\w.:-]+)/i.exec(header);
  if (fromHeader) return fromHeader[1];
  // 宣告本身都是 ASCII,用 latin1 看前段即可(不會因為多位元組編碼而誤判)
  const head = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, SNIFF_BYTES)).toString('latin1');
  const m = /<\?xml[^>]*\bencoding\s*=\s*["']([\w.:-]+)["']/i.exec(head)
    || /<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/i.exec(head);
  return m ? m[1] : null;
}

/** 位元組 → 字串(規則見檔頭) */
export function decodeBody(bytes, resp = {}) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch { /* 不是合法 UTF-8,往下看宣告 */ }
  const charset = declaredCharset(resp, bytes);
  if (charset) {
    try { return new TextDecoder(charset).decode(bytes); } catch { /* 認不得的編碼名 */ }
  }
  return new TextDecoder('utf-8').decode(bytes);
}

/**
 * 讀回應本文成字串。
 * @param {Response} resp
 * @param {number} maxBytes 上限;超過回 null(並中止下載)
 * @returns {Promise<string|null>}
 */
export async function readBodyText(resp, maxBytes) {
  const reader = resp.body?.getReader?.();
  if (!reader) {
    // 沒有串流本文(測試注入的假回應)→ 退回 text(),以實際長度擋
    const t = await resp.text();
    return t.length > maxBytes ? null : t;
  }
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return decodeBody(Buffer.concat(chunks), resp);
}
