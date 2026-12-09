// zh-convert.js — 用 Shinkansen 核心的簡→繁轉換鏈組 Node 版 converter(適配層)。
//
// 為什麼不直接用上游 getZhConverter / convertZhBatch:上游用 browser.runtime.getURL + fetch
// 載字典(擴充套件打包資源),Node 沒有。這裡只換「載字典」這一步(fs 讀 submodule 裡的檔),
// 轉換鏈定義(ZH_CONVERT_CHAINS)、字典路徑(zhDictPath)、Trie 核心(ConverterFactory)、
// 後處理(applyTwCharPrefs / convertCjkPunct)全部直接 import 上游 —— 單一資料源,升級 submodule
// 就跟著上游字典與修正詞組走,不在本地複製 chain。
//
// 上游 cn2twp 在 OpenCC 之上多做的三層(v2.7.9 起):
//   1. ZhConvertFix 詞語交界修正詞組(更复杂 → 更複雜,不是更復雜)
//   2. applyTwCharPrefs:臺 → 台、瞭解 → 了解、剋制 → 克制
//   3. convertCjkPunct:中文語境的半形括號 → 全形、彎引號 → 「」
//
// 對外兩種粒度:
//   - getZhDictConvert():字典 + 字形偏好(1+2),逐字元映射、不碰 ASCII → 對整份 HTML 安全
//   - getZhTextConvert():1+2+3,給純文字(標題、作者名、純文字段落)
//   標點那層對 HTML 不安全(屬性值 / 網址裡的括號會被轉),HTML 的標點處理見
//   src/pipeline/opencc-html.js(先切段、只動文字段落)。
//
// 訊號層次:
//   ✓ 組出的 converter 與上游 cn2twp 同一組字典、同一順序(chain 直接取上游常數)
//   ✓ 後處理順序與上游 POST_PROCESS.cn2twp 一致:convertCjkPunct(applyTwCharPrefs(out))
//   ✗ 不驗:上游字典本身的正確性(上游自己的 spec 負責)

import { readFileSync } from 'node:fs';
import {
  ZH_CONVERT_CHAINS,
  zhDictPath,
  applyTwCharPrefs,
  convertCjkPunct,
} from '../../vendor/shinkansen/shinkansen/lib/zh-convert.js';
import { ConverterFactory } from '../../vendor/shinkansen/shinkansen/lib/vendor/opencc/opencc-core.js';

export { applyTwCharPrefs, convertCjkPunct };

const SHINKANSEN_ROOT = new URL('../../vendor/shinkansen/shinkansen/', import.meta.url);

function readDict(name) {
  return readFileSync(new URL(zhDictPath(name), SHINKANSEN_ROOT), 'utf8');
}

/**
 * 依 chain 組 converter。chain 預設上游 cn2twp;可傳自訂 chain(測試 SANITY 用:拿掉 ZhConvertFix)。
 * @param {string[][]} [chain]
 * @returns {(s:string)=>string}
 */
export function buildZhConverter(chain = ZH_CONVERT_CHAINS.cn2twp) {
  return ConverterFactory(...chain.map((group) => group.map(readDict)));
}

// Trie 建構要讀約 1MB 字典,只在首次用到時做一次
let dictConvert = null;
let textConvert = null;

/** 字典轉換 + 台灣字形偏好(不碰標點)。對整份 HTML 安全。 */
export function getZhDictConvert() {
  if (!dictConvert) {
    const convert = buildZhConverter();
    dictConvert = (s) => applyTwCharPrefs(convert(s));
  }
  return dictConvert;
}

/** 純文字完整轉換:字典 → 字形偏好 → 中文語境標點(上游 POST_PROCESS.cn2twp 順序)。 */
export function getZhTextConvert() {
  if (!textConvert) {
    const dict = getZhDictConvert();
    textConvert = (s) => convertCjkPunct(dict(s));
  }
  return textConvert;
}
