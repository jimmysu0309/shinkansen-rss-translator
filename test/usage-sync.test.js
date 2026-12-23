// 用量上傳(src/usage-sync.js + /api/usage-sync)測試。離線:用假的 fetch 扮演用量伺服器。
//
// 訊號層次:
//   ✓ 送出的格式符合 Shinkansen-Usage docs/API.md(假伺服器照規格的必填條件檢查)
//   ✓ 不重複計費(同一筆 id 固定)、分批、失敗退避、恢復、解除連結、token 不外洩
//   ✓ 舊 DB 升級後既有紀錄能上傳
//   ✗ 不驗:真正的伺服器(Cloudflare Worker / D1)、server.js 的每分鐘排程、版面
import { describe, it, expect, beforeEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createDb } from '../src/db/index.js';
import { createUsageSync, normalizeServerUrl, toWire } from '../src/usage-sync.js';
import { buildServer } from '../src/web/server.js';
import { costForUsage } from '../src/pricing.js';

const TOKEN = 'test-token-0123456789';
const URL_ = 'https://usage.example';
const LITE = 'gemini-3.1-flash-lite';

function fakeServer() {
  const s = { records: new Map(), posts: 0, calls: [], fail: null, info: { protocol: 'shinkansen-usage', version: 1, features: [] } };
  s.fetch = async (url, init) => {
    s.calls.push({ url, init });
    const reply = (status, body) => new Response(JSON.stringify(body), { status });
    if (s.fail === 'network') throw new TypeError('fetch failed');
    if (s.fail) return reply(s.fail, { error: 'X', message: '壞掉了' });
    if (init.headers.Authorization !== `Bearer ${TOKEN}`) return reply(401, {});
    if (url.endsWith('/v1/info')) return reply(200, s.info);
    s.posts++;
    const { device, records } = JSON.parse(init.body);
    expect(device.id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(records.length).toBeLessThanOrEqual(200);
    for (const r of records) {
      expect(r.id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
      expect(Number.isSafeInteger(r.revision) && r.revision >= 1).toBe(true);
      expect(Number.isSafeInteger(r.timestamp)).toBe(true);
      s.records.set(`${device.id}/${r.id}`, r);
    }
    s.device = device;
    await s.onPost?.();
    return reply(200, { accepted: records.length });
  };
  return s;
}

let ctx, srv, clock, sync;
const connect = (over = {}) => sync.connect({ url: URL_, token: TOKEN, deviceName: 'Feed', ...over });
const logUsage = (over = {}) => ctx.usage.log({ ts: 1000, model: LITE, usage: { inputTokens: 1000, outputTokens: 200, cachedTokens: 400 }, ...over });
beforeEach(() => {
  ctx = createDb(':memory:');
  srv = fakeServer();
  clock = 1_000_000;
  sync = createUsageSync(ctx, { fetchImpl: srv.fetch, now: () => clock });
});

describe('normalizeServerUrl', () => {
  it('補 https、去結尾斜線、保留子路徑', () => {
    expect(normalizeServerUrl(' usage.example/ ')).toBe('https://usage.example');
    expect(normalizeServerUrl('https://a.example/x/')).toBe('https://a.example/x');
  });
  it('http 只放行本機與區域網路;其他格式拒絕', () => {
    expect(normalizeServerUrl('http://localhost:8787')).toBe('http://localhost:8787');
    expect(normalizeServerUrl('http://100.64.1.2:1')).toBe('http://100.64.1.2:1');
    expect(() => normalizeServerUrl('http://usage.example')).toThrow(/https/);
    for (const bad of ['', 'ftp://a.example', 'https://u:p@a.example']) expect(() => normalizeServerUrl(bad)).toThrow(/格式/);
  });
});

describe('toWire', () => {
  const row = { uid: 'u1', ts: 5, model: LITE, input_tokens: 1000, output_tokens: 200, cached_tokens: 400, chars: 0,
    source_url: 'https://feeds.example/rss', entry_title: '標題', entry_url: 'https://u:p@site.example/a?b=1#c' };

  it('Gemini:費用與介面同一套計價;預設只有網域,沒有網址與標題', () => {
    const w = toWire(row);
    expect(w).toMatchObject({ id: 'u1', revision: 1, timestamp: 5, engine: 'gemini', model: LITE, source: 'rss', domain: 'site.example',
      inputTokens: 1000, outputTokens: 200, cachedTokens: 400 });
    expect(w.billedCostUSD).toBe(costForUsage(LITE, row));
    expect(w.billedCostUSD).toBeGreaterThan(0);
    expect(w.billedInputTokens).toBeGreaterThan(600);
    expect(w.billedInputTokens).toBeLessThan(1000);
    expect(w).not.toHaveProperty('url');
    expect(w).not.toHaveProperty('title');
  });
  it('自訂單價會反映在費用上', () => {
    const ps = { modelPricingOverrides: { [LITE]: { inputPerMTok: 100, outputPerMTok: 100 } } };
    expect(toWire(row, { pricingSettings: ps }).billedCostUSD).toBe(costForUsage(LITE, row, ps));
  });
  it('shareUrl:帶網址(去掉帳密與 #)與標題;文章已清掉時退用 feed 網域', () => {
    expect(toWire(row, { shareUrl: true })).toMatchObject({ url: 'https://site.example/a?b=1', title: '標題' });
    const gone = toWire({ ...row, entry_url: null, entry_title: null }, { shareUrl: true });
    expect(gone.domain).toBe('feeds.example');
    expect(gone).not.toHaveProperty('url');
  });
  it('Google 翻譯:engine google + 字元數、費用 0', () => {
    expect(toWire({ ...row, model: 'google-translate', input_tokens: 0, output_tokens: 0, cached_tokens: 0, chars: 321 }))
      .toMatchObject({ engine: 'google', model: 'google-translate', characters: 321, billedCostUSD: 0 });
  });
});

describe('上傳', () => {
  it('沒連結 = 完全不連線', async () => {
    logUsage();
    await sync.tick();
    await sync.syncNow();
    expect(srv.calls).toHaveLength(0);
  });

  it('連結後補送既有紀錄,之後只送新的;OpenCC 不送', async () => {
    logUsage(); logUsage({ model: 'opencc-s2twp', usage: { chars: 9 } });
    await connect();
    expect(sync.status()).toMatchObject({ connected: true, pending: 1 });
    await sync.tick();
    expect(srv.records.size).toBe(1);
    expect(srv.device.name).toBe('Feed');
    await sync.tick();
    expect(srv.posts).toBe(1); // 沒新紀錄就不連線
    logUsage({ model: 'google-translate', usage: { chars: 9 } });
    await sync.tick();
    expect(srv.records.size).toBe(2);
    expect(sync.status()).toMatchObject({ pending: 0, error: null, lastSuccessAt: clock });
  });

  it('超過一批會分批送完', async () => {
    for (let i = 0; i < 401; i++) logUsage();
    await connect();
    await sync.syncNow();
    expect(srv.posts).toBe(3);
    expect(srv.records.size).toBe(401);
  });

  it('重新連結會重送,但 id 與裝置不變 → 伺服器不會重複計', async () => {
    logUsage();
    await connect(); await sync.syncNow();
    sync.disconnect();
    await connect({ deviceName: '改名' }); await sync.syncNow();
    expect(srv.posts).toBe(2);
    expect(srv.records.size).toBe(1);
    expect(srv.device.name).toBe('改名');
  });

  it('失敗:紀錄留著、間隔拉長、log 只記一次;恢復後送完', async () => {
    logUsage();
    await connect();
    srv.fail = 500;
    await sync.tick();
    expect(sync.status()).toMatchObject({ pending: 1, error: expect.stringContaining('壞掉了') });
    const n = srv.calls.length;
    clock += 4 * 60_000; await sync.tick();
    expect(srv.calls.length).toBe(n);     // 5 分鐘內不重試
    clock += 60_000; await sync.tick();
    expect(srv.calls.length).toBe(n + 1); // 第 2 次失敗 → 下次隔 10 分鐘
    clock += 9 * 60_000; await sync.tick();
    expect(srv.calls.length).toBe(n + 1);
    expect(ctx.logs.query({ level: 'warn' })).toHaveLength(1);
    srv.fail = null;
    clock += 60_000; await sync.tick();
    expect(srv.records.size).toBe(1);
    expect(sync.status()).toMatchObject({ pending: 0, error: null });
  });

  it('同時觸發只跑一輪', async () => {
    logUsage();
    await connect();
    await Promise.all([sync.syncNow(), sync.syncNow(), sync.tick()]);
    expect(srv.posts).toBe(1);
  });

  it('上傳途中解除連結:停下來,狀態不會被寫回', async () => {
    for (let i = 0; i < 201; i++) logUsage();
    await connect();
    srv.onPost = () => sync.disconnect();
    await sync.syncNow();
    expect(srv.posts).toBe(1);
    expect(sync.status()).toMatchObject({ connected: false, lastSuccessAt: null });
  });
});

describe('連結檢查', () => {
  it.each([
    ['token 錯', {}, { token: 'wrong-token' }, /token 不正確/],
    ['沒填 token', {}, { token: '' }, /請輸入存取 token/],
    ['沒填名稱', {}, { deviceName: ' ' }, /裝置名稱/],
    ['連不上', { fail: 'network' }, {}, /連不上/],
    ['404 = 別的網站', { fail: 404 }, {}, /不是相容/],
    ['協定不符', { info: { protocol: 'other', version: 1 } }, {}, /不是相容/],
  ])('%s → 不存設定', async (_n, server, input, message) => {
    Object.assign(srv, server);
    await expect(connect(input)).rejects.toThrow(message);
    expect(sync.status().connected).toBe(false);
  });

  it('更新設定可不重填 token;換網址時不會把舊 token 送出去', async () => {
    await connect();
    await connect({ token: '', shareUrl: true });
    expect(sync.status().shareUrl).toBe(true);
    const n = srv.calls.length;
    await expect(connect({ token: '', url: 'https://other.example' })).rejects.toThrow(/token/);
    expect(srv.calls.length).toBe(n);
    expect(sync.status().url).toBe(URL_);
  });

  it('不跟隨轉址', async () => {
    await connect();
    expect(srv.calls[0].init.redirect).toBe('error');
  });
});

describe('API', () => {
  it('連結 → 狀態 → 解除;token 不從狀態、設定、備份流出,也不能從設定 / 匯入寫入', async () => {
    const app = buildServer(ctx, { usageSync: sync });
    logUsage();
    const bad = await app.inject({ method: 'PUT', url: '/api/usage-sync', payload: { url: URL_, token: 'x', deviceName: 'F' } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toMatch(/token/);
    const ok = await app.inject({ method: 'PUT', url: '/api/usage-sync', payload: { url: URL_, token: TOKEN, deviceName: 'F' } });
    expect(ok.statusCode).toBe(200);
    const run = await app.inject({ method: 'POST', url: '/api/usage-sync/run' });
    expect(run.json()).toMatchObject({ connected: true, pending: 0 });
    for (const url of ['/api/usage-sync', '/api/settings', '/api/backup/export']) {
      const { body } = await app.inject({ method: 'GET', url });
      expect(body).not.toContain(TOKEN);
      if (url !== '/api/usage-sync') expect(body).not.toContain('usageSync');
    }
    await app.inject({ method: 'PUT', url: '/api/settings', payload: { usageSyncConfig: { url: 'https://evil.example' } } });
    expect(sync.status().url).toBe(URL_);
    expect((await app.inject({ method: 'DELETE', url: '/api/usage-sync' })).json().connected).toBe(false);
  });
});

describe('舊 DB 升級', () => {
  it('v1.18 的 usage 表補欄位與不重複的 id,重開不變,連結後可上傳', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sf-sync-'));
    const path = join(dir, 'x.db');
    try {
      const raw = new Database(path);
      raw.exec(`CREATE TABLE usage (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, feed_id INTEGER, entry_id INTEGER, model TEXT,
        input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, cached_tokens INTEGER NOT NULL DEFAULT 0);
        INSERT INTO usage (ts, model, input_tokens) VALUES (1, '${LITE}', 10), (2, '${LITE}', 20), (3, 'opencc-s2twp', 0);`);
      raw.close();
      const uids = (c) => c.db.prepare('SELECT uid FROM usage ORDER BY id').all().map((r) => r.uid);
      let c = createDb(path);
      const first = uids(c);
      expect(new Set(first).size).toBe(3);
      c.db.close();
      c = createDb(path);
      expect(uids(c)).toEqual(first);
      const s = createUsageSync(c, { fetchImpl: srv.fetch });
      await s.connect({ url: URL_, token: TOKEN, deviceName: 'F' });
      await s.syncNow();
      expect([...srv.records.values()].map((r) => r.inputTokens)).toEqual([10, 20]);
      c.db.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
