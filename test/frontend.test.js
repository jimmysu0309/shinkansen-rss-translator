// @vitest-environment jsdom
//
// 前端(app.js)行為測試 —— 用 jsdom 載入真實 index.html + app.js。
// 目的:補上「純 Node 測試涵蓋不到前端 DOM 行為」的漏洞
//   (例:先前「複製」按鈕因加了編輯表單 input 而抓錯目標的 bug,就是這類測試能擋下的)。
//
// 訊號層次:
//   ✓ feed 卡片「複製」抓的是 .rss-row input(RSS 網址),不是編輯表單的 input
//   ✓ 純工具函式(禁用詞 round-trip)
//   ✗ 不驗:真實剪貼簿寫入(jsdom 無)、視覺樣式
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const read = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8');
const bodyHtml = read('../src/web/public/index.html').match(/<body>([\s\S]*)<\/body>/)[1];
const appSrc = read('../src/web/public/app.js');

const DEFAULTS = {
  version: '9.9.9',
  model: 'gemini-3.1-flash-lite', models: [{ id: 'gemini-3.1-flash-lite', label: 'Lite' }],
  engines: [{ id: 'gemini', label: 'Gemini' }, { id: 'google', label: 'Google' }],
  systemPrompt: 'sp', forbiddenTerms: [{ forbidden: '視頻', replacement: '影片' }], targetLanguage: 'zh-TW',
  maxUnitsPerBatch: 50, maxCharsPerBatch: 3500, temperature: 1, logRetentionDays: 7, maxEntriesPerFeed: 300, maxTranslateAttempts: 5, dailyTokenBudget: 0,
  logLevels: ['info', 'warn', 'error'], logCategories: ['fetch', 'translate'],
  pollCron: '*/15 * * * *', pollCronOptions: [{ value: '*/15 * * * *', label: '每 15 分鐘' }, { value: '', label: '關閉' }],
  modelPricing: { 'gemini-3.1-flash-lite': { inputPerMTok: 0.25, outputPerMTok: 1.5 } }, hasApiKey: true,
};
// counts 由伺服器列表附上(前端不再逐 feed 撈詳情)
const FEEDS = [
  { id: 1, title: 'take.surf', source_url: 'https://take.surf/feed.atom', engine: 'gemini', model: 'gemini-3.1-flash-lite', enabled: 1, fetch_article: 0, counts: { done: 1, pending: 0, error: 0 } },
  { id: 2, title: 'err.feed', source_url: 'https://err.example/feed', engine: 'gemini', model: null, enabled: 1, fetch_article: 0, max_entries: 1000, counts: { done: 3, pending: 0, error: 2 } },
];
const FEED2_ERRORS = [
  { id: 9, title: '壞文章', url: 'https://err.example/a1', translation_error: 'Gemini API 500: internal error', translation_retries: 2, published_at: Date.UTC(2026, 6, 28) },
  { id: 10, title: null, url: null, translation_error: '譯文段數不符', translation_retries: 5, published_at: null, created_at: Date.UTC(2026, 7, 1) },
];

const USAGE = {
  total: { cost: 0.07, calls: 25, input_tokens: 400, output_tokens: 130, cached_tokens: 0, cacheHitRate: 0 },
  daily: [],
  byFeed: [
    { feed_id: 1, feed_title: 'Bravo', calls: 5, input_tokens: 100, output_tokens: 50, cached_tokens: 0, cost: 0.02 },
    { feed_id: 2, feed_title: 'Alpha', calls: 20, input_tokens: 300, output_tokens: 80, cached_tokens: 0, cost: 0.05 },
  ],
  pending: 0,
};

let BUDGET = { budget: 0, used: 561304, exceeded: false };
function mockFetch(url) {
  const u = String(url);
  const json = (d) => Promise.resolve({ ok: true, headers: { get: () => 'application/json' }, json: () => Promise.resolve(d), text: () => Promise.resolve('') });
  if (u.endsWith('/api/defaults')) return json(DEFAULTS);
  if (u.endsWith('/api/backup/import')) return json({ settings: 1, feedsAdded: 2, feedsUpdated: 0, feedsSkipped: 0 });
  if (u.endsWith('/api/budget')) return json(BUDGET);
  if (u.endsWith('/api/settings')) return json({});
  if (u.includes('/api/logs')) return json({ logs: [], total: 0 });
  if (u.endsWith('/api/feeds/2/errors')) return json(FEED2_ERRORS);
  if (u.includes('/api/entries/') && u.endsWith('/dismiss-error')) return json({ ok: true });
  if (u.endsWith('/api/feeds')) return json(FEEDS);
  if (u.includes('/api/usage/records')) return json({ records: [], total: 0 });
  if (u.includes('/api/usage')) return json(USAGE);
  return json({});
}

async function boot() {
  document.body.innerHTML = bodyHtml;
  global.fetch = vi.fn(mockFetch);
  Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
  // app.js 是 classic script;用 new Function 包在函式作用域執行(可重複跑,不污染全域 const)
  new Function(appSrc)();
  await new Promise((r) => setTimeout(r, 60)); // 等初始 loadSettings + loadFeeds
}

describe('前端:feed 複製按鈕', () => {
  beforeEach(boot);

  it('複製抓 .rss-row input(RSS 網址),不是編輯表單的第一個 input', async () => {
    const card = document.querySelector('#feed-list .feed-item');
    expect(card).toBeTruthy();
    const firstInput = card.querySelector('input');        // 編輯表單的 input 排在前面
    const rssInput = card.querySelector('.rss-row input');
    expect(rssInput.value).toContain('/rss/1');
    expect(firstInput).not.toBe(rssInput);                 // 記錄 bug 類:別抓第一個

    const writeText = vi.fn().mockResolvedValue();
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    card.querySelector('[data-act="copy"]').click();
    await new Promise((r) => setTimeout(r, 10));
    expect(writeText).toHaveBeenCalledWith(rssInput.value); // 複製到的是 RSS 網址,不是標題
  });
});

describe('前端:訂閱網址用 FEED_URL_BASE', () => {
  it('DEFAULTS.feedUrlBase 有值時,RSS 欄位顯示該前綴而非 location.origin', async () => {
    DEFAULTS.feedUrlBase = 'http://shinkansen-rss:8088';
    try {
      await boot();
      const rssInput = document.querySelector('#feed-list .feed-item .rss-row input');
      expect(rssInput.value).toBe('http://shinkansen-rss:8088/rss/1');
    } finally { delete DEFAULTS.feedUrlBase; }
  });
});

describe('前端:feed 卡片狀態徽章', () => {
  beforeEach(boot);

  it('徽章用列表附的 counts 渲染(不再逐 feed 撈詳情)', () => {
    const card = document.querySelector('#feed-list .feed-item');
    expect(card.textContent).toContain('1 已翻');
    // 只打了一次 /api/feeds,沒有 /api/feeds/1 詳情請求
    const calls = global.fetch.mock.calls.map(c => String(c[0]));
    expect(calls.some(u => /\/api\/feeds\/1$/.test(u))).toBe(false);
  });
});

describe('前端:失敗 badge 展開失敗原因', () => {
  beforeEach(boot);

  it('點「N 失敗」→ 撈 /errors 顯示標題與錯誤;再點一次收合', async () => {
    const card = document.querySelector('#feed-list .feed-item[data-id="2"]');
    const badge = card.querySelector('button.badge.error[data-act="errors"]');
    expect(badge.textContent).toContain('2 失敗');
    const panel = card.querySelector('.feed-errors');
    expect(panel.hidden).toBe(true);

    badge.click();
    await new Promise((r) => setTimeout(r, 10));
    expect(panel.hidden).toBe(false);
    expect(panel.textContent).toContain('壞文章');
    expect(panel.textContent).toContain('Gemini API 500: internal error');
    expect(panel.textContent).toContain('(無標題)');
    expect(panel.textContent).toContain('譯文段數不符');
    expect(panel.querySelector('a').href).toBe('https://err.example/a1');

    badge.click();
    await new Promise((r) => setTimeout(r, 10));
    expect(panel.hidden).toBe(true);
  });

  it('文章網址不是 http(s)(來源 feed 塞 javascript:)→ 只顯示標題,不做成連結', async () => {
    FEED2_ERRORS.push({ id: 11, title: '惡意連結', url: 'javascript:alert(1)', translation_error: 'x', translation_retries: 1, published_at: 1 });
    try {
      const card = document.querySelector('#feed-list .feed-item[data-id="2"]');
      card.querySelector('[data-act="errors"]').click();
      await new Promise((r) => setTimeout(r, 10));
      const panel = card.querySelector('.feed-errors');
      expect(panel.textContent).toContain('惡意連結');
      expect([...panel.querySelectorAll('a')].map((el) => el.getAttribute('href'))).toEqual(['https://err.example/a1']);
    } finally { FEED2_ERRORS.pop(); }
  });

  it('每條顯示日期;「清除」放棄翻譯:移除該條、更新 badge 數字,歸零重載列表', async () => {
    const card = document.querySelector('#feed-list .feed-item[data-id="2"]');
    const badge = card.querySelector('[data-act="errors"]');
    badge.click();
    await new Promise((r) => setTimeout(r, 10));
    const panel = card.querySelector('.feed-errors');
    // 日期:published_at 有值用它;沒有退 created_at
    expect(panel.textContent).toContain('2026-07-28');
    expect(panel.textContent).toContain('2026-08-01');

    // 清第一條 → POST dismiss、該條消失、badge 變 1 失敗
    panel.querySelector('[data-act="dismiss"][data-eid="9"]').click();
    await new Promise((r) => setTimeout(r, 10));
    expect(global.fetch.mock.calls.some(c => String(c[0]).endsWith('/api/entries/9/dismiss-error'))).toBe(true);
    expect(panel.textContent).not.toContain('壞文章');
    expect(badge.textContent).toContain('1 失敗');

    // 清最後一條 → 重載 feeds 列表
    const feedsCallsBefore = global.fetch.mock.calls.filter(c => String(c[0]).endsWith('/api/feeds')).length;
    panel.querySelector('[data-act="dismiss"][data-eid="10"]').click();
    await new Promise((r) => setTimeout(r, 30));
    const feedsCallsAfter = global.fetch.mock.calls.filter(c => String(c[0]).endsWith('/api/feeds')).length;
    expect(feedsCallsAfter).toBe(feedsCallsBefore + 1);
  });

  it('每條顯示自動重試狀態:未達上限 → 稍後自動重試;達上限 → 不再自動重試', async () => {
    const card = document.querySelector('#feed-list .feed-item[data-id="2"]');
    card.querySelector('[data-act="errors"]').click();
    await new Promise((r) => setTimeout(r, 10));
    const lines = [...card.querySelectorAll('.feed-errors .err-retry')].map((el) => el.textContent);
    expect(lines[0]).toBe('已失敗 2/5 次,稍後自動重試');
    expect(lines[1]).toContain('已失敗 5/5 次,不再自動重試');
  });

  it('沒失敗的 feed 不渲染失敗 badge', () => {
    const card1 = document.querySelector('#feed-list .feed-item[data-id="1"]');
    expect(card1.querySelector('[data-act="errors"]')).toBeNull();
  });
});

describe('前端:Log 頁時間範圍與搜尋', () => {
  beforeEach(boot);

  const logCalls = () => global.fetch.mock.calls.map(c => String(c[0])).filter(u => u.includes('/api/logs?'));

  it('點「週」快捷 → 帶 from/to(約 7 天範圍);「全部」→ 不帶 from/to', async () => {
    document.querySelector('.tab[data-tab="logs"]').click();
    await new Promise(r => setTimeout(r, 30));

    document.querySelector('#log-quick [data-days="7"]').click();
    await new Promise(r => setTimeout(r, 30));
    const u = new URL('http://x' + logCalls().at(-1));
    const from = Number(u.searchParams.get('from')), to = Number(u.searchParams.get('to'));
    expect(from).toBeGreaterThan(0);
    const span = to - from;
    expect(span).toBeGreaterThan(6.9 * 86400_000);
    expect(span).toBeLessThan(7.1 * 86400_000);
    expect(document.querySelector('#log-quick [data-days="7"]').classList.contains('active')).toBe(true);

    document.querySelector('#log-quick [data-days="0"]').click();
    await new Promise(r => setTimeout(r, 30));
    const u2 = new URL('http://x' + logCalls().at(-1));
    expect(u2.searchParams.get('from')).toBeNull();
    expect(u2.searchParams.get('to')).toBeNull();
  });

  it('搜尋框輸入(防抖後)→ 帶 q 參數;手動改時間欄取消快捷高亮', async () => {
    document.querySelector('.tab[data-tab="logs"]').click();
    await new Promise(r => setTimeout(r, 30));

    const q = document.querySelector('#log-q');
    q.value = 'Fireball';
    q.dispatchEvent(new window.Event('input', { bubbles: true }));
    await new Promise(r => setTimeout(r, 380)); // 防抖 300ms
    expect(new URL('http://x' + logCalls().at(-1)).searchParams.get('q')).toBe('Fireball');

    document.querySelector('#log-quick [data-days="1"]').click();
    await new Promise(r => setTimeout(r, 20));
    const fromD = document.querySelector('#lr-from-d');
    expect(fromD.value).not.toBe('');
    fromD.dispatchEvent(new window.Event('change', { bubbles: true }));
    await new Promise(r => setTimeout(r, 20));
    expect(document.querySelector('#log-quick .range.active')).toBeNull();
  });
});

describe('前端:各 feed 用量排序', () => {
  beforeEach(boot);

  const feedCol = () => [...document.querySelectorAll('#u-byfeed tbody tr td:first-child')].map(td => td.textContent);
  const callsCol = () => [...document.querySelectorAll('#u-byfeed tbody tr td:nth-child(2)')].map(td => td.textContent);

  it('預設依費用降冪;點欄位標頭可改排序 + 切升降', async () => {
    document.querySelector('.tab[data-tab="usage"]').click();
    await new Promise(r => setTimeout(r, 30));
    // 預設 cost desc → Alpha(0.05) 在 Bravo(0.02) 前
    expect(feedCol()).toEqual(['Alpha', 'Bravo']);

    // 點「Feed」欄 → 文字升冪 A→B
    document.querySelector('#u-byfeed th[data-key="feed_title"]').click();
    expect(feedCol()).toEqual(['Alpha', 'Bravo']);
    // 再點一次 → 降冪 B→A
    document.querySelector('#u-byfeed th[data-key="feed_title"]').click();
    expect(feedCol()).toEqual(['Bravo', 'Alpha']);

    // 點「翻譯篇數」→ 數字降冪(20 在 5 前 → Alpha 先)
    document.querySelector('#u-byfeed th[data-key="calls"]').click();
    expect(callsCol()).toEqual(['20', '5']);
    // 表頭有排序箭頭
    expect(document.querySelector('#u-byfeed th[data-key="calls"]').textContent).toMatch(/▼/);
  });
});

describe('前端:匯入備份', () => {
  beforeEach(boot);

  it('選檔後 POST 整份備份到 /api/backup/import(形狀判讀交給伺服器)', async () => {
    const input = document.querySelector('#backup-file');
    const payload = { exportedAt: '2026-08-03', settings: { model: 'imported-model' }, feeds: [{ source_url: 'https://x.com/f' }] };
    const file = new File([JSON.stringify(payload)], 'backup.json', { type: 'application/json' });
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    input.dispatchEvent(new Event('change'));
    await new Promise((r) => setTimeout(r, 30));

    const postCall = global.fetch.mock.calls.find(
      (c) => c[1]?.method === 'POST' && String(c[0]).endsWith('/api/backup/import'),
    );
    expect(postCall).toBeTruthy();
    expect(JSON.parse(postCall[1].body)).toEqual(payload); // 整份原樣上送
  });
});

describe('前端:feed 啟用/停用 toggle', () => {
  beforeEach(boot);

  it('卡片有 toggle,切換後 PATCH enabled', async () => {
    const card = document.querySelector('#feed-list .feed-item');
    const t = card.querySelector('.feed-toggle');
    expect(t).toBeTruthy();
    expect(t.checked).toBe(true); // FEEDS fixture enabled:1

    t.checked = false;
    t.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 30));

    const patchCall = global.fetch.mock.calls.find(
      (c) => c[1]?.method === 'PATCH' && String(c[0]).endsWith('/api/feeds/1'),
    );
    expect(patchCall).toBeTruthy();
    expect(JSON.parse(patchCall[1].body)).toEqual({ enabled: false });
  });

  it('編輯面板不再有 enabled 欄位(toggle 是唯一入口,防雙路徑 drift)', () => {
    expect(document.querySelector('#feed-list [data-f="enabled"]')).toBeNull();
  });
});

describe('前端:逐 feed 預覽翻譯字元數', () => {
  beforeEach(boot);
  // 驗欄位渲染與送出的 patch 形狀。不驗伺服器範圍檢查(preview.test.js)。

  it('沒設定 → 欄位空白、不出徽章;儲存時空白送 null、填數字送數字', async () => {
    const card = document.querySelector('#feed-list .feed-item[data-id="1"]');
    const input = card.querySelector('[data-f="preview_chars"]');
    expect(input.value).toBe('');
    expect(card.querySelector('.feed-meta').textContent).not.toContain('預覽翻譯');
    const save = async (raw) => {
      global.fetch.mockClear();
      // 存檔後列表會重繪,每次都要重新抓卡片
      const c = document.querySelector('#feed-list .feed-item[data-id="1"]');
      c.querySelector('[data-f="preview_chars"]').value = raw;
      c.querySelector('[data-act="save"]').click();
      await new Promise((r) => setTimeout(r, 30));
      const call = global.fetch.mock.calls.find((c) => c[1]?.method === 'PATCH');
      return JSON.parse(call[1].body).preview_chars;
    };
    expect(await save('')).toBeNull();
    expect(await save('1200')).toBe(1200);
  });
});

describe('前端:逐 feed 文章上限', () => {
  beforeEach(boot);
  // 驗表單渲染與送出的 patch 形狀。不驗伺服器範圍檢查(web.test.js)與視覺對齊(jsdom 不排版)。

  it('沒自訂 → 欄位空白 + placeholder 顯示全域值、不出徽章;有自訂 → 帶值 + 徽章', () => {
    const [c1, c2] = document.querySelectorAll('#feed-list .feed-item');
    const i1 = c1.querySelector('[data-f="max_entries"]');
    expect(i1.value).toBe('');
    expect(i1.placeholder).toContain('300');
    expect(c1.querySelector('.feed-meta').textContent).not.toContain('上限');
    expect(c2.querySelector('[data-f="max_entries"]').value).toBe('1000');
    expect(c2.querySelector('.feed-meta').textContent).toContain('上限:1000 篇');
  });

  it('儲存:空白送 null(繼承全域),填 0 送數字 0(不限制)—— 兩個 sentinel 不能混', async () => {
    const save = async (card, raw) => {
      global.fetch.mockClear();
      card.querySelector('[data-f="max_entries"]').value = raw;
      card.querySelector('[data-act="save"]').click();
      await new Promise((r) => setTimeout(r, 30));
      const call = global.fetch.mock.calls.find((c) => c[1]?.method === 'PATCH');
      return JSON.parse(call[1].body).max_entries;
    };
    expect(await save(document.querySelector('#feed-list .feed-item[data-id="2"]'), '')).toBeNull();
    expect(await save(document.querySelector('#feed-list .feed-item[data-id="1"]'), '0')).toBe(0);
    expect(await save(document.querySelector('#feed-list .feed-item[data-id="1"]'), '1000')).toBe(1000);
  });
});

describe('前端:每日 token 預算', () => {
  // 驗:保險絲跳了使用者看得見(橫幅)、設定頁顯示已用量、儲存送數字。不驗橫幅的視覺樣式(jsdom 不排版)。
  it('沒超過 → 橫幅隱藏,設定頁顯示已用量(K/M 縮寫)', async () => {
    BUDGET = { budget: 3000000, used: 561304, exceeded: false };
    await boot();
    expect(document.querySelector('#budget-banner').hidden).toBe(true);
    expect(document.querySelector('#s-budget-used').textContent).toBe('561.3K');
  });

  it('超過 → Feeds 頁頂端出橫幅,寫明已用 / 預算與怎麼恢復', async () => {
    BUDGET = { budget: 3000000, used: 3200000, exceeded: true };
    await boot();
    const b = document.querySelector('#budget-banner');
    expect(b.hidden).toBe(false);
    expect(b.textContent).toContain('3.2M');
    expect(b.textContent).toContain('3.0M');
    expect(b.textContent).toContain('自動續翻');
    BUDGET = { budget: 0, used: 0, exceeded: false };
  });

  it('儲存設定帶 dailyTokenBudget(數字)', async () => {
    await boot();
    document.querySelector('#s-tokenbudget').value = '3000000';
    document.querySelector('#save-settings').click();
    await new Promise((r) => setTimeout(r, 30));
    const put = global.fetch.mock.calls.find((c) => c[1]?.method === 'PUT' && String(c[0]).endsWith('/api/settings'));
    expect(JSON.parse(put[1].body).dailyTokenBudget).toBe(3000000);
  });
});

describe('前端:設定頁載入', () => {
  beforeEach(boot);

  it('更新頻率下拉有選項、金鑰狀態顯示已設定', () => {
    expect(document.querySelector('#s-pollcron').options.length).toBeGreaterThan(0);
    expect(document.querySelector('#apikey-status').textContent).toContain('已設定');
    // 禁用詞從 DEFAULTS 預填
    expect(document.querySelector('#s-forbidden').value).toContain('視頻=影片');
    // 每 feed 文章上限從 DEFAULTS 預填
    expect(document.querySelector('#s-maxentries').value).toBe('300');
  });

  it('標題下方顯示版本與 GitHub 連結;head 有 favicon', () => {
    expect(document.querySelector('#app-version').textContent).toBe('v9.9.9');
    const gh = document.querySelector('.app-meta a');
    expect(gh.href).toContain('github.com/jimmysu0309/shinkansen-rss-translator');
    expect(gh.rel).toContain('noopener');
    // favicon 在 index.html 的 <head>(jsdom 只掛 body,直接驗原始 HTML)
    expect(read('../src/web/public/index.html')).toContain('rel="icon"');
  });
});

describe('前端:計價覆蓋值跳脫(存量 XSS 防護)', () => {
  it('override 值帶 HTML 也只會變成 input 的字面值,不產生元素', async () => {
    const evil = '"><img src=x onerror=window.__pwned=1>';
    document.body.innerHTML = bodyHtml;
    global.fetch = vi.fn((url) => {
      const u = String(url);
      if (u.endsWith('/api/settings')) {
        return Promise.resolve({
          ok: true, headers: { get: () => 'application/json' },
          json: () => Promise.resolve({ modelPricingOverrides: { 'gemini-3.1-flash-lite': { inputPerMTok: evil, outputPerMTok: 1 } } }),
        });
      }
      return mockFetch(url);
    });
    Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
    new Function(appSrc)();
    await new Promise((r) => setTimeout(r, 60));

    expect(document.querySelector('#pricing-rows img')).toBeNull(); // 沒被當 HTML 執行
    expect(window.__pwned).toBeUndefined();
    // type=number 會把非數字的 .value 正規化成空字串;驗屬性本身仍是跳脫後的字面值
    expect(document.querySelector('#pricing-rows .price-in').getAttribute('value')).toBe(evil);
  });
});

describe('前端:已下架模型不默默改值', () => {
  it('feed 的 model 不在清單 → 編輯下拉補「(已下架)」選項並選中', async () => {
    const stale = { ...FEEDS[0], model: 'gemini-old-gone' };
    document.body.innerHTML = bodyHtml;
    global.fetch = vi.fn((url) => {
      if (String(url).endsWith('/api/feeds')) {
        return Promise.resolve({ ok: true, headers: { get: () => 'application/json' }, json: () => Promise.resolve([stale]) });
      }
      return mockFetch(url);
    });
    Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
    new Function(appSrc)();
    await new Promise((r) => setTimeout(r, 60));

    const sel = document.querySelector('.feed-item [data-f="model"]');
    expect(sel.value).toBe('gemini-old-gone'); // 不落回「繼承全域」
    expect([...sel.options].find((o) => o.value === 'gemini-old-gone').textContent).toContain('已下架');
  });
});

describe('前端:背景刷新輪詢', () => {
  it('刷新回 202 → 輪詢 /api/feeds 至 in_flight false → 以 last_run 顯示結果', async () => {
    await boot();
    // 刷新後的列表:feed 1 已完成,帶 last_run
    const doneRow = { ...FEEDS[0], in_flight: false, last_run: { finishedAt: 1, added: 2, translated: 2, failed: 0 } };
    let refreshed = false;
    const base = global.fetch.getMockImplementation();
    global.fetch = vi.fn((url, init) => {
      const u = String(url);
      if (u.endsWith('/api/feeds/1/refresh') && init?.method === 'POST') {
        refreshed = true;
        return Promise.resolve({ ok: true, status: 202, headers: { get: () => 'application/json' }, json: () => Promise.resolve({ started: true }) });
      }
      if (refreshed && u.endsWith('/api/feeds')) {
        return Promise.resolve({ ok: true, headers: { get: () => 'application/json' }, json: () => Promise.resolve([doneRow, FEEDS[1]]) });
      }
      return base(url, init);
    });

    const card = document.querySelector('#feed-list .feed-item[data-id="1"]');
    card.querySelector('[data-act="refresh"]').click();
    await new Promise((r) => setTimeout(r, 30));
    expect(refreshed).toBe(true); // POST 已發
    // 輪詢間隔 2s → 等第一輪 poll 完成
    await new Promise((r) => setTimeout(r, 2300));
    expect(document.querySelector('#toast').textContent).toContain('新增 2 篇');
    expect(document.querySelector('#toast').textContent).toContain('翻譯 2 篇');
  }, 8000);
});

describe('前端:排除分類', () => {
  beforeEach(boot);
  // 驗表單渲染與送出的 patch 形狀。不驗後端正規化(web.test.js)

  it('沒設定 → 欄位空白、不出徽章;儲存送 null;填值 → 原樣送出(正規化在後端)', async () => {
    const card = document.querySelector('#feed-list .feed-item[data-id="1"]');
    const input = card.querySelector('[data-f="exclude_categories"]');
    expect(input.value).toBe('');
    expect(card.querySelector('.feed-meta').textContent).not.toContain('排除分類');
    const save = async (raw) => {
      global.fetch.mockClear();
      const c = document.querySelector('#feed-list .feed-item[data-id="1"]'); // 每次重查:儲存後 loadFeeds 會重繪卡片
      c.querySelector('[data-f="exclude_categories"]').value = raw;
      c.querySelector('[data-act="save"]').click();
      await new Promise((r) => setTimeout(r, 30));
      const call = global.fetch.mock.calls.find((c) => c[1]?.method === 'PATCH');
      return JSON.parse(call[1].body).exclude_categories;
    };
    expect(await save('  ')).toBeNull();
    expect(await save('Installer, The Stepback')).toBe('Installer, The Stepback');
  });
});

describe('前端:跨裝置用量', () => {
  // 驗狀態顯示與送出的內容;不驗真的上傳(usage-sync.test.js)與版面
  const OFF = { connected: false, url: '', shareUrl: false, deviceName: '', pending: 0, lastSuccessAt: null, error: null };
  const ON = { ...OFF, connected: true, url: 'https://usage.example', deviceName: 'afu', lastSuccessAt: 1 };
  const wait = () => new Promise((r) => setTimeout(r, 20));
  let status, putReply;
  beforeEach(async () => {
    await boot();
    status = OFF;
    putReply = { ok: true, body: ON };
    const base = global.fetch.getMockImplementation();
    global.fetch.mockImplementation((url, init) => {
      if (!String(url).startsWith('/api/usage-sync')) return base(url, init);
      const r = init?.method === 'PUT' ? putReply : { ok: true, body: status };
      return Promise.resolve({ ok: r.ok, status: r.ok ? 200 : 400, headers: { get: () => 'application/json' }, json: () => Promise.resolve(r.body) });
    });
  });
  const open = async () => { document.querySelector('.tab[data-tab="usage"]').click(); await wait(); };
  const submit = async () => { document.querySelector('#us-form').dispatchEvent(new Event('submit', { cancelable: true })); await wait(); };

  it('未連結 → 填表送出 → 顯示已連結、清空 token、出現伺服器連結', async () => {
    await open();
    expect(document.querySelector('#us-summary').textContent).toBe('未連結');
    expect(document.querySelector('#us-disconnect').hidden).toBe(true);
    document.querySelector('#us-url').value = 'usage.example';
    document.querySelector('#us-token').value = 'tok';
    await submit();
    const put = global.fetch.mock.calls.find((c) => c[1]?.method === 'PUT');
    expect(JSON.parse(put[1].body)).toEqual({ url: 'usage.example', token: 'tok', deviceName: 'Shinkansen-Feed', shareUrl: false });
    expect(document.querySelector('#us-summary').textContent).toBe('已連結');
    expect(document.querySelector('#us-token').value).toBe('');
    expect(document.querySelector('#us-page').hidden).toBe(false);
    expect(document.querySelector('#us-page').href).toBe('https://usage.example/');
  });

  it('連結失敗:顯示原因,保留使用者填的內容', async () => {
    putReply = { ok: false, body: { error: 'token 不正確' } };
    await open();
    document.querySelector('#us-token').value = 'bad';
    await submit();
    expect(document.querySelector('#us-result').textContent).toBe('token 不正確');
    expect(document.querySelector('#us-token').value).toBe('bad');
  });

  it('上傳失敗:收合時也看得到,並列出未上傳筆數', async () => {
    status = { ...ON, pending: 7, error: '連不上用量伺服器' };
    await open();
    expect(document.querySelector('#us-summary').textContent).toBe('上傳失敗');
    expect(document.querySelector('#us-result').textContent).toContain('7 筆');
  });
});
