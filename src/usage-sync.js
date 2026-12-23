// usage-sync.js — 把本服務的翻譯用量上傳到使用者自架的 Shinkansen Usage 伺服器,跟各裝置的
// Shinkansen 擴充功能合在一起看。協定 = 公開規格 github.com/jimmysu0309/Shinkansen-Usage docs/API.md。
//
// 對應上游 vendor lib/usage-sync.js(v2.8.3 起),但不 import:上游綁 IndexedDB / chrome.alarms / Firefox
// 傳輸同意,這裡的紀錄在 SQLite、排程在 server.js。兩邊唯一的約定是 API 規格;規格改版時要一起看。
//
// 原則(同上游):
//   - 沒連結就沒有任何連線(預設狀態)
//   - 本機 SQLite 永遠是準確來源;上傳失敗只是留著 synced=0,之後再送
//   - 預設只送網域;文章網址與標題要使用者勾選才送。API 金鑰、原文、譯文不送
//   - OpenCC 是本機字典轉換,沒有 token 也沒有費用,不上傳(見 db/index.js 的 synced 註解)
//
// 訊號層次:測試驗協定格式、重試、狀態機;不驗真正的 Cloudflare 部署。

import { randomUUID } from 'node:crypto';
import { FREE_USAGE_MODELS } from './db/index.js';
import { costForUsage, billedInputTokens } from './pricing.js';

// settings 表的鍵。含 token,不可從 /api/settings 或備份流出(web/server.js 的 SECRET_KEYS 引用這份)
const CONFIG_KEY = 'usageSyncConfig'; // { url, token, shareUrl };有值 = 已連結
const DEVICE_KEY = 'usageSyncDevice'; // { id, name };解除連結後保留,重新連結仍是同一台
const STATUS_KEY = 'usageSyncStatus'; // { lastSuccessAt, error, failures, nextAttemptAt }
export const USAGE_SYNC_KEYS = [CONFIG_KEY, DEVICE_KEY, STATUS_KEY];

const BATCH_SIZE = 200;
const TIMEOUT_MS = 20_000;

const ERROR_TEXT = {
  BAD_URL: '伺服器網址格式不正確',
  NEED_HTTPS: '請使用 https 網址；只有本機與區域網路可以用 http',
  NEED_TOKEN: '請輸入存取 token（不可有空格）',
  NEED_NAME: '請輸入裝置名稱',
  NETWORK: '連不上用量伺服器，請檢查網址與網路',
  AUTH: 'token 不正確',
  NOT_USAGE_SERVER: '這個網址不是相容的用量伺服器',
};

export class UsageSyncError extends Error {
  constructor(code, detail = '', status = 0) {
    super(ERROR_TEXT[code] || `用量伺服器回報錯誤：${detail || code}`);
    this.name = 'UsageSyncError';
    this.code = code;
    this.status = status;
  }
}

function isLocalHost(host) {
  if (host === 'localhost' || host === '[::1]' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  const m = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host);
  if (!m) return false;
  const a = Number(m[1]), b = Number(m[2]);
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127);
}

/** 使用者輸入的位址 → 不含結尾斜線的基底網址;不合格丟 BAD_URL / NEED_HTTPS */
export function normalizeServerUrl(input) {
  const raw = String(input ?? '').trim();
  let u;
  try { u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`); } catch { throw new UsageSyncError('BAD_URL'); }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password) throw new UsageSyncError('BAD_URL');
  // token 走 http 會明文傳送,只有本機與區域網路放行
  if (u.protocol === 'http:' && !isLocalHost(u.hostname)) throw new UsageSyncError('NEED_HTTPS');
  return u.origin + u.pathname.replace(/\/+$/, '');
}

function webUrl(value) {
  try {
    const u = new URL(value);
    return /^https?:$/.test(u.protocol) ? u : null;
  } catch { return null; }
}

/** usage 表的一列(getUnsynced 的形狀)→ API 規格的紀錄。紀錄寫入後不會再變,revision 固定 1 */
export function toWire(row, { shareUrl = false, pricingSettings = null } = {}) {
  const google = row.model === FREE_USAGE_MODELS.google;
  const out = {
    id: row.uid,
    revision: 1,
    timestamp: row.ts,
    engine: google ? 'google' : 'gemini',
    source: 'rss',
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cachedTokens: row.cached_tokens,
    billedInputTokens: billedInputTokens(row.model, row, pricingSettings),
    billedCostUSD: costForUsage(row.model, row, pricingSettings),
  };
  if (row.model) out.model = row.model;
  if (google) out.characters = row.chars;
  const article = webUrl(row.entry_url);
  // 文章可能已被清掉(每 feed 文章上限)→ 退用來源 feed 的網域
  const site = article || webUrl(row.source_url);
  if (site) out.domain = site.hostname;
  if (shareUrl) {
    if (article) {
      article.username = ''; article.password = ''; article.hash = '';
      if (article.href.length <= 2048) out.url = article.href;
    }
    if (row.entry_title) out.title = String(row.entry_title).slice(0, 1024);
  }
  return out;
}

async function request(fetchImpl, config, path, body) {
  let res, data;
  try {
    res = await fetchImpl(config.url + path, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${config.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error', // 不跟著轉址走,token 不會被帶到別的主機
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    data = await res.json().catch(() => null);
  } catch {
    throw new UsageSyncError('NETWORK');
  }
  if (res.status === 401 || res.status === 403) throw new UsageSyncError('AUTH');
  if (!res.ok) throw new UsageSyncError('SERVER', String(data?.message || `HTTP ${res.status}`).slice(0, 200), res.status);
  if (!data || typeof data !== 'object') throw new UsageSyncError('NOT_USAGE_SERVER');
  return data;
}

/**
 * @param {object} ctx createDb() 的回傳
 * @param {{fetchImpl?: Function, now?: () => number}} [deps] 測試注入
 */
export function createUsageSync(ctx, { fetchImpl = (...a) => fetch(...a), now = Date.now } = {}) {
  const { settings, usage } = ctx;
  const getConfig = () => settings.get(CONFIG_KEY, null);
  const getStatus = () => settings.get(STATUS_KEY, null) || {};
  const log = (level, message, detail = null) => ctx.logs.append({ level, category: 'system', message, detail });
  let running = null;

  async function upload() {
    try {
      for (;;) {
        const config = getConfig(); // 每批重讀:途中解除連結就停
        if (!config) return;
        const rows = usage.getUnsynced(BATCH_SIZE);
        if (!rows.length) return;
        const opts = {
          shareUrl: config.shareUrl,
          pricingSettings: { modelPricingOverrides: settings.get('modelPricingOverrides', {}) },
        };
        await request(fetchImpl, config, '/v1/usage', {
          device: settings.get(DEVICE_KEY),
          records: rows.map((r) => toWire(r, opts)),
        });
        usage.markSynced(rows.map((r) => r.id));
        if (!getConfig()) return; // 上傳途中解除連結:不要把狀態寫回來
        if (getStatus().failures) log('info', '用量上傳已恢復');
        settings.set(STATUS_KEY, { lastSuccessAt: now(), error: null, failures: 0, nextAttemptAt: 0 });
      }
    } catch (err) {
      if (getConfig()) {
        const prev = getStatus();
        const failures = (prev.failures || 0) + 1;
        const error = err instanceof UsageSyncError ? err.message : `用量上傳發生錯誤：${err?.message || err}`;
        settings.set(STATUS_KEY, {
          lastSuccessAt: prev.lastSuccessAt || null,
          error,
          failures,
          nextAttemptAt: now() + Math.min(5 * 2 ** (failures - 1), 360) * 60_000, // 5 分鐘起,最長 6 小時
        });
        if (failures === 1) log('warn', '用量上傳失敗,稍後自動重試', error); // 只記第一次,連續失敗不洗版
      }
      throw err;
    }
  }

  /** 立刻送完待上傳的紀錄;同時只跑一輪。失敗會記進狀態並丟出 */
  function syncNow() {
    running ??= upload().finally(() => { running = null; });
    return running;
  }

  return {
    syncNow,

    /** 每分鐘由 server.js 呼叫:沒連結 / 沒東西要送 / 還在退避時不做事。永不丟錯 */
    async tick() {
      if (!getConfig() || (getStatus().nextAttemptAt || 0) > now() || !usage.countUnsynced()) return;
      await syncNow().catch(() => {}); // 錯誤已記進狀態與紀錄
    },

    /** 測試伺服器、存設定,並把既有紀錄全部排入上傳(重送由 id 去重,不會重複計費)。token 留空 = 沿用 */
    async connect({ url, token, deviceName, shareUrl } = {}) {
      const prev = getConfig();
      const config = { url: normalizeServerUrl(url), token: String(token ?? '').trim(), shareUrl: shareUrl === true };
      // 沿用只限同一台伺服器:換網址時不能把舊 token 送給新的主機
      if (!config.token && prev?.url === config.url) config.token = prev.token;
      if (!/^[\x21-\x7e]+$/.test(config.token)) throw new UsageSyncError('NEED_TOKEN');
      const name = String(deviceName ?? '').trim().slice(0, 64);
      if (!name) throw new UsageSyncError('NEED_NAME');

      let info;
      try {
        info = await request(fetchImpl, config, '/v1/info');
      } catch (err) {
        throw err.status === 404 ? new UsageSyncError('NOT_USAGE_SERVER') : err;
      }
      if (info.protocol !== 'shinkansen-usage' || info.version !== 1) throw new UsageSyncError('NOT_USAGE_SERVER');

      // 等進行中的上傳結束再換設定,否則它完成時會把剛排入的紀錄標成已上傳
      while (running) await running.catch(() => {});
      settings.set(DEVICE_KEY, { id: settings.get(DEVICE_KEY, null)?.id || randomUUID(), name });
      settings.set(CONFIG_KEY, config);
      settings.remove(STATUS_KEY);
      usage.markAllUnsynced();
      log('info', `用量上傳:已連結 ${config.url}`);
    },

    disconnect() {
      settings.remove(CONFIG_KEY);
      settings.remove(STATUS_KEY);
      log('info', '用量上傳:已解除連結');
    },

    /** 給前端顯示;不含 token */
    status() {
      const config = getConfig();
      const st = getStatus();
      return {
        connected: !!config,
        url: config?.url || '',
        shareUrl: config?.shareUrl === true,
        deviceName: settings.get(DEVICE_KEY, null)?.name || '',
        pending: config ? usage.countUnsynced() : 0,
        lastSuccessAt: st.lastSuccessAt || null,
        error: st.error || null,
      };
    },
  };
}
