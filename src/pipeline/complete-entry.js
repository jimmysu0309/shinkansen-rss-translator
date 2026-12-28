// complete-entry.js — 補翻全文:預覽翻譯(只翻了開頭)的文章,在使用者要求時把剩下的翻完。
//
// 觸發來源在本服務之外(Miniflux 文章頁的「翻譯全文」按鈕、儲存到 JReader 之前、每日精選挑中),
// 都經 web API POST /api/entries/complete 進來。翻譯在背景跑,呼叫端重複打同一支 API 輪詢狀態。
//
// 訊號層次:
//   ✓ 同一篇同時只翻一次(重複要求拿到同一個進行中的工作,不重複扣 token)
//   ✓ 只翻剩下的段落;原文在預覽之後被換過(PREVIEW_STALE)→ 改整篇重翻
//   ✓ 記帳(usage + 重翻帳本);每日 token 預算已滿就拒絕;缺金鑰就拒絕
//   ✓ 失敗不改文章狀態(仍是預覽,可以再按一次);失敗前已花的 token 照記
//   ✗ 不驗:真實 Gemini(用注入的 fake);Miniflux 端何時抓到新內容(那靠 RSS 輸出 + Miniflux 刷新)

import { FREE_USAGE_MODELS } from '../db/index.js';
import { translateRemainder as defaultTranslateRemainder, translateEntry as defaultTranslateEntry } from './translate-entry.js';
import { buildTranslateOpts, getTokenBudgetStatus } from './run.js';

// 進行中 / 剛失敗的補翻工作(掛在 ctx 上:同 DB 同一份,測試各自隔離)
function jobs(ctx) { return (ctx._completeJobs ??= new Map()); }

/** 這篇是不是「只翻了開頭」 */
export function isPartial(entry) {
  return !!entry && entry.translation_status === 'done' && entry.preview_segments != null;
}

/**
 * 查狀態;需要的話啟動補翻。不等翻完,立刻回傳。
 * @returns {{status:'full'|'translating'|'error'|'unavailable', error?:string}}
 *   full        已是完整譯文(本來就整篇翻,或補翻完成)
 *   translating 補翻進行中(這次啟動的,或先前啟動的)
 *   error       上一次補翻失敗(回報一次後清掉,再打一次就會重試)
 *   unavailable 這篇目前不能補翻(還沒翻過 / 翻譯失敗中 / 缺金鑰 / 預算用完),error 說明原因
 */
export function requestCompletion(ctx, feed, entry, deps = {}) {
  const map = jobs(ctx);
  const job = map.get(entry.id);
  if (job?.state === 'running') return { status: 'translating' };
  if (job?.state === 'error') {
    map.delete(entry.id);
    return { status: 'error', error: job.error };
  }
  if (entry.translation_status !== 'done') {
    return { status: 'unavailable', error: '這篇還沒翻譯完成(待翻或翻譯失敗),稍後再試' };
  }
  if (!isPartial(entry)) return { status: 'full' };

  const opts = buildTranslateOpts(ctx, feed, deps.apiKey);
  const free = !!FREE_USAGE_MODELS[opts.engine];
  if (!free && !deps.apiKey && !deps.translateRemainder) {
    return { status: 'unavailable', error: '缺 Gemini API 金鑰' };
  }
  if (!free) {
    const b = getTokenBudgetStatus(ctx, (deps.now || Date.now)());
    if (b.exceeded) return { status: 'unavailable', error: `已達每日 token 預算(${b.used} / ${b.budget}),明天再試` };
  }

  const rec = { state: 'running' };
  map.set(entry.id, rec);
  rec.promise = runCompletion(ctx, feed, entry, opts, deps).then(
    () => { map.delete(entry.id); },
    (err) => { rec.state = 'error'; rec.error = String(err?.message || err).slice(0, 300); },
  );
  return { status: 'translating' };
}

/** 等某篇進行中的補翻跑完(測試用;沒有進行中的工作就立刻回來) */
export function waitForCompletion(ctx, entryId) {
  return jobs(ctx).get(entryId)?.promise ?? Promise.resolve();
}

async function runCompletion(ctx, feed, entry, opts, deps) {
  const now = deps.now || (() => Date.now());
  const translateRest = deps.translateRemainder || defaultTranslateRemainder;
  const translateWhole = deps.translateEntry || defaultTranslateEntry;
  const usageModel = FREE_USAGE_MODELS[opts.engine] || opts.model;
  const title = entry.title || '(無標題)';
  const log = (level, message, detail) =>
    ctx.logs?.append({ ts: now(), level, category: 'translate', message, feedId: feed.id, detail });
  const logUsage = (usage) => {
    if (usage && ((usage.inputTokens || 0) + (usage.outputTokens || 0) + (usage.chars || 0)) > 0) {
      ctx.usage.log({ ts: now(), feedId: feed.id, entryId: entry.id, model: usageModel, usage });
    }
  };
  try {
    let r;
    try {
      r = await translateRest(
        { contentHtml: entry.content_html, previewSegments: JSON.parse(entry.preview_segments) }, opts,
      );
    } catch (err) {
      if (err?.code !== 'PREVIEW_STALE') throw err;
      // 原文在預覽之後被換過,存下來的開頭譯文對不上 → 整篇重翻(不帶 previewChars)
      log('warn', `補翻全文:原文已更新,改整篇重翻:${title}`, String(err.message));
      r = await translateWhole({ title: entry.title, contentHtml: entry.content_html }, { ...opts, previewChars: 0 });
    }
    logUsage(r.usage);
    const ok = ctx.entries.markCompleted(entry.id, {
      contentTranslated: r.contentTranslated,
      tokensIn: r.usage?.inputTokens || 0,
      tokensOut: r.usage?.outputTokens || 0,
      at: now(),
    });
    // 沒更新到 = 翻譯途中文章被刪 / 被重設成待翻(整 feed 重譯);token 已記帳,這次的譯文作廢
    if (!ok) { log('warn', `補翻全文完成但文章狀態已變,未寫入:${title}`); return; }
    ctx.ledger.record({ feedId: feed.id, guid: entry.guid, url: entry.url, ts: now() });
    if (r.hadMismatch) log('warn', `譯文段數曾不符,部分段落退回原文:${title}`);
    log('info', `已補翻全文:${title}`, `模型 ${usageModel}｜in ${r.usage?.inputTokens || 0} out ${r.usage?.outputTokens || 0}`);
  } catch (err) {
    logUsage(err?.usage); // 丟錯前已付費的 token(引擎慣例掛在 err.usage)
    log('error', `補翻全文失敗:${title}`, String(err?.message || err));
    throw err;
  }
}
