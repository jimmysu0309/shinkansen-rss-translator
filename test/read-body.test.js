// 回應本文讀取(read-body.js)測試(離線)。
//
// 訊號層次:
//   ✓ 大小護欄:串流本文超過上限 → 回 null 且中止下載(不把整份讀完)
//   ✓ 解碼:合法 UTF-8 不受錯誤標頭影響;Big5 / GBK 依標頭、XML 宣告、<meta charset> 解碼;認不得的編碼退回寬鬆 UTF-8
//   ✓ 接進 fetchFeed / fetchFullText:GBK 的 feed 與文章頁解得出中文
//   ✗ 不驗:沒宣告編碼的非 UTF-8 來源(不猜編碼,維持亂碼的原行為);真實網路
import { describe, it, expect } from 'vitest';
import { readBodyText, decodeBody } from '../src/pipeline/read-body.js';
import { fetchFeed } from '../src/pipeline/fetch-feed.js';
import { fetchFullText } from '../src/pipeline/full-text.js';

const BIG5_ZHONGWEN = [0xa4, 0xa4, 0xa4, 0xe5]; // 「中文」
const GBK_ZHONGWEN = [0xd6, 0xd0, 0xce, 0xc4];  // 「中文」
const ascii = (s) => [...Buffer.from(s, 'latin1')];
const resp = (bytes, contentType) => new Response(new Uint8Array(bytes), {
  headers: contentType ? { 'content-type': contentType } : {},
});

describe('readBodyText:大小護欄', () => {
  it('串流本文超過上限 → null,且讀到超過就停(不讀完整份)', async () => {
    let pulled = 0, cancelled = false;
    const body = new ReadableStream({
      pull(c) { pulled++; c.enqueue(new Uint8Array(1024)); }, // 無限串流
      cancel() { cancelled = true; },
    });
    const r = await readBodyText(new Response(body), 10 * 1024);
    expect(r).toBe(null);
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThan(20); // 上限 10 塊,多讀一兩塊就該停
  });

  it('上限內照常回字串', async () => {
    expect(await readBodyText(resp(ascii('hello')), 100)).toBe('hello');
  });

  it('沒有串流本文的假回應 → 退回 text(),仍以長度擋', async () => {
    expect(await readBodyText({ text: async () => 'abc' }, 10)).toBe('abc');
    expect(await readBodyText({ text: async () => 'x'.repeat(11) }, 10)).toBe(null);
  });
});

describe('decodeBody:編碼', () => {
  it('合法 UTF-8 → 照 UTF-8 解,不理會標頭宣告的其他編碼', () => {
    const bytes = new TextEncoder().encode('中文 café');
    const r = { headers: new Headers({ 'content-type': 'text/xml; charset=ISO-8859-1' }) };
    expect(decodeBody(bytes, r)).toBe('中文 café');
  });

  it('非 UTF-8 + 標頭宣告 Big5 → 依 Big5 解', () => {
    const r = { headers: new Headers({ 'content-type': 'text/html; charset=big5' }) };
    expect(decodeBody(new Uint8Array(BIG5_ZHONGWEN), r)).toBe('中文');
  });

  it('非 UTF-8 + XML 宣告 encoding="GBK" → 依 GBK 解', () => {
    const bytes = new Uint8Array([...ascii('<?xml version="1.0" encoding="GBK"?><t>'), ...GBK_ZHONGWEN, ...ascii('</t>')]);
    expect(decodeBody(bytes, {})).toContain('<t>中文</t>');
  });

  it('非 UTF-8 + <meta charset=gb2312> → 依宣告解', () => {
    const bytes = new Uint8Array([...ascii('<html><head><meta charset="gb2312"></head><p>'), ...GBK_ZHONGWEN, ...ascii('</p>')]);
    expect(decodeBody(bytes, {})).toContain('<p>中文</p>');
  });

  it('宣告的編碼認不得 / 沒宣告 → 退回寬鬆 UTF-8(不丟錯)', () => {
    const r = { headers: new Headers({ 'content-type': 'text/html; charset=no-such-charset' }) };
    expect(() => decodeBody(new Uint8Array(GBK_ZHONGWEN), r)).not.toThrow();
    expect(decodeBody(new Uint8Array(GBK_ZHONGWEN), {})).toContain('\uFFFD');
  });
});

describe('接進抓取層', () => {
  it('fetchFeed:GBK 編碼的 RSS → 標題解成中文', async () => {
    const xml = [
      ...ascii('<?xml version="1.0" encoding="GBK"?><rss version="2.0"><channel><title>'), ...GBK_ZHONGWEN,
      ...ascii('</title><item><title>A</title><link>https://ex.com/a</link><guid>g1</guid></item></channel></rss>'),
    ];
    const r = await fetchFeed('https://ex.com/f', { fetchImpl: async () => resp(xml, 'text/xml') });
    expect(r.title).toBe('中文');
    expect(r.items).toHaveLength(1);
  });

  it('fetchFullText:標頭宣告 GBK 的文章頁 → 正文解成中文', async () => {
    const para = Array.from({ length: 60 }, () => GBK_ZHONGWEN).flat(); // 夠長才過 Readability 門檻
    const html = [
      ...ascii('<html><head><title>T</title></head><body><article><h1>T</h1><p>'), ...para, ...ascii('。</p><p>'),
      ...para, ...ascii('。</p><p>'), ...para, ...ascii('。</p></article></body></html>'),
    ];
    const out = await fetchFullText('https://ex.com/a', { fetchImpl: async () => resp(html, 'text/html; charset=GBK') });
    expect(out).toContain('中文中文');
    expect(out).not.toContain('\uFFFD');
  });
});
