// OpenCC 簡轉繁 × Shinkansen 核心轉換鏈(離線、確定性,不需任何 gate)。
//
// 訊號層次:
//   ✓ 詞語交界修正詞組(ZhConvertFix)生效:更复杂 / 百年历史 / 我系统 不被左詞組吃字(这只是开始為回歸測試)
//   ✓ 對照組(头发上 / 这只猫)沒被修正詞組改壞
//   ✓ 台灣字形偏好:台 不轉 臺、了解 不轉 瞭解(瞭望 / 明瞭 不動)
//   ✓ 台灣用字偏好(上游 TW_CHAR_PREFS):克制 不轉 剋制(剋星 / 相剋 / 剋扣 不動)
//   ✓ 純文字標點:中文語境括號 → 全形、彎引號 → 「」;f(x) 原樣
//   ✓ 整份 HTML:段落文字的標點轉、屬性值 / 網址 / code 裡的括號不動;沒有可轉標點時原字串返還
//   ✓ SANITY 鎖:同一份上游 chain 拿掉 ZhConvertFix 會轉錯 → 證明上面的斷言真的在驗修正詞組
//     (哪天上游主字典自己修好、修正詞組變多餘,這條會紅,提醒回頭看)
//   ✗ 不驗:上游字典全量正確性(上游 spec 負責)、RSS 輸出層(rss-output.test / pipeline.test)
import { describe, it, expect } from 'vitest';
import { translateTexts, getOpenccConvert } from '../src/engine.js';
import { buildZhConverter } from '../src/engine-adapters/zh-convert.js';
import { openccHtml, convertCjkPunctInHtml } from '../src/pipeline/opencc-html.js';
import { translateEntry } from '../src/pipeline/translate-entry.js';
import { ZH_CONVERT_CHAINS } from '../vendor/shinkansen/shinkansen/lib/zh-convert.js';

async function occ(s) {
  const { translations } = await translateTexts([s], { engine: 'opencc' });
  return translations[0];
}

describe('OpenCC × 詞語交界修正詞組', () => {
  it('更复杂 → 更複雜(不是更復雜)', async () => {
    expect(await occ('市场越来越多，但经营没有更复杂')).toBe('市場越來越多，但經營沒有更複雜');
  });
  it('百年历史 → 百年歷史(不是百年曆史)', async () => {
    expect(await occ('百年历史')).toBe('百年歷史');
  });
  it('这只是开始 → 這只是開始(不是這隻是)', async () => {
    expect(await occ('这只是开始')).toBe('這只是開始');
  });
  it('我系统 → 我系統(不是我係統)', async () => {
    expect(await occ('我系统')).toBe('我系統');
  });
  it('對照組:头发上 → 頭髮上、这只猫 → 這隻貓(修正詞組沒改壞本來就對的)', async () => {
    expect(await occ('她的头发上有雪')).toBe('她的頭髮上有雪');
    expect(await occ('这只猫')).toBe('這隻貓');
  });
});

describe('OpenCC × 台灣字形偏好', () => {
  it('台湾 → 台灣(不是臺灣)', async () => {
    expect(await occ('台湾')).toBe('台灣');
    expect(await occ('台北的平台')).toBe('台北的平台');
  });
  it('了解 → 了解(不是瞭解);瞭望 / 明瞭 不動', async () => {
    expect(await occ('了解')).toBe('了解');
    expect(await occ('一目了然')).toBe('一目瞭然');
    expect(await occ('瞭望台')).toBe('瞭望台');
  });
  it('克制 → 克制(不是剋制);剋星 / 相剋 / 剋扣 照舊', async () => {
    expect(await occ('学会克制')).toBe('學會克制');
    expect(await occ('他克制不住自己')).toBe('他克制不住自己');
    expect(await occ('无法克制')).toBe('無法克制');
    expect(await occ('克星')).toBe('剋星');
    expect(await occ('相生相克')).toBe('相生相剋');
    expect(await occ('克扣工资')).toBe('剋扣工資');
    expect(await occ('克服困难')).toBe('克服困難');
  });
  it('克制:整份 HTML 路徑也修(內文走 getZhDictConvert)', () => {
    expect(openccHtml('<p>一边突破极限，一边学会克制</p>')).toBe('<p>一邊突破極限，一邊學會克制</p>');
  });
});

describe('OpenCC × 中文語境標點(純文字)', () => {
  it('括號 / 彎引號轉台灣慣用;英文 / 程式語境原樣', async () => {
    expect(await occ('苹果公司(Apple)')).toBe('蘋果公司（Apple）');
    expect(await occ('被称为“AI 教父”的人')).toBe('被稱為「AI 教父」的人');
    expect(await occ('f(x)的值')).toBe('f(x)的值');
  });
  it('作者名 / 標題走同一支純文字 converter', () => {
    expect(getOpenccConvert()('台湾作者(笔名)')).toBe('台灣作者（筆名）');
  });
});

describe('OpenCC × 整份 HTML(標點只動文字段落)', () => {
  it('段落括號轉全形;href 網址、alt、code 裡的括號不動', () => {
    const html = '<p>苹果公司(Apple)发布了<a href="https://zh.wikipedia.org/wiki/苹果_(公司)">新品</a>。</p>'
      + '<p>代码<code>print(中文)</code>示例</p>'
      + '<img src="a.jpg" alt="截图(一)">';
    const out = openccHtml(html);
    expect(out).toContain('蘋果公司（Apple）');
    expect(out).toContain('href="https://zh.wikipedia.org/wiki/蘋果_(公司)"');
    expect(out).toContain('<code>print(中文)</code>');
    expect(out).toContain('alt="截圖(一)"');
  });
  it('跨 inline 的彎引號(引號在 <a> 外)也轉 「」', () => {
    const out = openccHtml('<p>所谓“<a href="https://ex.com">人工智能</a>”就是</p>');
    expect(out).toBe('<p>所謂「<a href="https://ex.com">人工智慧</a>」就是</p>');
  });
  it('沒有可轉標點 → 原字串返還(不經 DOM 重新序列化)', () => {
    const html = '<p>已经   是\n繁体<br/>内容</p>';
    const dictOnly = openccHtml(html);
    expect(dictOnly).toBe('<p>已經   是\n繁體<br/>內容</p>');
    expect(convertCjkPunctInHtml(dictOnly)).toBe(dictOnly);
  });
  it('translateEntry(opencc):標題與內文都套完整轉換鏈', async () => {
    const r = await translateEntry(
      { title: '台湾经营没有更复杂(分析)', contentHtml: '<p>百年历史，这只是开始(上)。</p>' },
      { engine: 'opencc' },
    );
    expect(r.titleTranslated).toBe('台灣經營沒有更複雜（分析）');
    expect(r.contentTranslated).toBe('<p>百年歷史，這只是開始（上）。</p>');
    expect(r.usage.inputTokens).toBe(0);
    expect(r.usage.chars).toBeGreaterThan(0);
  });
});

describe('SANITY:拿掉 ZhConvertFix 會轉錯', () => {
  // 註:「这只是开始」不在此列 —— 實測現行上游主字典本來就轉對(不靠修正詞組),只當回歸測試
  it('同一份上游 chain 去掉修正詞組 → 更復雜 / 百年曆史 / 我係統', () => {
    const chainNoFix = ZH_CONVERT_CHAINS.cn2twp.map((g) => g.filter((n) => n !== 'ZhConvertFix'));
    expect(chainNoFix[0]).not.toContain('ZhConvertFix');
    const noFix = buildZhConverter(chainNoFix);
    expect(noFix('更复杂')).toBe('更復雜');
    expect(noFix('百年历史')).toBe('百年曆史');
    expect(noFix('我系统')).toBe('我係統');
  });
});
