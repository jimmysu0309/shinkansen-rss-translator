// fetch-feed.js — 抓取並解析 RSS/Atom feed,支援 conditional GET(etag / last-modified)。
//
// parseFeedXml(xml) 是純函式(可離線測);fetchFeed(url, opts) 加上網路與 304 處理。
//
// 訊號層次:
//   ✓ parseFeedXml:把各種 feed 格式正規化成統一 item 形狀(guid/title/url/author/contentHtml/published_at/categories)
//   ✓ 文章沒署名時退用 Atom 頻道層 <author><name>(RSS 頻道的 webMaster / managingEditor 不退用)
//   ✓ 「連結文」(Atom alternate 指外站、related 指本站,如 Daring Fireball)→ url 用本站永久連結,外站連結前置到內文
//   ✓ fetchFeed:304 Not Modified → 不重抓;回傳新的 etag/last-modified
//   ✗ 不驗:真實網路(整合/部署階段驗);單元測試用注入的 fetch

import Parser from 'rss-parser';
import { USER_AGENT } from '../version.js';
import { readBodyText } from './read-body.js';

// 回應大小上限:壞掉/惡意來源回超大內容不能吃爆記憶體(與 full-text 的 MAX_HTML_BYTES 同款護欄;
// feed 常帶 content:encoded 全文,上限放寬到 10MB)
const MAX_XML_BYTES = 10 * 1024 * 1024;

const parser = new Parser({
  // 讓 content:encoded(全文)與 Media RSS 的圖片欄位可取用
  customFields: {
    // Atom 頻道層 <author>:文章沒署名時的保底(見 pickFeedAuthor)
    feed: [['author', 'feedAuthor']],
    item: [
      ['content:encoded', 'contentEncoded'],
      ['media:content', 'mediaContent', { keepArray: true }],
      ['media:thumbnail', 'mediaThumbnail', { keepArray: true }],
      // rss-parser 只解 RSS 的 <category>,Atom 的 <category term="…"/> 不解 → 自己撈
      ['category', 'categoryRaw', { keepArray: true }],
      // Atom 的全部 <link>(rss-parser 只留 alternate 那條到 item.link)→ 給 pickLinked 找 rel="related"
      ['link', 'linksRaw', { keepArray: true }],
    ],
  },
});

function pickContentHtml(item) {
  // 優先全文,退而求其次摘要
  return item.contentEncoded || item['content:encoded'] || item.content || item.summary || item.contentSnippet || '';
}

function toEpoch(item) {
  const s = item.isoDate || item.pubDate;
  if (!s) return null;
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : t;
}

function pickAuthor(item) {
  // rss-parser 的欄位形狀:RSS dc:creator → item.creator(人名);
  // RSS <author> → 兩者皆有(email 格式);Atom <author><name> → 只有 item.author。
  // 優先 creator(人名),退 author;非字串(多作者物件等罕見形狀)不猜,回 null。
  const v = item.creator || item.author;
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

// 頻道層作者:文章自己沒署名時的保底(2026-12-09 起)。直接訂閱來源時,Miniflux 會自己退用
// 頻道作者;經過本服務轉一手後頻道作者不見,沒署名的文章作者欄就變空白(晚點的長報導常沒署名)。
// 只認 Atom 的 <author><name>…</name></author>(解出來是物件)。RSS 2.0 頻道層沒有作者欄,
// 只有 webMaster / managingEditor 這類信箱(RSSHub 的是 contact@rsshub.app),拿來當作者是錯的,
// 所以字串形狀一律不收。
//   ※ 已入庫且作者為空的舊文章,來源 feed 還列著的話重抓時會由 backfillAuthor 補上,不必重翻。
function pickFeedAuthor(feed) {
  const a = feed && feed.feedAuthor;
  if (!a || typeof a !== 'object') return null;
  const n = Array.isArray(a.name) ? a.name[0] : a.name;
  return typeof n === 'string' && n.trim() ? n.trim() : null;
}

// 封面圖:很多來源(The Atlantic、多數 WordPress 站)把封面掛在文章本體「外面」的
// media:content / media:thumbnail / enclosure,內文本身一張圖都沒有。不撈進來的話
// 下游(Miniflux / Readwise)就是全篇無圖 —— 這是本欄位存在的唯一理由。
const IMAGE_EXT = /\.(jpe?g|png|gif|webp|avif)(\?|#|$)/i;

function isImageUrl(url, type, medium) {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return false;
  if (typeof medium === 'string' && medium.toLowerCase() === 'image') return true;
  if (typeof type === 'string' && type.toLowerCase().startsWith('image/')) return true;
  // 沒宣告型別的(Atlantic 的 media:content 就沒有)只能看副檔名
  return !type && !medium ? IMAGE_EXT.test(url) : false;
}

function pickImage(item) {
  // rss-parser 把未知標籤的屬性放進 `$`;keepArray 讓多張圖時拿得到全部(取第一張)。
  const candidates = [];
  if (item.enclosure) candidates.push(item.enclosure);
  for (const key of ['mediaContent', 'mediaThumbnail']) {
    const v = item[key];
    if (Array.isArray(v)) candidates.push(...v);
    else if (v) candidates.push(v);
  }
  for (const c of candidates) {
    const a = (c && c.$) || c || {};
    const url = a.url || a.href;
    if (isImageUrl(url, a.type, a.medium)) return url;
  }
  return null;
}

// 分類:RSS <category>文字</category>(可能帶 domain 屬性 → {_: 文字})、
// Atom <category term="…"/>(→ {$: {term}})。統一成字串陣列,供 feeds.exclude_categories 比對。
function pickCategories(item) {
  const raw = [];
  for (const v of [item.categories, item.categoryRaw]) {
    if (Array.isArray(v)) raw.push(...v);
    else if (v) raw.push(v);
  }
  const out = [];
  for (const c of raw) {
    const s = typeof c === 'string' ? c : (c && (c.$?.term ?? c.$?.label ?? c._));
    if (typeof s === 'string' && s.trim() && !out.includes(s.trim())) out.push(s.trim());
  }
  return out;
}

// 「連結文」(linked list):Daring Fireball 這類站的短評,Atom 把被評論的外站網址放在
// rel="alternate"(→ item.link),自己的永久連結放在 rel="related"。照原樣用 item.link 的話,
// 下游(Miniflux / JReader)的來源網域全變成 nytimes.com 之類,開原文也開不到作者那篇。
// 判斷條件刻意收窄:related 跟 feed 自己的網站同網域、alternate 不同網域,才換;
// 外站網址不丟,前置成內文第一段(很多連結文的內文本身不含那條連結,標題才是)。
//   2026-12-02 起;已入庫的舊文章不追溯(入庫時決定 url)。
function hostOf(u) {
  try { return new URL(u).hostname.replace(/^www\./i, '').toLowerCase(); } catch { return null; }
}

function escAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

function pickLinked(item, siteHost) {
  const alt = item.link;
  if (!siteHost || typeof alt !== 'string' || hostOf(alt) === siteHost) return null;
  const links = Array.isArray(item.linksRaw) ? item.linksRaw : [];
  for (const l of links) {
    const a = l && l.$;
    if (a && a.rel === 'related' && typeof a.href === 'string' && hostOf(a.href) === siteHost) {
      return { url: a.href, external: alt };
    }
  }
  return null;
}

export function linkedPrefix(external) {
  return `<p><a href="${escAttr(external)}">${escAttr(hostOf(external) || external)} ↗</a></p>\n`;
}

function normalizeItem(item, siteHost, feedAuthor = null) {
  const linked = pickLinked(item, siteHost);
  const content = pickContentHtml(item);
  return {
    guid: item.guid || item.id || item.link || null,
    title: item.title || '',
    url: linked ? linked.url : (item.link || null),
    author: pickAuthor(item) || feedAuthor,
    contentHtml: linked ? linkedPrefix(linked.external) + content : content,
    image_url: pickImage(item),
    published_at: toEpoch(item),
    categories: pickCategories(item),
  };
}

/** 純函式:解析 feed XML 字串 → { title, items[] } */
export async function parseFeedXml(xml) {
  const feed = await parser.parseString(xml);
  const feedAuthor = pickFeedAuthor(feed);
  return {
    title: feed.title || '',
    items: (feed.items || []).map((it) => normalizeItem(it, hostOf(feed.link), feedAuthor)),
  };
}

/**
 * 抓取 feed,支援 conditional GET。
 * XML 解析失敗(上游偶發截斷回應,如 Daring Fireball 的「Unclosed root tag」)視為
 * 暫時性故障,隔幾秒重抓一次;HTTP 錯誤與網路逾時不重試(避免掛掉的來源讓每輪多等一倍)。
 * @param {string} url
 * @param {{etag?, lastModified?, fetchImpl?, timeoutMs?, parseRetryDelayMs?}} [opts] fetchImpl 供測試注入
 * @returns {Promise<{notModified:boolean, title?, items, etag, lastModified}>}
 */
export async function fetchFeed(url, opts = {}) {
  const doFetch = opts.fetchImpl || fetch;
  const headers = { 'user-agent': USER_AGENT };
  if (opts.etag) headers['if-none-match'] = opts.etag;
  if (opts.lastModified) headers['if-modified-since'] = opts.lastModified;

  const attempt = async () => {
    // timeout:掛掉的來源不能卡住整條管線(undici 預設 headers timeout 長達 5 分鐘)
    const resp = await doFetch(url, { headers, signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000) });
    if (resp.status === 304) {
      return { notModified: true, items: [], etag: opts.etag || null, lastModified: opts.lastModified || null };
    }
    if (!resp.ok) throw new Error(`抓取 ${url} 失敗:HTTP ${resp.status}`);

    const declared = Number(resp.headers.get('content-length'));
    if (declared > MAX_XML_BYTES) throw new Error(`抓取 ${url} 失敗:回應過大(${declared} bytes)`);
    // 沒宣告 content-length 的邊讀邊擋(超過上限即中止下載);非 UTF-8 編碼依宣告解碼 —— 見 read-body.js
    const xml = await readBodyText(resp, MAX_XML_BYTES);
    if (xml === null) throw new Error(`抓取 ${url} 失敗:回應過大(超過 ${MAX_XML_BYTES} bytes)`);
    let parsed;
    try {
      parsed = await parseFeedXml(xml);
    } catch (err) {
      err.isParseError = true; // 標記給外層判斷是否重試
      throw err;
    }
    return {
      notModified: false,
      title: parsed.title,
      items: parsed.items,
      etag: resp.headers.get('etag') || null,
      lastModified: resp.headers.get('last-modified') || null,
    };
  };

  try {
    return await attempt();
  } catch (err) {
    if (!err.isParseError) throw err;
    await new Promise((r) => setTimeout(r, opts.parseRetryDelayMs ?? 3000));
    return attempt(); // 第二次再失敗就往外拋(交由上層記 log / last_error)
  }
}
