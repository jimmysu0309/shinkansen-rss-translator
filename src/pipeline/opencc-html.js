// opencc-html.js — OpenCC 簡轉繁套用到整份文章 HTML。
//
// 兩道:
//   1. 整份 HTML 直轉「字典 + 台灣字形偏好」(getZhDictConvert):逐字元映射、不碰 ASCII / tag,
//      涵蓋 code / alt 屬性 / JSON-LD —— 對齊被取代的 opencc proxy(整份 XML 直轉)行為。
//   2. 中文語境標點(convertCjkPunct)只套在「可翻譯文字段落」:先用 html-segmenter 的
//      placeholder 模式切段(與 Gemini 送翻同一套段落 = 上游 content script 送 convertZhBatch 的粒度),
//      逐段轉標點,只回填有變動的段落(keepUnchanged)。
//      為什麼不整份直轉:convertCjkPunct 只看「括號內或前面有沒有漢字」,會把
//      href="…/wiki/苹果_(公司)" 這類網址、<code>foo(中文)</code> 程式碼裡的括號轉成全形,
//      連結 / 程式碼就壞了。切段後屬性值不在文字裡、code/pre 走 SKIP_TAGS 不送段,天然避開。
//
// 訊號層次:
//   ✓ 段落文字的括號 / 引號轉台灣慣用;屬性值、網址、code/pre 內的括號不動
//   ✓ 沒有任何段落需要轉標點時,回傳第 1 道結果原字串(不經 DOM 重新序列化)
//   ✗ 不轉:alt / title 屬性值裡的標點(保守,屬性文字罕見中文括號)
//   ✗ 跨 inline 元素的配對(「苹果<b>(Apple)</b>」括號前是佔位符不是漢字)不轉 —— 與上游同語意

import { segmentHtml } from './html-segmenter.js';
import { getZhDictConvert, convertCjkPunct } from '../engine-adapters/zh-convert.js';

/** 段落文字的標點後處理(第 2 道),輸入應已是繁體 HTML。 */
export function convertCjkPunctInHtml(html) {
  if (!html) return html;
  const { texts, reassemble } = segmentHtml(html, { mode: 'placeholder', keepUnchanged: true });
  const out = texts.map(convertCjkPunct);
  if (out.every((t, i) => t === texts[i])) return html;
  return reassemble(out);
}

/** 整份 HTML 簡→繁(字典 + 字形偏好 + 段落標點)。 */
export function openccHtml(html) {
  if (!html) return html ?? '';
  return convertCjkPunctInHtml(getZhDictConvert()(html));
}
