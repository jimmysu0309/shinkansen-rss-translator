// 預覽翻譯(只先翻開頭)與補翻全文的測試(離線,翻譯一律用注入的 fake)。
//
// 訊號層次:
//   ✓ 切段器:預覽切點(字元數累計、延伸到清單邊界)、只回填前 k 段、標記位置、段數不變量
//   ✓ translateEntry:previewChars 只送翻開頭;短文整篇翻;Google 引擎不做預覽
//   ✓ translateRemainder:只送翻剩下的段落、跟先前的譯文接成整篇;原文換過 → PREVIEW_STALE
//   ✓ processFeed:preview_chars 的 feed 存下 preview_segments
//   ✓ 補翻(requestCompletion):狀態機、同篇不重複翻、記帳、失敗可重試、預算 / 金鑰擋下
//   ✓ web API:/api/entries/complete、preview_chars 驗證、RSS 輸出列出剛補翻的舊文章
//   ✗ 不驗:真實 Gemini 的譯文品質;Miniflux 抓到新內容後的畫面(部署後在真站驗)
import { describe, it, expect, beforeEach } from 'vitest';
import { segmentHtml } from '../src/pipeline/html-segmenter.js';
import {
  translateEntry, translateRemainder, PREVIEW_MARKER_TEXT, PREVIEW_MARKER_HTML,
} from '../src/pipeline/translate-entry.js';
import { processFeed } from '../src/pipeline/run.js';
import { requestCompletion, waitForCompletion, isPartial } from '../src/pipeline/complete-entry.js';
import { buildServer } from '../src/web/server.js';
import { createDb } from '../src/db/index.js';

// 假翻譯:每段前面加「譯」,並記下每次送翻的內容
function fakeTranslator() {
  const calls = [];
  const fn = async (texts) => {
    calls.push(texts.slice());
    return {
      translations: texts.map((t) => `譯${t}`),
      usage: { inputTokens: texts.length * 10, outputTokens: texts.length * 5, cachedTokens: 0 },
      hadMismatch: false,
    };
  };
  fn.calls = calls;
  return fn;
}

const para = (n, len = 100) => `<p>${`P${n} `.padEnd(len, 'x')}</p>`;
// 10 段、每段 100 字元
const LONG = Array.from({ length: 10 }, (_, i) => para(i)).join('');

describe('切段器:預覽切點', () => {
  it('累計字元數達標就停;不足一段也算一段', () => {
    const seg = segmentHtml(LONG);
    expect(seg.charCounts).toHaveLength(10);
    expect(seg.previewCount(250)).toBe(3); // 100+100+100 ≥ 250
    expect(seg.previewCount(1)).toBe(1);
    expect(seg.previewCount(99999)).toBe(10); // 比全文長 → 整篇
  });

  it('切點落在清單中間 → 延伸到整個清單結束', () => {
    const html = `${para(0)}<ul><li>${'a'.repeat(50)}</li><li>${'b'.repeat(50)}</li><li>${'c'.repeat(50)}</li></ul>${para(1)}${para(2)}`;
    const seg = segmentHtml(html);
    expect(seg.previewCount(120)).toBe(4); // 第 1 段 + 清單 3 項
  });

  it('包在 div / article 裡的段落不會被當成同一塊(否則整篇都被延伸進來)', () => {
    const seg = segmentHtml(`<article><div>${LONG}</div></article>`);
    expect(seg.previewCount(250)).toBe(3);
  });

  it('只回填前 k 段:後面的段落原封不動,標記插在第 k 段之後', () => {
    const seg = segmentHtml(LONG);
    const out = seg.reassemble(['一', '二', '三'], { count: 3, markerHtml: PREVIEW_MARKER_HTML });
    expect(out.startsWith('<p>一</p><p>二</p><p>三</p><hr><p><em>' + PREVIEW_MARKER_TEXT)).toBe(true);
    expect(out).toContain(para(3)); // 未翻段落保留原文
    expect(out.endsWith(para(9))).toBe(true);
    expect(out.match(/<hr>/g)).toHaveLength(1);
  });

  it('標記不會插進清單裡面', () => {
    const html = `${para(0)}<ul><li>${'a'.repeat(50)}</li><li>${'b'.repeat(50)}</li></ul>${para(1)}`;
    const seg = segmentHtml(html);
    const k = seg.previewCount(120);
    const out = seg.reassemble(seg.texts.slice(0, k).map(() => '譯'), { count: k, markerHtml: PREVIEW_MARKER_HTML });
    expect(out).toContain('</ul><hr><p><em>');
  });

  it('段數不變量:預覽時譯文段數必須等於 count', () => {
    const seg = segmentHtml(LONG);
    expect(() => seg.reassemble(['一', '二'], { count: 3 })).toThrow(/段數不符/);
    expect(() => seg.reassemble([], { count: 11 })).toThrow(/不合法/);
  });

  it('直接放在 body 的文字(run 單位)當切點也插得進標記', () => {
    const html = `${'intro '.repeat(30)}<br><br>${LONG}`;
    const seg = segmentHtml(html);
    const out = seg.reassemble(['開場'], { count: 1, markerHtml: PREVIEW_MARKER_HTML });
    expect(out.indexOf('開場')).toBeLessThan(out.indexOf(PREVIEW_MARKER_TEXT));
    expect(out).toContain(para(0));
  });
});

describe('translateEntry:預覽翻譯', () => {
  it('只送翻標題 + 開頭幾段;其餘保留原文並附標記;回傳已翻段落', async () => {
    const t = fakeTranslator();
    const r = await translateEntry({ title: 'Title', contentHtml: LONG }, { previewChars: 250, _translate: t });
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0]).toHaveLength(4); // 標題 + 3 段
    expect(r.titleTranslated).toBe('譯Title');
    expect(r.previewSegments).toHaveLength(3);
    expect(r.contentTranslated).toContain(PREVIEW_MARKER_TEXT);
    expect(r.contentTranslated).toContain(para(5));
  });

  it('短文(總字元 ≤ 預覽長度 × 2.5)整篇翻,不留標記', async () => {
    const t = fakeTranslator();
    const r = await translateEntry({ title: 'T', contentHtml: LONG }, { previewChars: 400, _translate: t });
    expect(t.calls[0]).toHaveLength(11);
    expect(r.previewSegments).toBeNull();
    expect(r.contentTranslated).not.toContain(PREVIEW_MARKER_TEXT);
  });

  it('沒設 previewChars / Google 引擎 → 整篇翻', async () => {
    const t = fakeTranslator();
    const a = await translateEntry({ title: 'T', contentHtml: LONG }, { _translate: t });
    expect(a.previewSegments).toBeNull();
    const b = await translateEntry({ title: 'T', contentHtml: LONG }, { previewChars: 250, engine: 'google', _translate: t });
    expect(b.previewSegments).toBeNull();
    expect(b.contentTranslated).not.toContain(PREVIEW_MARKER_TEXT);
  });
});

describe('translateRemainder:補翻剩下的段落', () => {
  it('只送翻未翻段落;結果等同整篇翻、沒有標記', async () => {
    const t = fakeTranslator();
    const p = await translateEntry({ title: 'T', contentHtml: LONG }, { previewChars: 250, _translate: t });
    const r = await translateRemainder({ contentHtml: LONG, previewSegments: p.previewSegments }, { _translate: t });
    expect(t.calls[1]).toHaveLength(7); // 10 − 3,不含標題
    const whole = await translateEntry({ title: 'T', contentHtml: LONG }, { _translate: fakeTranslator() });
    expect(r.contentTranslated).toBe(whole.contentTranslated);
    expect(r.contentTranslated).not.toContain(PREVIEW_MARKER_TEXT);
  });

  it('存下來的段數比現在原文還多 → PREVIEW_STALE', async () => {
    await expect(translateRemainder(
      { contentHtml: '<p>only one</p>', previewSegments: ['一', '二', '三'] }, { _translate: fakeTranslator() },
    )).rejects.toMatchObject({ code: 'PREVIEW_STALE' });
  });
});

// ── 以下用真的 DB(:memory:)──
function setup({ previewChars = 250 } = {}) {
  const ctx = createDb(':memory:');
  const feed = ctx.feeds.create({ source_url: 'https://ex.com/feed', title: 'F', preview_chars: previewChars });
  const t = fakeTranslator();
  const deps = {
    apiKey: 'k',
    fetchFeed: async () => ({
      notModified: false, title: 'F', etag: null, lastModified: null,
      items: [{ guid: 'g1', title: 'Hello', url: 'https://ex.com/1', contentHtml: LONG, published_at: 1 }],
    }),
    // 走真的 translateEntry / translateRemainder,只把最底層的翻譯換成 fake
    translateEntry: (e, opts) => translateEntry(e, { ...opts, _translate: t }),
    translateRemainder: (e, opts) => translateRemainder(e, { ...opts, _translate: t }),
  };
  return { ctx, feed, t, deps };
}

describe('processFeed:預覽翻譯的 feed', () => {
  it('只翻開頭並存下 preview_segments;沒開預覽的 feed 不存', async () => {
    const { ctx, feed, t, deps } = setup();
    await processFeed(ctx, feed, deps);
    const e = ctx.entries.getByGuid(feed.id, 'g1');
    expect(e.translation_status).toBe('done');
    expect(JSON.parse(e.preview_segments)).toHaveLength(3);
    expect(isPartial(e)).toBe(true);
    expect(t.calls[0]).toHaveLength(4);

    const off = setup({ previewChars: null });
    await processFeed(off.ctx, off.feed, off.deps);
    expect(off.ctx.entries.getByGuid(off.feed.id, 'g1').preview_segments).toBeNull();
  });
});

describe('補翻全文(requestCompletion)', () => {
  let ctx, feed, t, deps, entry;
  beforeEach(async () => {
    ({ ctx, feed, t, deps } = setup());
    await processFeed(ctx, feed, deps);
    entry = ctx.entries.getByGuid(feed.id, 'g1');
  });

  it('啟動 → translating;重複要求不重複翻;完成後 full、清掉預覽紀錄、token 累加、記帳', async () => {
    expect(requestCompletion(ctx, feed, entry, deps)).toEqual({ status: 'translating' });
    expect(requestCompletion(ctx, feed, entry, deps)).toEqual({ status: 'translating' });
    await waitForCompletion(ctx, entry.id);
    expect(t.calls).toHaveLength(2); // 預覽 1 次 + 補翻 1 次
    const done = ctx.entries.get(entry.id);
    expect(done.preview_segments).toBeNull();
    expect(done.completed_at).toBeGreaterThan(0);
    expect(done.content_translated).not.toContain(PREVIEW_MARKER_TEXT);
    expect(done.content_translated).toContain('譯P9');
    expect(done.tokens_in).toBe(40 + 70);
    expect(ctx.usage.getStats({ from: 0 }).input_tokens).toBe(110);
    expect(requestCompletion(ctx, feed, done, deps)).toEqual({ status: 'full' });
  });

  it('翻譯失敗 → 回報一次 error,文章仍是預覽,再要求一次會重試', async () => {
    let fail = true;
    const d = { ...deps, translateRemainder: async (e, o) => { if (fail) throw new Error('boom'); return deps.translateRemainder(e, o); } };
    requestCompletion(ctx, feed, entry, d);
    await waitForCompletion(ctx, entry.id);
    expect(requestCompletion(ctx, feed, entry, d)).toEqual({ status: 'error', error: 'boom' });
    expect(isPartial(ctx.entries.get(entry.id))).toBe(true);
    fail = false;
    expect(requestCompletion(ctx, feed, entry, d).status).toBe('translating');
    await waitForCompletion(ctx, entry.id);
    expect(isPartial(ctx.entries.get(entry.id))).toBe(false);
  });

  it('原文在預覽之後變短(PREVIEW_STALE)→ 改整篇重翻', async () => {
    ctx.entries.updateContent(entry.id, '<p>short one</p>');
    requestCompletion(ctx, feed, ctx.entries.get(entry.id), deps);
    await waitForCompletion(ctx, entry.id);
    const done = ctx.entries.get(entry.id);
    expect(done.preview_segments).toBeNull();
    expect(done.content_translated).toBe('<p>譯short one</p>');
  });

  it('每日 token 預算用完 / 待翻中的文章 → unavailable,不啟動翻譯', async () => {
    ctx.settings.set('dailyTokenBudget', 1);
    expect(requestCompletion(ctx, feed, entry, deps).status).toBe('unavailable');
    ctx.settings.set('dailyTokenBudget', 0);
    ctx.entries.resetToPending(entry.id);
    expect(requestCompletion(ctx, feed, ctx.entries.get(entry.id), deps).status).toBe('unavailable');
    expect(t.calls).toHaveLength(1);
  });

  it('翻譯途中文章被重設成待翻 → 譯文不寫入', async () => {
    requestCompletion(ctx, feed, entry, deps);
    ctx.entries.resetToPending(entry.id);
    await waitForCompletion(ctx, entry.id);
    expect(ctx.entries.get(entry.id).translation_status).toBe('pending');
    expect(ctx.entries.get(entry.id).completed_at).toBeNull();
  });

  it('重新翻譯(markDone)會清掉 completed_at 與舊的預覽紀錄', async () => {
    requestCompletion(ctx, feed, entry, deps);
    await waitForCompletion(ctx, entry.id);
    ctx.entries.markDone(entry.id, { titleTranslated: 't', contentTranslated: 'c' });
    const e = ctx.entries.get(entry.id);
    expect(e.completed_at).toBeNull();
    expect(e.preview_segments).toBeNull();
  });
});

describe('web API:預覽翻譯', () => {
  let ctx, feed, deps, app;
  const complete = (payload) => app.inject({ method: 'POST', url: '/api/entries/complete', payload });
  beforeEach(async () => {
    ({ ctx, feed, deps } = setup());
    app = buildServer(ctx, { apiKey: 'k', processDeps: deps });
    await processFeed(ctx, feed, deps);
  });

  it('/api/entries/complete:用網址指定文章;translating → full 並附整篇譯文', async () => {
    const r1 = await complete({ feedId: feed.id, url: 'https://ex.com/1' });
    expect(r1.json()).toEqual({ status: 'translating' });
    await waitForCompletion(ctx, ctx.entries.getByGuid(feed.id, 'g1').id);
    const r2 = (await complete({ feedId: feed.id, guid: 'g1' })).json();
    expect(r2.status).toBe('full');
    expect(r2.title).toBe('譯Hello');
    expect(r2.content).toContain('譯P9');
    expect(r2.content).not.toContain(PREVIEW_MARKER_TEXT);
  });

  it('/api/entries/complete:可用 guid 的 SHA-256、或少了追蹤參數的網址指定文章', async () => {
    const { createHash } = await import('node:crypto');
    const hash = createHash('sha256').update('g1').digest('hex');
    expect((await complete({ feedId: feed.id, hash })).json().status).toBe('translating');
    ctx.entries.upsertNew({ feed_id: feed.id, guid: 'g2', url: 'https://ex.com/a_b/?utm_source=feed', title: 'x', content_html: '<p>x</p>' }, 5);
    expect(ctx.entries.getByUrl(feed.id, 'https://ex.com/a_b/').guid).toBe('g2');
    expect(ctx.entries.getByUrl(feed.id, 'https://ex.com/aXb/')).toBeUndefined(); // _ 不是萬用字元
    expect(ctx.entries.getByUrl(feed.id, 'https://ex.com/a_b')).toBeUndefined();  // 只容許差在 query,不做前綴比對
  });

  it('/api/entries/complete:feed 或文章不存在 → 404', async () => {
    expect((await complete({ feedId: 999, url: 'x' })).statusCode).toBe(404);
    expect((await complete({ feedId: feed.id, url: 'https://ex.com/nope' })).statusCode).toBe(404);
    expect((await complete({ feedId: feed.id })).statusCode).toBe(404);
  });

  it('RSS 輸出:補翻過的文章就算排到最新 N 篇之外也列出來;沒補翻的不列', async () => {
    const eid = ctx.entries.getByGuid(feed.id, 'g1').id;
    ctx.entries.upsertNew({ feed_id: feed.id, guid: 'new1', url: 'https://ex.com/n1', title: 'N1', content_html: '<p>n</p>', published_at: 99 }, 5);
    const rss = async () => (await app.inject({ method: 'GET', url: `/rss/${feed.id}?limit=1` })).body;
    expect(await rss()).not.toContain('https://ex.com/1');
    await complete({ feedId: feed.id, guid: 'g1' });
    await waitForCompletion(ctx, eid);
    const xml = await rss();
    expect(xml).toContain('https://ex.com/1');
    expect(xml).toContain('https://ex.com/n1');
    expect(xml).toContain('譯P9');
  });

  it('preview_chars:POST / PATCH 可設定;空白與 0 = 關閉(null);非法值 400', async () => {
    const patch = (v) => app.inject({ method: 'PATCH', url: `/api/feeds/${feed.id}`, payload: { preview_chars: v } });
    expect((await patch(1200)).json().preview_chars).toBe(1200);
    expect((await patch(0)).json().preview_chars).toBeNull();
    expect((await patch('')).json().preview_chars).toBeNull();
    expect((await patch(50)).statusCode).toBe(400);
    expect((await patch('abc')).statusCode).toBe(400);
    const created = await app.inject({ method: 'POST', url: '/api/feeds', payload: { source_url: 'https://ex.com/f2', preview_chars: 800 } });
    expect(created.json().preview_chars).toBe(800);
  });

  it('備份匯出 / 匯入帶 preview_chars', async () => {
    const exp = (await app.inject({ method: 'GET', url: '/api/backup/export' })).json();
    expect(exp.feeds[0].preview_chars).toBe(250);
    exp.feeds[0].preview_chars = 1500;
    await app.inject({ method: 'POST', url: '/api/backup/import', payload: exp });
    expect(ctx.feeds.get(feed.id).preview_chars).toBe(1500);
  });
});
