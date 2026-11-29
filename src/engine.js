// engine.js — Shinkansen 翻譯引擎在 Node 的封裝入口。
//
// 職責:
//   1. 先安裝 browser-shim(import 順序在引擎之前),讓引擎的 chrome.storage 呼叫在 Node 不炸。
//   2. 提供 buildGeminiSettings():把易讀的選項組成引擎 translateBatch 期望的 settings 形狀(純函式,可離線測)。
//   3. 提供 translateTexts():餵字串陣列 → 回譯文陣列,薄封裝 translateBatch。
//
// 鐵律:vendor 引擎邏輯不改;這裡只做「餵料 + 預設值」。
//
// ⚠️ import 順序關鍵:browser-shim 必須在引擎相關 import 之前,先把 globalThis.chrome 裝好。
import './engine-adapters/browser-shim.js';

import { translateBatch } from '../vendor/shinkansen/shinkansen/lib/gemini.js';
import { translateGoogleBatch } from '../vendor/shinkansen/shinkansen/lib/google-translate.js';
import { getZhTextConvert } from './engine-adapters/zh-convert.js';
import {
  DEFAULT_SYSTEM_PROMPT,
  DEFAULT_FORBIDDEN_TERMS,
  isPromptUnchangedFromDefault,
} from '../vendor/shinkansen/shinkansen/lib/storage.js';
import {
  DEFAULT_CHARS_PER_BATCH,
} from '../vendor/shinkansen/shinkansen/lib/constants.js';

export { DEFAULT_SYSTEM_PROMPT, DEFAULT_FORBIDDEN_TERMS, isPromptUnchangedFromDefault };

// 預設模型 = gemini-3.1-flash-lite(對應現有 rssbox 的 Lite profile,便宜、品質夠)。
// 引擎的 pickThinkingConfig 是為 gemini-3 系列的 thinkingLevel API 設計,故用 gemini-3;
// 舊模型(gemini-2.5)不吃 thinkingLevel 會回「Thinking level is not supported」。
// 正式模型選擇(Lite / Flash Lite 3.5 / Flash 3.8)由 web 介面逐 feed 設定(清單見 web/server.js)。
export const DEFAULT_MODEL = 'gemini-3.1-flash-lite';
export const DEFAULT_TARGET_LANGUAGE = 'zh-TW';
// 每批段數上限預設 50(feed 文章通常多段,調高可減少 API 往返;vendor 內建值 v2.5.0 起為 40)。
// 每批字元上限直接沿用 vendor 常數(v2.5.0 起 3500 → 7000,上游實測批次減半、費用 −10%)。
export const DEFAULT_MAX_UNITS_PER_BATCH = 50;
export const DEFAULT_MAX_CHARS_PER_BATCH = DEFAULT_CHARS_PER_BATCH;
export const DEFAULT_TEMPERATURE = 1;
// Gemini 單次請求逾時。vendor fetchWithRetry 預設 15s,對本專案的 feed 批次
//(50 段/7000 字元 + gemini-3 thinking)不夠——長文電子報(如 Benedict's Newsletter)
// 的批次在 lite/preview 都會超過 15s,四次重試全逾時、整篇卡死。
// vendor 自家的文件翻譯路徑同樣用 geminiConfig.fetchTimeoutMs=120s 覆寫(見
// vendor llm-common.js fetchWithRetry 註解),這裡取 60s:足以涵蓋最長批次,又不至於
// 讓真正掛掉的請求把翻譯循環拖太久(最壞 60s × 4 次重試)。
export const DEFAULT_FETCH_TIMEOUT_MS = 60_000;

// 支援的翻譯引擎(前端下拉用)
export const ENGINES = [
  { id: 'gemini', label: 'Gemini（AI 翻譯，品質最佳，需 API key）' },
  { id: 'google', label: 'Google 翻譯（免費、快，不需 key、品質普通）' },
  { id: 'opencc', label: 'OpenCC 簡轉繁（免費、零失真，僅簡中來源）' },
];

// OpenCC 簡→繁＋台灣慣用詞(cn2twp)。走 Shinkansen 核心的轉換鏈(適配層 engine-adapters/zh-convert.js):
// 上游字典 + 詞語交界修正詞組 + 台灣字形偏好(台 / 了解)+ 中文語境標點。
// 這支是「純文字」版(標題、作者名);整份 HTML 用 pipeline/opencc-html.js(標點只動文字段落)。
export function getOpenccConvert() {
  return getZhTextConvert();
}

const EMPTY_USAGE = { inputTokens: 0, outputTokens: 0, cachedTokens: 0 };

/**
 * 把易讀選項組成 Gemini 引擎 translateBatch 期望的 settings 物件。純函式,不打 API,可離線測。
 * 註:service tier 一律 'DEFAULT'(不送該欄位),不再開放設定。
 *
 * @param {object} opts
 * @param {string} opts.apiKey           Gemini API key(必填)
 * @param {string} [opts.model]          模型 id
 * @param {number} [opts.temperature]
 * @param {number} [opts.maxOutputTokens]
 * @param {string} [opts.systemInstruction] 基礎 system prompt(預設台灣繁中 prompt)
 * @param {number} [opts.maxUnitsPerBatch]  每批段數上限
 * @param {number} [opts.maxCharsPerBatch]  每批字元上限
 * @param {number} [opts.maxRetries]        網路錯誤重試次數
 * @param {number} [opts.fetchTimeoutMs]    單次 API 請求逾時(預設 DEFAULT_FETCH_TIMEOUT_MS)
 * @returns {object} settings(給 translateBatch)
 */
export function buildGeminiSettings(opts = {}) {
  if (!opts.apiKey) throw new Error('buildGeminiSettings: apiKey 必填');
  return {
    apiKey: opts.apiKey,
    geminiConfig: {
      model: opts.model || DEFAULT_MODEL,
      serviceTier: 'DEFAULT', // 固定不送 service tier
      temperature: opts.temperature ?? DEFAULT_TEMPERATURE,
      topP: opts.topP,
      topK: opts.topK,
      maxOutputTokens: opts.maxOutputTokens ?? 8192,
      systemInstruction: opts.systemInstruction || DEFAULT_SYSTEM_PROMPT,
      fetchTimeoutMs: opts.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS,
    },
    maxUnitsPerBatch: opts.maxUnitsPerBatch ?? DEFAULT_MAX_UNITS_PER_BATCH,
    maxCharsPerBatch: opts.maxCharsPerBatch ?? DEFAULT_MAX_CHARS_PER_BATCH,
    maxRetries: opts.maxRetries ?? 3,
  };
}

/**
 * 翻譯一組文字段落。依 opts.engine 分派到 Gemini、Google 翻譯或 OpenCC。
 * 回傳形狀統一:{ translations, usage, hadMismatch }。
 *   - gemini:usage 帶真實 token 數
 *   - google:免費,usage token 皆 0,附 chars 供參考
 *   - opencc:本機字典轉換(簡→繁+台灣詞),免網路,usage token 皆 0;輸入視為純文字(HTML 請走 opencc-html)
 *
 * @param {string[]} texts
 * @param {object} opts  engine('gemini'|'google'|'opencc')、targetLanguage、及 buildGeminiSettings 各欄位
 * @returns {Promise<{translations:string[], usage:object, hadMismatch:boolean}>}
 */
export async function translateTexts(texts, opts = {}) {
  const engine = opts.engine || 'gemini';

  if (engine === 'opencc') {
    const convert = getOpenccConvert();
    const translations = texts.map((t) => convert(String(t ?? '')));
    const chars = texts.reduce((n, t) => n + String(t ?? '').length, 0);
    return { translations, usage: { ...EMPTY_USAGE, chars }, hadMismatch: false };
  }

  if (engine === 'google') {
    const target = opts.targetLanguage || DEFAULT_TARGET_LANGUAGE;
    const { translations, chars } = await translateGoogleBatch(texts, target);
    return { translations, usage: { ...EMPTY_USAGE, chars }, hadMismatch: false };
  }

  // 預設:Gemini
  const settings = buildGeminiSettings(opts);
  const glossary = []; // 自動擷取術語表:尚未啟用
  const fixedGlossary = opts.fixedGlossary || [];
  const forbiddenTerms = opts.forbiddenTerms || DEFAULT_FORBIDDEN_TERMS;
  return translateBatch(texts, settings, glossary, fixedGlossary, forbiddenTerms);
}
