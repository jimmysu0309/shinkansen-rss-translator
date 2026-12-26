// SQLite DAO 測試(離線,用 :memory: 隔離)。
//
// 訊號層次:
//   ✓ settings kv round-trip(含 JSON 物件值)
//   ✓ feeds CRUD + 部分更新白名單 + fetch meta
//   ✓ entries 依 (feed_id, guid) 去重 —— 防重複翻譯的核心
//   ✓ entries 狀態流轉(pending → done / error)
//   ✓ usage 記錄與統計加總
//   ✗ 不驗:真實檔案持久化(WAL/併發);那在部署階段驗
import { describe, it, expect, beforeEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createDb } from '../src/db/index.js';
import { SCHEMA_SQL } from '../src/db/schema.js';

let ctx;
beforeEach(() => { ctx = createDb(':memory:'); });

describe('退場模型一次性遷移(createDb 時)', () => {
  it('feeds.model 與 settings.model 的 3.6-flash / 3-flash-preview 改寫成 3.8-flash;其他不動', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sf-migrate-'));
    const path = join(dir, 'x.db');
    try {
      // 用舊資料直接灌 DB(模擬升級前的檔案)
      const raw = new Database(path);
      raw.exec(SCHEMA_SQL);
      const ins = raw.prepare('INSERT INTO feeds(source_url, model, created_at) VALUES(?, ?, 1)');
      ins.run('https://a.example/feed', 'gemini-3.6-flash');
      ins.run('https://b.example/feed', 'gemini-3-flash-preview');
      ins.run('https://c.example/feed', 'gemini-3.1-flash-lite');
      ins.run('https://d.example/feed', null);
      raw.prepare('INSERT INTO settings(key, value) VALUES(?, ?)').run('model', JSON.stringify('gemini-3.6-flash'));
      raw.prepare('INSERT INTO usage(ts, model, input_tokens, output_tokens, cached_tokens) VALUES(1, ?, 1, 1, 0)')
        .run('gemini-3.6-flash');
      raw.close();

      const c = createDb(path);
      const byUrl = Object.fromEntries(c.feeds.list().map(f => [f.source_url, f.model]));
      expect(byUrl['https://a.example/feed']).toBe('gemini-3.8-flash');
      expect(byUrl['https://b.example/feed']).toBe('gemini-3.8-flash');
      expect(byUrl['https://c.example/feed']).toBe('gemini-3.1-flash-lite');
      expect(byUrl['https://d.example/feed']).toBeNull();
      expect(c.settings.get('model')).toBe('gemini-3.8-flash');
      // usage 的 model 不動:歷史費用照舊 ID 計價
      expect(c.db.prepare('SELECT model FROM usage').get().model).toBe('gemini-3.6-flash');
      c.db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('settings DAO', () => {
  it('set/get round-trip,支援物件值', () => {
    ctx.settings.set('model', 'gemini-3.1-flash-lite');
    ctx.settings.set('forbidden', [{ forbidden: '視頻', replacement: '影片' }]);
    expect(ctx.settings.get('model')).toBe('gemini-3.1-flash-lite');
    expect(ctx.settings.get('forbidden')).toEqual([{ forbidden: '視頻', replacement: '影片' }]);
  });
  it('不存在回 fallback;remove 生效', () => {
    expect(ctx.settings.get('nope', 'def')).toBe('def');
    ctx.settings.set('k', 1);
    ctx.settings.remove('k');
    expect(ctx.settings.get('k', null)).toBe(null);
  });
  it('set 同鍵是覆寫(upsert)', () => {
    ctx.settings.set('k', 'a');
    ctx.settings.set('k', 'b');
    expect(ctx.settings.get('k')).toBe('b');
    expect(ctx.settings.all()).toEqual({ k: 'b' });
  });
});

describe('feeds DAO', () => {
  it('create 帶預設值;getByUrl 找得到', () => {
    const f = ctx.feeds.create({ source_url: 'https://ex.com/feed', title: 'Ex' }, 1000);
    expect(f.id).toBeGreaterThan(0);
    expect(f.enabled).toBe(1);
    expect(f.engine).toBe('gemini');
    expect(f.fetch_article).toBe(0);
    expect(f.created_at).toBe(1000);
    expect(ctx.feeds.getByUrl('https://ex.com/feed').id).toBe(f.id);
  });

  it('source_url 唯一,重複 create 丟錯', () => {
    ctx.feeds.create({ source_url: 'https://dup.com/feed' });
    expect(() => ctx.feeds.create({ source_url: 'https://dup.com/feed' })).toThrow();
  });

  it('update 只改白名單欄位,布林正規化', () => {
    const f = ctx.feeds.create({ source_url: 'https://ex.com/feed' });
    const u = ctx.feeds.update(f.id, { fetch_article: true, model: 'gemini-3-flash-preview', enabled: false });
    expect(u.fetch_article).toBe(1);
    expect(u.model).toBe('gemini-3-flash-preview');
    expect(u.enabled).toBe(0);
  });

  it('list enabledOnly 過濾停用 feed', () => {
    const a = ctx.feeds.create({ source_url: 'https://a.com/feed' });
    ctx.feeds.create({ source_url: 'https://b.com/feed' });
    ctx.feeds.update(a.id, { enabled: false });
    expect(ctx.feeds.list().length).toBe(2);
    expect(ctx.feeds.list({ enabledOnly: true }).length).toBe(1);
  });

  it('update source_url 可改網址,且連帶清 etag/last_modified(避免對新網址送舊快取)', () => {
    const f = ctx.feeds.create({ source_url: 'https://ex.com/feed' });
    ctx.feeds.setFetchMeta(f.id, { etag: 'W/"abc"', lastModified: 'Mon, 01 Jan 2026' });
    const u = ctx.feeds.update(f.id, { source_url: 'https://new.com/feed' });
    expect(u.source_url).toBe('https://new.com/feed');
    expect(u.etag).toBeNull();
    expect(u.last_modified).toBeNull();
  });

  it('update source_url 值未變 → etag 保留', () => {
    const f = ctx.feeds.create({ source_url: 'https://ex.com/feed' });
    ctx.feeds.setFetchMeta(f.id, { etag: 'W/"abc"' });
    const u = ctx.feeds.update(f.id, { source_url: 'https://ex.com/feed', title: 'T' });
    expect(u.etag).toBe('W/"abc"');
    expect(u.title).toBe('T');
  });

  it('setFetchMeta 更新 etag / 錯誤', () => {
    const f = ctx.feeds.create({ source_url: 'https://ex.com/feed' });
    const u = ctx.feeds.setFetchMeta(f.id, { etag: 'W/"abc"', checkedAt: 5000 });
    expect(u.etag).toBe('W/"abc"');
    expect(u.last_checked_at).toBe(5000);
  });

  it('listErrorsByFeed 只回失敗文章,附錯誤訊息', () => {
    const f = ctx.feeds.create({ source_url: 'https://ex.com/feed' });
    const { entry: a } = ctx.entries.upsertNew({ feed_id: f.id, guid: 'g1', title: 'A', url: 'https://ex.com/1' });
    ctx.entries.upsertNew({ feed_id: f.id, guid: 'g2', title: 'B' });
    ctx.entries.markError(a.id, 'boom');
    const errs = ctx.entries.listErrorsByFeed(f.id);
    expect(errs).toHaveLength(1);
    expect(errs[0].title).toBe('A');
    expect(errs[0].translation_error).toBe('boom');
  });

  it('dismissError:error → done、清 translation_error;非 error 狀態不動', () => {
    const f = ctx.feeds.create({ source_url: 'https://ex.com/feed' });
    const { entry: a } = ctx.entries.upsertNew({ feed_id: f.id, guid: 'g1' });
    const { entry: b } = ctx.entries.upsertNew({ feed_id: f.id, guid: 'g2' });
    ctx.entries.markError(a.id, 'boom');
    expect(ctx.entries.dismissError(a.id)).toBe(true);
    const after = ctx.entries.listErrorsByFeed(f.id);
    expect(after).toHaveLength(0);
    expect(ctx.entries.dismissError(b.id)).toBe(false); // pending 不可清
    expect(ctx.entries.dismissError(99999)).toBe(false);
  });

  it('remove 刪除 feed 並連帶刪 entries(CASCADE)', () => {
    const f = ctx.feeds.create({ source_url: 'https://ex.com/feed' });
    ctx.entries.upsertNew({ feed_id: f.id, guid: 'g1' });
    expect(ctx.feeds.remove(f.id)).toBe(true);
    expect(ctx.entries.listByFeed(f.id)).toEqual([]);
  });
});

describe('entries DAO — 去重是核心', () => {
  let feedId;
  beforeEach(() => { feedId = ctx.feeds.create({ source_url: 'https://ex.com/feed' }).id; });

  it('相同 (feed_id, guid) 第二次 upsert 不重複插入', () => {
    const r1 = ctx.entries.upsertNew({ feed_id: feedId, guid: 'g1', title: 'A' });
    const r2 = ctx.entries.upsertNew({ feed_id: feedId, guid: 'g1', title: 'A(again)' });
    expect(r1.inserted).toBe(true);
    expect(r2.inserted).toBe(false);          // 去重:沒插入
    expect(ctx.entries.listByFeed(feedId).length).toBe(1);
    expect(ctx.entries.getByGuid(feedId, 'g1').title).toBe('A'); // 保留原本,不覆寫
  });

  it('author 隨插入存放;重抓時只補缺、不覆寫既有值', () => {
    ctx.entries.upsertNew({ feed_id: feedId, guid: 'g1', title: 'A' });          // 舊條目沒作者
    expect(ctx.entries.getByGuid(feedId, 'g1').author).toBe(null);
    ctx.entries.upsertNew({ feed_id: feedId, guid: 'g1', author: 'Emma Roth' }); // 重抓 → 補值
    expect(ctx.entries.getByGuid(feedId, 'g1').author).toBe('Emma Roth');
    ctx.entries.upsertNew({ feed_id: feedId, guid: 'g1', author: '別人' });      // 已有 → 不覆寫
    expect(ctx.entries.getByGuid(feedId, 'g1').author).toBe('Emma Roth');
  });

  it('image_url 隨插入存放;重抓時只補缺、不覆寫既有值', () => {
    ctx.entries.upsertNew({ feed_id: feedId, guid: 'i1', title: 'A' });          // 舊條目沒封面
    expect(ctx.entries.getByGuid(feedId, 'i1').image_url).toBe(null);
    ctx.entries.upsertNew({ feed_id: feedId, guid: 'i1', image_url: 'https://cdn/x.jpg' });
    expect(ctx.entries.getByGuid(feedId, 'i1').image_url).toBe('https://cdn/x.jpg');
    ctx.entries.upsertNew({ feed_id: feedId, guid: 'i1', image_url: 'https://cdn/other.jpg' });
    expect(ctx.entries.getByGuid(feedId, 'i1').image_url).toBe('https://cdn/x.jpg'); // 已有 → 不覆寫
  });

  it('不同 feed 的相同 guid 各自獨立', () => {
    const feed2 = ctx.feeds.create({ source_url: 'https://ex2.com/feed' }).id;
    expect(ctx.entries.upsertNew({ feed_id: feedId, guid: 'same' }).inserted).toBe(true);
    expect(ctx.entries.upsertNew({ feed_id: feed2, guid: 'same' }).inserted).toBe(true);
  });

  it('狀態流轉:pending → done', () => {
    const { entry } = ctx.entries.upsertNew({ feed_id: feedId, guid: 'g1' });
    expect(entry.translation_status).toBe('pending');
    const done = ctx.entries.markDone(entry.id, {
      titleTranslated: '標題', contentTranslated: '<p>內文</p>',
      tokensIn: 100, tokensOut: 20, translatedAt: 9000,
    });
    expect(done.translation_status).toBe('done');
    expect(done.content_translated).toBe('<p>內文</p>');
    expect(done.tokens_out).toBe(20);
    expect(ctx.entries.pendingByFeed(feedId)).toEqual([]);
  });

  it('狀態流轉:pending → error', () => {
    const { entry } = ctx.entries.upsertNew({ feed_id: feedId, guid: 'g1' });
    const e = ctx.entries.markError(entry.id, new Error('boom'));
    expect(e.translation_status).toBe('error');
    expect(e.translation_error).toContain('boom');
  });

  it('countPending 跨 feed 計數', () => {
    ctx.entries.upsertNew({ feed_id: feedId, guid: 'g1' });
    ctx.entries.upsertNew({ feed_id: feedId, guid: 'g2' });
    expect(ctx.entries.countPending()).toBe(2);
  });

  it('updateContent 覆蓋原文 HTML', () => {
    const e = ctx.entries.upsertNew({ feed_id: feedId, guid: 'g1', content_html: '<p>舊</p>' }).entry;
    ctx.entries.updateContent(e.id, '<p>全文</p>');
    expect(ctx.entries.get(e.id).content_html).toBe('<p>全文</p>');
  });

  it('resetErrorsToPending 把 error 重設回 pending', () => {
    const a = ctx.entries.upsertNew({ feed_id: feedId, guid: 'g1' }).entry;
    const b = ctx.entries.upsertNew({ feed_id: feedId, guid: 'g2' }).entry;
    ctx.entries.markError(a.id, 'x');
    ctx.entries.markDone(b.id, {}); // done 不受影響
    const n = ctx.entries.resetErrorsToPending(feedId);
    expect(n).toBe(1);
    expect(ctx.entries.getByGuid(feedId, 'g1').translation_status).toBe('pending');
    expect(ctx.entries.getByGuid(feedId, 'g2').translation_status).toBe('done');
  });

  it('resetAllToPending 把 done + error 全部重設(整 feed 重譯)', () => {
    const a = ctx.entries.upsertNew({ feed_id: feedId, guid: 'g1' }).entry;
    const b = ctx.entries.upsertNew({ feed_id: feedId, guid: 'g2' }).entry;
    ctx.entries.markDone(a.id, {});
    ctx.entries.markError(b.id, 'x');
    const n = ctx.entries.resetAllToPending(feedId);
    expect(n).toBe(2);
    expect(ctx.entries.pendingByFeed(feedId)).toHaveLength(2);
  });

  it('全文補抓計數:bump / clear / resetAllToPending 歸零', () => {
    const e = ctx.entries.upsertNew({ feed_id: feedId, guid: 'g1', url: 'https://ex.com/a' }).entry;
    expect(ctx.entries.get(e.id).full_text_retries).toBe(0);
    expect(ctx.entries.bumpFullTextFailure(e.id).full_text_retries).toBe(1);
    expect(ctx.entries.bumpFullTextFailure(e.id).full_text_retries).toBe(2);
    expect(ctx.entries.clearFullTextFailure(e.id).full_text_retries).toBe(0);
    ctx.entries.bumpFullTextFailure(e.id);
    ctx.entries.resetAllToPending(feedId); // 整 feed 重譯 = 全部重來,含全文抓取次數
    expect(ctx.entries.get(e.id).full_text_retries).toBe(0);
  });

  it('fullTextRetryable:曾失敗但沒用完次數、有網址、非 pending 才列入', () => {
    const mk = (guid, url) => ctx.entries.upsertNew({ feed_id: feedId, guid, url }).entry;
    const fresh = mk('g1', 'https://ex.com/1');    // 沒失敗過 → 不列
    const retry = mk('g2', 'https://ex.com/2');    // 失敗 1 次 → 列
    const givenUp = mk('g3', 'https://ex.com/3');  // 失敗 3 次(達上限)→ 不列
    const noUrl = mk('g4', null);                  // 沒網址 → 不列
    const stillPending = mk('g5', 'https://ex.com/5'); // 還在 pending(翻譯階段自會抓)→ 不列
    for (const e of [fresh, retry, givenUp, noUrl, stillPending]) ctx.entries.markDone(e.id, {});
    ctx.entries.bumpFullTextFailure(retry.id);
    for (let i = 0; i < 3; i++) ctx.entries.bumpFullTextFailure(givenUp.id);
    ctx.entries.bumpFullTextFailure(noUrl.id);
    ctx.entries.bumpFullTextFailure(stillPending.id);
    ctx.entries.resetToPending(stillPending.id);

    const list = ctx.entries.fullTextRetryable(feedId, 3);
    expect(list.map((r) => r.guid)).toEqual(['g2']);
  });

  it('pruneByFeed:只留最新 keep 篇(published_at 新→舊),別的 feed 不受影響', () => {
    const feed2 = ctx.feeds.create({ source_url: 'https://ex2.com/feed' }).id;
    for (let i = 1; i <= 5; i++) {
      ctx.entries.upsertNew({ feed_id: feedId, guid: `g${i}`, title: `t${i}`, published_at: i * 1000 });
    }
    ctx.entries.upsertNew({ feed_id: feed2, guid: 'other', published_at: 1 });
    const removed = ctx.entries.pruneByFeed(feedId, 3);
    expect(removed).toBe(2);
    // 留下的是 published_at 最新的 3 篇(g3, g4, g5)
    expect(ctx.entries.listByFeed(feedId).map((e) => e.guid).sort()).toEqual(['g3', 'g4', 'g5']);
    expect(ctx.entries.listByFeed(feed2)).toHaveLength(1); // 別的 feed 沒被掃到
  });

  it('pruneByFeed:沒 published_at 的以 created_at 當新舊依據;篇數 <= keep 不刪', () => {
    // 防迴圈不變量:剛進庫、來源還在列的無日期文章不能被當「最舊」先砍
    // (砍了下次抓取會重插 → 重翻 → 再砍,token 無限燒)
    ctx.entries.upsertNew({ feed_id: feedId, guid: 'old-dated', published_at: 1000 }, 1000);
    ctx.entries.upsertNew({ feed_id: feedId, guid: 'new-no-date', published_at: null }, 9000);
    expect(ctx.entries.pruneByFeed(feedId, 1)).toBe(1);
    expect(ctx.entries.listByFeed(feedId)[0].guid).toBe('new-no-date'); // 新的無日期文章活下來
    expect(ctx.entries.pruneByFeed(feedId, 5)).toBe(0); // 未超額不刪
  });

  it('pruneByFeed:protectGuids 內的文章再舊也不刪(來源還在列)', () => {
    // 驗 DAO 層:保護名單優先於日期排序。不驗 pipeline 有沒有把名單傳進來(見 pipeline.test.js)
    for (let i = 1; i <= 5; i++) {
      ctx.entries.upsertNew({ feed_id: feedId, guid: `g${i}`, published_at: i * 1000 });
    }
    // g1 日期最舊,照排序會被砍;受保護 → 活下來,只砍 g2
    expect(ctx.entries.pruneByFeed(feedId, 3, ['g1'])).toBe(1);
    expect(ctx.entries.listByFeed(feedId).map((e) => e.guid).sort()).toEqual(['g1', 'g3', 'g4', 'g5']);
  });

  it('listByFeed 排序:無日期文章依 created_at 排,與 pruneByFeed 同一套排序(不變量)', () => {
    ctx.entries.upsertNew({ feed_id: feedId, guid: 'a', published_at: 5000 }, 1000);
    ctx.entries.upsertNew({ feed_id: feedId, guid: 'b', published_at: null }, 8000); // 無日期但最新進庫
    ctx.entries.upsertNew({ feed_id: feedId, guid: 'c', published_at: 2000 }, 1000);
    expect(ctx.entries.listByFeed(feedId).map((e) => e.guid)).toEqual(['b', 'a', 'c']);
  });

  it('statusCountsByFeed:一次 GROUP BY 回各 feed 的狀態篇數', () => {
    const feed2 = ctx.feeds.create({ source_url: 'https://ex2.com/feed' }).id;
    const a = ctx.entries.upsertNew({ feed_id: feedId, guid: 'g1' }).entry;
    ctx.entries.upsertNew({ feed_id: feedId, guid: 'g2' });
    const c = ctx.entries.upsertNew({ feed_id: feed2, guid: 'g1' }).entry;
    ctx.entries.markDone(a.id, {});
    ctx.entries.markError(c.id, 'x');
    const m = ctx.entries.statusCountsByFeed();
    expect(m.get(feedId)).toEqual({ pending: 1, done: 1, error: 0 });
    expect(m.get(feed2)).toEqual({ pending: 0, done: 0, error: 1 });
  });
});

describe('usage DAO', () => {
  it('log 後統計加總正確', () => {
    ctx.usage.log({ ts: 1000, model: 'gemini-3.1-flash-lite', usage: { inputTokens: 100, outputTokens: 20, cachedTokens: 5 } });
    ctx.usage.log({ ts: 2000, model: 'gemini-3.1-flash-lite', usage: { inputTokens: 200, outputTokens: 30 } });
    const s = ctx.usage.getStats();
    expect(s.calls).toBe(2);
    expect(s.input_tokens).toBe(300);
    expect(s.output_tokens).toBe(50);
    expect(s.cached_tokens).toBe(5);
  });

  it('getStats 時間範圍過濾(半開區間 [from, to))', () => {
    ctx.usage.log({ ts: 1000, usage: { inputTokens: 10, outputTokens: 1 } });
    ctx.usage.log({ ts: 5000, usage: { inputTokens: 20, outputTokens: 2 } });
    const s = ctx.usage.getStats({ from: 900, to: 2000 });
    expect(s.calls).toBe(1);
    expect(s.input_tokens).toBe(10);
  });

  // 註:逐日 / 逐模型彙總已從 DAO 移除 —— /api/usage 逐列算費用時順路彙總(單一實作),
  // 逐日行為由 web.test.js 的 /api/usage daily 測試涵蓋。

  it('getRaw join feed / entry 標題(供 CSV)', () => {
    const f = ctx.feeds.create({ source_url: 'https://ex.com/feed', title: '來源A' });
    const { entry } = ctx.entries.upsertNew({ feed_id: f.id, guid: 'g1', title: '文章A' });
    ctx.usage.log({ ts: 1000, feedId: f.id, entryId: entry.id, model: 'lite', usage: { inputTokens: 10, outputTokens: 5 } });
    const rows = ctx.usage.getRaw();
    expect(rows).toHaveLength(1);
    expect(rows[0].feed_title).toBe('來源A');
    expect(rows[0].entry_title).toBe('文章A');
  });

  it('getRecords 回最近 N 筆(新到舊,含時間 + 模型)', () => {
    const f = ctx.feeds.create({ source_url: 'https://ex.com/feed', title: 'F' });
    ctx.usage.log({ ts: 1000, feedId: f.id, model: 'lite', usage: { inputTokens: 10, outputTokens: 5 } });
    ctx.usage.log({ ts: 3000, feedId: f.id, model: 'flash', usage: { inputTokens: 20, outputTokens: 8 } });
    const recs = ctx.usage.getRecords({ limit: 10 });
    expect(recs).toHaveLength(2);
    expect(recs[0].ts).toBe(3000); // 新到舊
    expect(recs[0].model).toBe('flash');
    expect(recs[0].feed_title).toBe('F');
    // 分頁:limit 1 offset 1 → 第二筆(較舊)
    const page2 = ctx.usage.getRecords({ limit: 1, offset: 1 });
    expect(page2).toHaveLength(1);
    expect(page2[0].ts).toBe(1000);
  });
});

describe('logs DAO', () => {
  it('append / query(新到舊)', () => {
    ctx.logs.append({ ts: 1000, level: 'info', category: 'fetch', message: '抓取 A' });
    ctx.logs.append({ ts: 2000, level: 'error', category: 'translate', message: '翻譯失敗 B' });
    const all = ctx.logs.query();
    expect(all).toHaveLength(2);
    expect(all[0].message).toBe('翻譯失敗 B'); // 新到舊
  });

  it('遷移:舊 DB 的 feeds.category 欄位被刪除(分類功能移除)', () => {
    // 模擬 v1.3 以前的 DB:自建含 category 欄的 feeds 表,再走 createDb 的 migrate
    const tmp = join(mkdtempSync(join(tmpdir(), 'sf-migrate-')), 'old.sqlite');
    const raw = new Database(tmp);
    raw.exec(`CREATE TABLE feeds (
      id INTEGER PRIMARY KEY AUTOINCREMENT, source_url TEXT NOT NULL UNIQUE, title TEXT,
      category TEXT, enabled INTEGER NOT NULL DEFAULT 1, engine TEXT NOT NULL DEFAULT 'gemini',
      model TEXT, service_tier TEXT, fetch_article INTEGER NOT NULL DEFAULT 0,
      target_language TEXT, system_prompt TEXT, etag TEXT, last_modified TEXT,
      last_checked_at INTEGER, last_error TEXT, created_at INTEGER NOT NULL)`);
    raw.prepare("INSERT INTO feeds (source_url, title, category, created_at) VALUES (?, ?, ?, 0)")
      .run('https://old.com/feed', '舊feed', '科技');
    raw.close();

    const migrated = createDb(tmp);
    const cols = migrated.db.pragma('table_info(feeds)').map((c) => c.name);
    expect(cols).not.toContain('category');
    expect(migrated.feeds.getByUrl('https://old.com/feed').title).toBe('舊feed'); // 其他資料保留
    migrated.db.close();
    rmSync(tmp, { force: true });
  });

  it('translation_ledger:guid 或 url 任一相符都算同一篇;只算視窗內;隨 feed 刪除而清、不隨 entries 清掉而消失', () => {
    // 驗帳本 DAO。不驗 pipeline 何時記帳 / 何時拒翻(pipeline.test.js)
    const f = ctx.feeds.create({ source_url: 'https://led.com/feed' });
    const { entry } = ctx.entries.upsertNew({ feed_id: f.id, guid: 'g1', url: 'https://led.com/a' });
    ctx.ledger.record({ feedId: f.id, guid: 'g1', url: 'https://led.com/a', ts: 1000 });
    ctx.ledger.record({ feedId: f.id, guid: 'g1-changed', url: 'https://led.com/a', ts: 2000 }); // guid 變了、url 沒變
    ctx.ledger.record({ feedId: f.id, guid: 'other', url: null, ts: 2000 });
    const q = (guid, url, since = 0) => ctx.ledger.countSince({ feedId: f.id, guid, url, since });
    expect(q('g1', 'https://led.com/a')).toBe(2);
    expect(q('g1', null)).toBe(1);            // 沒 url 就只比 guid(null 不能互相配對)
    expect(q('other', null)).toBe(1);
    expect(q('g1', 'https://led.com/a', 1500)).toBe(1); // 視窗外的不算

    ctx.entries.deleteByFeed(f.id); // entries 被清掉:帳本要留著 —— 這正是它存在的理由
    expect(entry.id).toBeGreaterThan(0);
    expect(q('g1', 'https://led.com/a')).toBe(2);
    expect(ctx.ledger.pruneBefore(1500)).toBe(1);
    ctx.feeds.remove(f.id);
    expect(ctx.db.prepare('SELECT count(*) n FROM translation_ledger').get().n).toBe(0);
  });

  it('遷移:舊 DB 的 entries 補上 translation_retries(0)/ translation_failed_at(null),舊 error 仍是重試候選', () => {
    // 驗 schema 遷移 + 升級前就卡住的 error 文章升級後會被自動重試撿到。不驗退避判斷(pipeline.test.js)
    const tmp = join(mkdtempSync(join(tmpdir(), 'sf-migrate-tr-')), 'old.sqlite');
    const seeded = createDb(tmp);
    const f = seeded.feeds.create({ source_url: 'https://old.com/feed' });
    const { entry } = seeded.entries.upsertNew({ feed_id: f.id, guid: 'g1' });
    seeded.db.exec('ALTER TABLE entries DROP COLUMN translation_retries');
    seeded.db.exec('ALTER TABLE entries DROP COLUMN translation_failed_at');
    seeded.db.prepare("UPDATE entries SET translation_status='error', translation_error='Google Translate HTTP 429' WHERE id=?").run(entry.id);
    seeded.db.close();

    const migrated = createDb(tmp);
    const cands = migrated.entries.errorRetryCandidates(f.id, 5);
    expect(cands).toHaveLength(1);
    expect(cands[0]).toMatchObject({ translation_retries: 0, translation_failed_at: null });
    expect(migrated.entries.errorRetryCandidates(f.id, 0)).toHaveLength(0); // 次數已滿 → 不是候選
    migrated.db.close();
    rmSync(tmp, { force: true });
  });

  it('遷移:舊 DB 的 feeds 補上 max_entries(null = 繼承全域);DAO 可寫可清', () => {
    // 驗 schema 遷移 + DAO 白名單。不驗 pipeline 是否採用這個值(見 pipeline.test.js)
    const tmp = join(mkdtempSync(join(tmpdir(), 'sf-migrate-me-')), 'old.sqlite');
    const raw = new Database(tmp);
    raw.exec(`CREATE TABLE feeds (
      id INTEGER PRIMARY KEY AUTOINCREMENT, source_url TEXT NOT NULL UNIQUE, title TEXT,
      enabled INTEGER NOT NULL DEFAULT 1, engine TEXT NOT NULL DEFAULT 'gemini',
      model TEXT, service_tier TEXT, fetch_article INTEGER NOT NULL DEFAULT 0,
      target_language TEXT, system_prompt TEXT, etag TEXT, last_modified TEXT,
      last_checked_at INTEGER, last_error TEXT, created_at INTEGER NOT NULL)`);
    raw.prepare('INSERT INTO feeds (source_url, created_at) VALUES (?, 0)').run('https://old.com/feed');
    raw.close();

    const migrated = createDb(tmp);
    const old = migrated.feeds.getByUrl('https://old.com/feed');
    expect(old.max_entries).toBeNull(); // 既有 feed 預設繼承全域,行為不變
    expect(migrated.feeds.update(old.id, { max_entries: 1000 }).max_entries).toBe(1000);
    expect(migrated.feeds.update(old.id, { max_entries: null }).max_entries).toBeNull();
    expect(migrated.feeds.create({ source_url: 'https://new.com/feed', max_entries: 0 }).max_entries).toBe(0);
    migrated.db.close();
    rmSync(tmp, { force: true });
  });

  it('遷移:舊 DB 的 entries 補上 full_text_retries(預設 0)', () => {
    const tmp = join(mkdtempSync(join(tmpdir(), 'sf-migrate-ft-')), 'old.sqlite');
    const raw = new Database(tmp);
    raw.exec(`CREATE TABLE entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT, feed_id INTEGER NOT NULL, guid TEXT NOT NULL,
      url TEXT, title TEXT, author TEXT, title_translated TEXT, image_url TEXT,
      content_html TEXT, content_translated TEXT, published_at INTEGER,
      translation_status TEXT NOT NULL DEFAULT 'pending', translation_error TEXT,
      tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, translated_at INTEGER, UNIQUE (feed_id, guid))`);
    raw.prepare("INSERT INTO entries (feed_id, guid, title, created_at) VALUES (1, 'g1', '舊文章', 0)").run();
    raw.close();

    const migrated = createDb(tmp);
    const e = migrated.db.prepare("SELECT * FROM entries WHERE guid='g1'").get();
    expect(e.full_text_retries).toBe(0); // 舊資料不會被誤判成待補抓
    expect(e.title).toBe('舊文章');
    migrated.db.close();
    rmSync(tmp, { force: true });
  });

  it('依 level / category 過濾', () => {
    ctx.logs.append({ ts: 1, level: 'info', category: 'fetch', message: 'a' });
    ctx.logs.append({ ts: 2, level: 'error', category: 'fetch', message: 'b' });
    ctx.logs.append({ ts: 3, level: 'error', category: 'translate', message: 'c' });
    expect(ctx.logs.query({ level: 'error' })).toHaveLength(2);
    expect(ctx.logs.query({ category: 'fetch' })).toHaveLength(2);
    expect(ctx.logs.query({ level: 'error', category: 'fetch' })).toHaveLength(1);
    // count 與 query 過濾一致;offset 分頁
    expect(ctx.logs.count({ level: 'error' })).toBe(2);
    expect(ctx.logs.query({ level: 'error', limit: 1, offset: 1 })).toHaveLength(1);
  });

  it('關鍵字 q 過濾:訊息 / 細節 / feed 標題都搜得到,count 同步', () => {
    const f = ctx.feeds.create({ source_url: 'https://ex.com/feed', title: 'Daring Fireball' });
    ctx.logs.append({ ts: 1, level: 'error', category: 'fetch', message: '抓取失敗:DF', feedId: f.id, detail: 'Unclosed root tag' });
    ctx.logs.append({ ts: 2, level: 'info', category: 'translate', message: '已翻譯:某文章' });
    expect(ctx.logs.query({ q: '抓取失敗' })).toHaveLength(1);       // 訊息
    expect(ctx.logs.query({ q: 'Unclosed' })).toHaveLength(1);       // 細節
    expect(ctx.logs.query({ q: 'Fireball' })).toHaveLength(1);       // feed 標題
    expect(ctx.logs.query({ q: '找不到的字' })).toHaveLength(0);
    expect(ctx.logs.count({ q: 'Fireball' })).toBe(1);
    expect(ctx.logs.query({ q: 'Fireball', level: 'info' })).toHaveLength(0); // 與其他條件可疊加
  });

  it('detail 物件會序列化;join feed 標題', () => {
    const f = ctx.feeds.create({ source_url: 'https://ex.com/feed', title: '來源A' });
    ctx.logs.append({ ts: 1, level: 'info', category: 'translate', message: 'x', feedId: f.id, detail: { tokens: 100 } });
    const row = ctx.logs.query()[0];
    expect(row.detail).toContain('tokens');
    expect(row.feed_title).toBe('來源A');
  });

  it('pruneBefore 刪除舊 log', () => {
    ctx.logs.append({ ts: 1000, level: 'info', message: '舊' });
    ctx.logs.append({ ts: 5000, level: 'info', message: '新' });
    const removed = ctx.logs.pruneBefore(3000);
    expect(removed).toBe(1);
    expect(ctx.logs.query()).toHaveLength(1);
    expect(ctx.logs.query()[0].message).toBe('新');
  });

  it('clear 清空所有 log', () => {
    ctx.logs.append({ ts: 1, level: 'info', message: 'a' });
    ctx.logs.append({ ts: 2, level: 'info', message: 'b' });
    expect(ctx.logs.clear()).toBe(2);
    expect(ctx.logs.query()).toHaveLength(0);
  });
});

describe('migration:舊 DB 補 author 欄', () => {
  it('開啟沒有 author 欄的既有 DB → createDb 自動 ALTER 補上,舊資料保留', () => {
    const dbPath = join(mkdtempSync(join(tmpdir(), 'skf-migrate-')), 'old.sqlite');
    // 模擬部署中的舊 DB:拿現行 schema 去掉 author 欄行(等同加欄前的版本)
    const oldSchema = SCHEMA_SQL.replace(/^\s*author\s+TEXT.*\n/m, '');
    expect(oldSchema).not.toContain('author'); // 護欄:確認真的拿掉了
    const old = new Database(dbPath);
    old.exec(oldSchema);
    old.exec(`
      INSERT INTO feeds (source_url, created_at) VALUES ('https://ex.com/feed', 1);
      INSERT INTO entries (feed_id, guid, title, created_at) VALUES (1, 'g1', '舊文章', 1);
    `);
    old.close();

    const migrated = createDb(dbPath);
    const e = migrated.entries.getByGuid(1, 'g1');
    expect(e.title).toBe('舊文章');
    expect(e.author).toBe(null); // 欄位存在且為空
    migrated.entries.upsertNew({ feed_id: 1, guid: 'g1', author: 'Emma Roth' });
    expect(migrated.entries.getByGuid(1, 'g1').author).toBe('Emma Roth');
    migrated.db.close();
  });
});

describe('usage.clear', () => {
  it('清空所有用量紀錄', () => {
    ctx.usage.log({ ts: 1, model: 'lite', usage: { inputTokens: 10, outputTokens: 5 } });
    ctx.usage.log({ ts: 2, model: 'lite', usage: { inputTokens: 20, outputTokens: 5 } });
    expect(ctx.usage.clear()).toBe(2);
    expect(ctx.usage.getStats().calls).toBe(0);
  });
});

// ─── 2026-12 重構補的護欄 ───
describe('entries 排序索引(idx_entries_recency)', () => {
  const plan = (db, sql, ...args) => db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args).map((r) => r.detail).join(' | ');
  const LIST_SQL = 'SELECT * FROM entries WHERE feed_id = ? ORDER BY COALESCE(published_at, created_at) DESC, id DESC LIMIT ?';

  it('listByFeed 的排序直接走索引,不必整個 feed 撈出來排序', () => {
    const p = plan(ctx.db, LIST_SQL, 1, 50);
    expect(p).toContain('idx_entries_recency');
    expect(p).not.toContain('TEMP B-TREE');
  });

  it('遷移:既有 DB 的舊索引 idx_entries_published 被移除、新索引補上,資料與排序不變', () => {
    const dbPath = join(mkdtempSync(join(tmpdir(), 'skf-idx-')), 'old.sqlite');
    const old = new Database(dbPath);
    old.exec(SCHEMA_SQL.replace(/CREATE INDEX IF NOT EXISTS idx_entries_recency[^;]*;/, ''));
    old.exec('CREATE INDEX idx_entries_published ON entries(feed_id, published_at DESC)');
    old.exec(`
      INSERT INTO feeds (source_url, created_at) VALUES ('https://ex.com/feed', 1);
      INSERT INTO entries (feed_id, guid, published_at, created_at) VALUES (1, 'old', 100, 1), (1, 'nodate', NULL, 300), (1, 'new', 200, 1);
    `);
    old.close();

    const migrated = createDb(dbPath);
    const names = migrated.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((r) => r.name);
    expect(names).toContain('idx_entries_recency');
    expect(names).not.toContain('idx_entries_published');
    expect(migrated.entries.listByFeed(1).map((e) => e.guid)).toEqual(['nodate', 'new', 'old']);
    migrated.db.close();
  });
});

describe('logs 搜尋:關鍵字裡的 % 與 _ 是字面字元', () => {
  beforeEach(() => {
    ctx.logs.append({ ts: 1, message: '進度 100% 完成' });
    ctx.logs.append({ ts: 2, message: '進度 1000 完成' });
    ctx.logs.append({ ts: 3, message: 'feed_id 對不上' });
    ctx.logs.append({ ts: 4, message: 'feedXid 對不上' });
  });

  it('搜「100%」只中含百分號的那筆', () => {
    expect(ctx.logs.query({ q: '100%' }).map((l) => l.message)).toEqual(['進度 100% 完成']);
    expect(ctx.logs.count({ q: '100%' })).toBe(1);
  });

  it('搜「feed_id」不把底線當單字元萬用字元', () => {
    expect(ctx.logs.query({ q: 'feed_id' }).map((l) => l.message)).toEqual(['feed_id 對不上']);
  });

  it('query 與 count 用同一組條件(筆數一致)', () => {
    const filter = { q: '完成', level: 'info', from: 2 };
    expect(ctx.logs.count(filter)).toBe(ctx.logs.query(filter).length);
  });
});

describe('upsertNew:回傳的 entry 用到才查', () => {
  it('inserted 正確,entry 仍拿得到整列', () => {
    const f = ctx.feeds.create({ source_url: 'https://ex.com/lazy' });
    const r1 = ctx.entries.upsertNew({ feed_id: f.id, guid: 'g1', title: 'A' });
    expect(r1.inserted).toBe(true);
    expect(r1.entry.title).toBe('A');
    expect(ctx.entries.upsertNew({ feed_id: f.id, guid: 'g1', title: 'B' }).inserted).toBe(false);
  });
});
