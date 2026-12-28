// translate-entry.js — 翻譯單篇文章(標題 + 內文)。
//
// 把標題與內文所有段落「合成一批」送翻(省 API 往返、共用 implicit cache),
// 回來再拆分。內文走 html-segmenter,結構/圖片/連結保留。
//
// 訊號層次:
//   ✓ 標題與內文一批翻完;段數進出相等(靠 segmenter 的不變量)
//   ✓ 回傳 usage 供上層記帳(單一資料源)
//   ✓ 預覽翻譯:只翻開頭幾段、其餘保留原文並插入標記;回傳已翻段落供日後補翻全文(translateRemainder)
//   ✗ 不驗:全文抓取(readability)—— 見 full-text(Phase 3b)

import { segmentHtml } from './html-segmenter.js';
import { translateTexts, getOpenccConvert } from '../engine.js';
import { openccHtml } from './opencc-html.js';

const EMPTY_USAGE = { inputTokens: 0, outputTokens: 0, cachedTokens: 0 };

/**
 * @param {{title?:string, contentHtml?:string}} entry
 * @param {object} opts 見 engine.buildGeminiSettings(需 apiKey)
 * @param {function} [opts._translate] 注入用(測試);預設 translateTexts
 * @param {number} [opts.previewChars] 預覽翻譯字元數;> 0 時只翻開頭(見下方 previewCountFor)
 * @returns {Promise<{titleTranslated, contentTranslated, usage, hadMismatch, previewSegments}>}
 */
export async function translateEntry(entry, opts = {}) {
  const translate = opts._translate || translateTexts;
  const title = entry.title || '';
  const hasTitle = !!title.trim();

  // OpenCC:本機確定性轉換,不走送翻批次(也不吃 _translate 注入)。
  // 內文整份 HTML 直轉字典(涵蓋 code/alt 屬性/JSON-LD,對齊被取代的 opencc proxy 整份 XML 直轉;
  // 切段反而會漏掉 SKIP_TAGS 與屬性文字),標點後處理只動文字段落 —— 理由見 opencc-html.js。
  if (opts.engine === 'opencc') {
    const titleTranslated = hasTitle ? getOpenccConvert()(title) : (entry.title ?? null);
    const contentTranslated = entry.contentHtml ? openccHtml(entry.contentHtml) : (entry.contentHtml ?? null);
    const chars = (hasTitle ? title.length : 0) + (entry.contentHtml ? entry.contentHtml.length : 0);
    return { titleTranslated, contentTranslated, usage: { ...EMPTY_USAGE, chars }, hadMismatch: false };
  }

  // Google 翻譯是純文字 MT,不吃 ⟦⟧ 佔位符 → 用 textnode 模式;Gemini 用 block+佔位符。
  const mode = opts.engine === 'google' ? 'textnode' : 'placeholder';
  const seg = segmentHtml(entry.contentHtml || '', { mode });
  const { texts, reassemble } = seg;
  // 預覽翻譯(opts.previewChars > 0,只有 placeholder 模式支援):只翻開頭 count 段。
  // 文章不夠長(總字元 ≤ previewChars × PREVIEW_FULL_RATIO)就整篇翻:只省一點點卻要多按一次不划算。
  const count = previewCountFor(seg, opts.previewChars, mode);
  const isPreview = count < texts.length;
  const body = isPreview ? texts.slice(0, count) : texts;
  const batch = hasTitle ? [title, ...body] : body;

  if (batch.length === 0) {
    // 沒東西可翻(空標題 + 空內文)
    return {
      titleTranslated: entry.title ?? null,
      contentTranslated: entry.contentHtml ?? null,
      usage: { ...EMPTY_USAGE },
      hadMismatch: false,
      previewSegments: null,
    };
  }

  const { translations, usage, hadMismatch } = await translate(batch, opts);

  let titleTranslated = entry.title ?? null;
  let bodyTranslations = translations;
  if (hasTitle) {
    titleTranslated = translations[0];
    bodyTranslations = translations.slice(1);
  }
  const contentTranslated = isPreview
    ? reassemble(bodyTranslations, { count, markerHtml: PREVIEW_MARKER_HTML })
    : reassemble(bodyTranslations);

  // previewSegments:預覽翻譯已翻好的那幾段譯文(原樣存起來,補翻全文時直接接上,不重翻);整篇翻 = null
  return { titleTranslated, contentTranslated, usage, hadMismatch, previewSegments: isPreview ? bodyTranslations : null };
}

// 「以下尚未翻譯」標記。下游靠 PREVIEW_MARKER_TEXT 這串字認「這篇只翻了開頭」
// (Miniflux 自訂 JS 換成「翻譯全文」按鈕、readwise-pusher 儲存前先補翻)—— 這串字是跨專案的約定,
// 改字要同步改 RSS 專案的 docs/miniflux-custom.js 與 readwise-pusher/app.py。
// 只用 <hr> / <p> / <em>:Miniflux 的 HTML 清理會留下這三種標籤,自訂屬性會被清掉,所以不靠屬性。
export const PREVIEW_MARKER_TEXT = '以下尚未翻譯（Shinkansen 預覽翻譯）';
export const PREVIEW_MARKER_HTML = `<hr><p><em>${PREVIEW_MARKER_TEXT}</em></p>`;
// 總字元數在 previewChars 的幾倍以內就整篇翻
export const PREVIEW_FULL_RATIO = 2.5;

function previewCountFor(seg, previewChars, mode) {
  const total = seg.texts.length;
  const n = Number(previewChars);
  if (mode !== 'placeholder' || !Number.isFinite(n) || n <= 0) return total;
  const totalChars = seg.charCounts.reduce((a, b) => a + b, 0);
  if (totalChars <= n * PREVIEW_FULL_RATIO) return total;
  return seg.previewCount(n);
}

/**
 * 補翻全文:預覽翻譯過的文章,只把還沒翻的段落送翻,跟先前存下來的開頭譯文接成整篇。
 *
 * @param {{contentHtml:string, previewSegments:string[]}} entry contentHtml = 原文;previewSegments = 預覽時翻好的開頭幾段
 * @param {object} opts 同 translateEntry(不看 previewChars)
 * @returns {Promise<{contentTranslated:string, usage:object, hadMismatch:boolean}>}
 *
 * 訊號層次:
 *   ✓ 只送翻剩下的段落;回填時「先前的 + 這次的」段數必須等於總段數(同一道防漏譯不變量)
 *   ✓ 存下來的段數比現在切出來的還多(原文在預覽之後被換過)→ 丟錯,由上層改走整篇重翻
 *   ✗ 不驗:標題(預覽時已翻好,不重翻)
 */
export async function translateRemainder(entry, opts = {}) {
  const translate = opts._translate || translateTexts;
  const prev = entry.previewSegments;
  if (!Array.isArray(prev)) throw new Error('translateRemainder: 這篇沒有預覽翻譯紀錄');
  const { texts, reassemble } = segmentHtml(entry.contentHtml || '', { mode: 'placeholder' });
  if (prev.length > texts.length) {
    const err = new Error(`預覽段數(${prev.length})超過目前原文段數(${texts.length}),原文可能已更新`);
    err.code = 'PREVIEW_STALE';
    throw err;
  }
  const rest = texts.slice(prev.length);
  if (rest.length === 0) {
    return { contentTranslated: reassemble(prev), usage: { ...EMPTY_USAGE }, hadMismatch: false };
  }
  const { translations, usage, hadMismatch } = await translate(rest, opts);
  return { contentTranslated: reassemble([...prev, ...translations]), usage, hadMismatch };
}
