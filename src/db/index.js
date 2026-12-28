// db/index.js — 開 SQLite、套 schema、綁定 DAO。
//
// createDb(path) 回傳 { db, settings, feeds, entries, usage } —— 每個 DAO 綁在該 db 上。
// 測試傳 ':memory:' 即得隔離的資料庫,免清理。
//
// better-sqlite3 是同步 API(無 await),對這種低併發、單程序的 feed 伺服器最單純。

import { createHash, randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { SCHEMA_SQL } from './schema.js';

/**
 * @param {string} [path=':memory:'] SQLite 檔路徑;測試用 ':memory:'
 * @returns {{db, settings, feeds, entries, usage, logs, ledger}}
 */
export function createDb(path = ':memory:') {
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA_SQL);
  migrate(db);

  return {
    db,
    settings: makeSettingsDao(db),
    feeds: makeFeedsDao(db),
    entries: makeEntriesDao(db),
    usage: makeUsageDao(db),
    logs: makeLogsDao(db),
    ledger: makeLedgerDao(db),
  };
}

// SCHEMA_SQL 的 CREATE TABLE IF NOT EXISTS 不會改既有表 —— 新欄位要在這裡補 ALTER。
function migrate(db) {
  const entryCols = new Set(db.pragma('table_info(entries)').map((c) => c.name));
  if (!entryCols.has('author')) {
    db.exec('ALTER TABLE entries ADD COLUMN author TEXT');
  }
  if (!entryCols.has('image_url')) {
    db.exec('ALTER TABLE entries ADD COLUMN image_url TEXT');
  }
  if (!entryCols.has('full_text_retries')) {
    db.exec('ALTER TABLE entries ADD COLUMN full_text_retries INTEGER NOT NULL DEFAULT 0');
  }
  if (!entryCols.has('translation_retries')) {
    db.exec('ALTER TABLE entries ADD COLUMN translation_retries INTEGER NOT NULL DEFAULT 0');
  }
  if (!entryCols.has('preview_segments')) db.exec('ALTER TABLE entries ADD COLUMN preview_segments TEXT');
  if (!entryCols.has('completed_at')) db.exec('ALTER TABLE entries ADD COLUMN completed_at INTEGER');
  if (!entryCols.has('translation_failed_at')) {
    db.exec('ALTER TABLE entries ADD COLUMN translation_failed_at INTEGER');
  }
  // 舊排序索引只含裸 published_at,而查詢一律用 COALESCE(published_at, created_at) 排序,根本用不到
  // → 由 schema.js 的 idx_entries_recency(運算式索引)取代
  db.exec('DROP INDEX IF EXISTS idx_entries_published');
  // 分類功能已移除(分類交給 Miniflux 匯入時處理)—— 既有 DB 把欄位連值一起刪
  const feedCols = new Set(db.pragma('table_info(feeds)').map((c) => c.name));
  if (feedCols.has('category')) {
    db.exec('ALTER TABLE feeds DROP COLUMN category');
  }
  if (!feedCols.has('max_entries')) {
    db.exec('ALTER TABLE feeds ADD COLUMN max_entries INTEGER');
  }
  if (!feedCols.has('preview_chars')) db.exec('ALTER TABLE feeds ADD COLUMN preview_chars INTEGER');
  if (!feedCols.has('exclude_categories')) {
    db.exec('ALTER TABLE feeds ADD COLUMN exclude_categories TEXT');
  }
  // 用量上傳(src/usage-sync.js):舊紀錄補上傳 id
  const usageCols = new Set(db.pragma('table_info(usage)').map((c) => c.name));
  if (!usageCols.has('chars')) db.exec('ALTER TABLE usage ADD COLUMN chars INTEGER NOT NULL DEFAULT 0');
  if (!usageCols.has('uid')) db.exec('ALTER TABLE usage ADD COLUMN uid TEXT');
  if (!usageCols.has('synced')) db.exec('ALTER TABLE usage ADD COLUMN synced INTEGER NOT NULL DEFAULT 0');
  db.exec('UPDATE usage SET uid = lower(hex(randomblob(16))) WHERE uid IS NULL');
  // 不放 SCHEMA_SQL:那段先於 migrate 執行,舊 DB 還沒有 synced 欄位會直接炸
  db.exec('CREATE INDEX IF NOT EXISTS idx_usage_unsynced ON usage(id) WHERE synced = 0');
  migrateRetiredModels(db);
}

// 免費引擎記進 usage.model 的固定字串(Gemini 記實際模型 id)
export const FREE_USAGE_MODELS = { google: 'google-translate', opencc: 'opencc-s2twp' };

// 退出選單的模型 ID → 接替模型(對齊 vendor storage.js 的 migrateGemini3xFlashModelIfNeeded,
// 但本專案的設定在 SQLite,不走 chrome.storage,故在這裡自行改寫)。
// 每次啟動都跑、天然冪等:表裡沒舊 ID 就是 no-op。usage 紀錄的 model 不動(歷史費用照舊 ID 計價)。
export const RETIRED_MODEL_MAP = {
  'gemini-3-flash-preview': 'gemini-3.8-flash',
  'gemini-3.6-flash': 'gemini-3.8-flash',
};
function migrateRetiredModels(db) {
  const feedStmt = db.prepare('UPDATE feeds SET model = ? WHERE model = ?');
  // settings.value 是 JSON 字串 → 比對 / 寫入都要帶引號
  const settingStmt = db.prepare("UPDATE settings SET value = ? WHERE key = 'model' AND value = ?");
  for (const [oldId, newId] of Object.entries(RETIRED_MODEL_MAP)) {
    feedStmt.run(newId, oldId);
    settingStmt.run(JSON.stringify(newId), JSON.stringify(oldId));
  }
}

// ─── settings:JSON kv ───────────────────────────────────────
function makeSettingsDao(db) {
  const getStmt = db.prepare('SELECT value FROM settings WHERE key = ?');
  const setStmt = db.prepare(
    'INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  );
  const delStmt = db.prepare('DELETE FROM settings WHERE key = ?');
  const allStmt = db.prepare('SELECT key, value FROM settings');

  return {
    /** 取值;不存在回 fallback */
    get(key, fallback = undefined) {
      const row = getStmt.get(key);
      return row ? JSON.parse(row.value) : fallback;
    },
    set(key, value) {
      setStmt.run(key, JSON.stringify(value));
    },
    remove(key) {
      delStmt.run(key);
    },
    all() {
      const out = {};
      for (const { key, value } of allStmt.all()) out[key] = JSON.parse(value);
      return out;
    },
  };
}

// ─── feeds ──────────────────────────────────────────────────
function makeFeedsDao(db) {
  const insert = db.prepare(`
    INSERT INTO feeds (source_url, title, enabled, engine, model, service_tier,
                       fetch_article, target_language, system_prompt, max_entries, exclude_categories, preview_chars, created_at)
    VALUES (@source_url, @title, @enabled, @engine, @model, @service_tier,
            @fetch_article, @target_language, @system_prompt, @max_entries, @exclude_categories, @preview_chars, @created_at)
  `);
  const byId = db.prepare('SELECT * FROM feeds WHERE id = ?');
  const byUrl = db.prepare('SELECT * FROM feeds WHERE source_url = ?');
  const listAll = db.prepare('SELECT * FROM feeds ORDER BY id');
  const listEnabled = db.prepare('SELECT * FROM feeds WHERE enabled = 1 ORDER BY id');
  const del = db.prepare('DELETE FROM feeds WHERE id = ?');
  const setFetchMeta = db.prepare(`
    UPDATE feeds SET etag = @etag, last_modified = @last_modified,
                     last_checked_at = @last_checked_at, last_error = @last_error
    WHERE id = @id
  `);

  const FIELDS = ['source_url', 'title', 'enabled', 'engine', 'model', 'service_tier',
    'fetch_article', 'target_language', 'system_prompt', 'max_entries', 'exclude_categories', 'preview_chars'];

  return {
    create(feed, now) {
      const at = now ?? Date.now();
      const row = {
        source_url: feed.source_url,
        title: feed.title ?? null,
        enabled: feed.enabled === undefined ? 1 : (feed.enabled ? 1 : 0),
        engine: feed.engine ?? 'gemini',
        model: feed.model ?? null,
        service_tier: feed.service_tier ?? null,
        fetch_article: feed.fetch_article ? 1 : 0,
        target_language: feed.target_language ?? null,
        system_prompt: feed.system_prompt ?? null,
        max_entries: feed.max_entries ?? null,
        exclude_categories: feed.exclude_categories ?? null,
        preview_chars: feed.preview_chars ?? null,
        created_at: at,
      };
      const info = insert.run(row);
      return byId.get(info.lastInsertRowid);
    },
    get(id) { return byId.get(id); },
    getByUrl(url) { return byUrl.get(url); },
    list({ enabledOnly = false } = {}) {
      return (enabledOnly ? listEnabled : listAll).all();
    },
    /** 部分更新;只允許白名單欄位 */
    update(id, patch) {
      const cur = byId.get(id);
      if (!cur) return null;
      const sets = [];
      const params = { id };
      for (const f of FIELDS) {
        if (f in patch) {
          let v = patch[f];
          if (f === 'enabled' || f === 'fetch_article') v = v ? 1 : 0;
          sets.push(`${f} = @${f}`);
          params[f] = v ?? null;
        }
      }
      // 換來源網址 → 清 conditional GET 快取,避免對新網址送舊 etag/last-modified 拿到錯誤 304
      if ('source_url' in patch && patch.source_url !== cur.source_url) {
        sets.push('etag = NULL', 'last_modified = NULL');
      }
      if (sets.length) db.prepare(`UPDATE feeds SET ${sets.join(', ')} WHERE id = @id`).run(params);
      return byId.get(id);
    },
    setFetchMeta(id, { etag = null, lastModified = null, checkedAt = null, error = null }) {
      setFetchMeta.run({ id, etag, last_modified: lastModified, last_checked_at: checkedAt, last_error: error });
      return byId.get(id);
    },
    remove(id) { return del.run(id).changes > 0; },
  };
}

// ─── entries(依 feed_id+guid 去重)──────────────────────────
function makeEntriesDao(db) {
  // 去重核心:INSERT ... ON CONFLICT(feed_id, guid) DO NOTHING。
  // 回傳是否為「新插入」(changes>0),讓管線只翻新條目。
  const insertIgnore = db.prepare(`
    INSERT INTO entries (feed_id, guid, url, title, author, image_url, content_html, published_at,
                         translation_status, created_at)
    VALUES (@feed_id, @guid, @url, @title, @author, @image_url, @content_html, @published_at, 'pending', @created_at)
    ON CONFLICT(feed_id, guid) DO NOTHING
  `);
  // 舊條目補作者:author 欄是後來才加的,來源 feed 還列著的舊文章重抓時補值即可,不必重翻
  const backfillAuthor = db.prepare(`
    UPDATE entries SET author = @author
    WHERE feed_id = @feed_id AND guid = @guid AND (author IS NULL OR author = '')
  `);
  // 封面圖同理(2026-08-07 才加的欄位):hero 是輸出時才前置的,補值不影響譯文,不必重翻
  const backfillImage = db.prepare(`
    UPDATE entries SET image_url = @image_url
    WHERE feed_id = @feed_id AND guid = @guid AND (image_url IS NULL OR image_url = '')
  `);
  const byId = db.prepare('SELECT * FROM entries WHERE id = ?');
  const byGuid = db.prepare('SELECT * FROM entries WHERE feed_id = ? AND guid = ?');
  // 排序鍵 COALESCE(published_at, created_at):沒發佈日期的文章以進庫時間當新舊依據。
  // 不能用裸 published_at —— SQLite DESC 把 NULL 排最後,沒日期的文章會被 prune 當「最舊」
  // 先砍,若它還在來源 XML 上就會重插→重翻→再砍,token 無限燒(prune 防迴圈保護被繞過)。
  const listByFeed = db.prepare('SELECT * FROM entries WHERE feed_id = ? ORDER BY COALESCE(published_at, created_at) DESC, id DESC LIMIT ?');
  const pendingByFeed = db.prepare("SELECT * FROM entries WHERE feed_id = ? AND translation_status = 'pending' ORDER BY id");
  const countPending = db.prepare("SELECT COUNT(*) n FROM entries WHERE translation_status = 'pending'");
  const statusCounts = db.prepare(
    'SELECT feed_id, translation_status status, COUNT(*) n FROM entries GROUP BY feed_id, translation_status',
  );
  const markDone = db.prepare(`
    UPDATE entries SET title_translated = @title_translated, content_translated = @content_translated,
      translation_status = 'done', translation_error = NULL,
      translation_retries = 0, translation_failed_at = NULL,
      tokens_in = @tokens_in, tokens_out = @tokens_out, translated_at = @translated_at,
      preview_segments = @preview_segments, completed_at = NULL
    WHERE id = @id
  `);
  // 補翻全文完成:換上整篇譯文、清掉預覽紀錄;token 是累加(預覽 + 補翻才是這篇的總花費)
  const markCompleted = db.prepare(`
    UPDATE entries SET content_translated = @content_translated, preview_segments = NULL,
      tokens_in = tokens_in + @tokens_in, tokens_out = tokens_out + @tokens_out, completed_at = @at
    WHERE id = @id AND translation_status = 'done' AND preview_segments IS NOT NULL
  `);
  const byUrlInFeed = db.prepare('SELECT * FROM entries WHERE feed_id = ? AND url = ? ORDER BY id DESC LIMIT 1');
  // 去掉 query / fragment 後相同也算同一篇:下游閱讀器(Miniflux)會把 utm_* 這類追蹤參數拿掉,
  // 它手上的網址常比來源 feed 給的短。不用 LIKE(網址裡的 % 與 _ 會被當萬用字元)。
  const byUrlLoose = db.prepare(`
    SELECT * FROM entries WHERE feed_id = @feed_id
      AND (url = @base OR substr(url, 1, length(@base) + 1) IN (@base || '?', @base || '#'))
    ORDER BY id DESC LIMIT 1
  `);
  const guidsByFeed = db.prepare('SELECT id, guid FROM entries WHERE feed_id = ?');
  const completedSince = db.prepare(
    'SELECT * FROM entries WHERE feed_id = ? AND completed_at >= ? ORDER BY completed_at DESC LIMIT 100',
  );
  const markError = db.prepare(`
    UPDATE entries SET translation_status = 'error', translation_error = @err,
      translation_retries = translation_retries + 1, translation_failed_at = @at
    WHERE id = @id
  `);
  const delByFeed = db.prepare('DELETE FROM entries WHERE feed_id = ?');
  const errorRetryCandidates = db.prepare(`
    SELECT * FROM entries
    WHERE feed_id = ? AND translation_status = 'error' AND translation_retries < ?
    ORDER BY COALESCE(translation_failed_at, 0), id
  `);
  const listErrors = db.prepare(`
    SELECT id, title, url, translation_error, translation_retries, translation_failed_at,
           published_at, created_at FROM entries
    WHERE feed_id = ? AND translation_status = 'error'
    ORDER BY COALESCE(published_at, created_at) DESC, id DESC
  `);
  const dismissError = db.prepare(`
    UPDATE entries SET translation_status = 'done', translation_error = NULL
    WHERE id = ? AND translation_status = 'error'
  `);
  const updateContent = db.prepare('UPDATE entries SET content_html = ? WHERE id = ?');
  const bumpFullText = db.prepare('UPDATE entries SET full_text_retries = full_text_retries + 1 WHERE id = ?');
  const clearFullText = db.prepare('UPDATE entries SET full_text_retries = 0 WHERE id = ?');
  const fullTextRetryable = db.prepare(`
    SELECT * FROM entries
    WHERE feed_id = ? AND url IS NOT NULL AND url != ''
      AND full_text_retries > 0 AND full_text_retries < ?
      AND translation_status != 'pending'
    ORDER BY id
  `);
  const resetToPending = db.prepare(
    "UPDATE entries SET translation_status='pending', translation_error=NULL WHERE id = ?",
  );
  // 手動「重翻」是使用者明確要求 → 連帶清掉這些文章的翻譯帳本,否則被重翻保險絲擋下的文章按了也沒用
  const clearLedgerForErrors = db.prepare(`
    DELETE FROM translation_ledger WHERE feed_id = @f AND (
      guid IN (SELECT guid FROM entries WHERE feed_id = @f AND translation_status = 'error')
      OR url IN (SELECT url FROM entries WHERE feed_id = @f AND translation_status = 'error' AND url IS NOT NULL)
    )
  `);
  const resetErrors = db.prepare(
    "UPDATE entries SET translation_status='pending', translation_error=NULL, translation_retries=0, translation_failed_at=NULL WHERE feed_id=? AND translation_status='error'",
  );
  const clearLedgerForFeed = db.prepare('DELETE FROM translation_ledger WHERE feed_id = ?');
  const resetAll = db.prepare(
    "UPDATE entries SET translation_status='pending', translation_error=NULL, full_text_retries=0, translation_retries=0, translation_failed_at=NULL WHERE feed_id=?",
  );
  // 保留最新 keep 篇(排序必須同 listByFeed,見上方 COALESCE 註記),其餘刪除 —— 防 entries 無限成長。
  // @protect = 來源本次還在列的 guid(JSON 陣列),一律不刪:「精選 / best-of」類 feed 會把
  // published_at 很舊的文章重新列出,光靠日期排序會把它排到 keep 之外 → 砍掉 → 下次抓取
  // 重插 → 重翻 → 再砍,每 15 分鐘燒一次 token(2026-09 Atlantic 事故,單篇被翻 85 次)。
  const pruneOld = db.prepare(`
    DELETE FROM entries WHERE feed_id = @feed_id
      AND guid NOT IN (SELECT value FROM json_each(@protect))
      AND id NOT IN (
        SELECT id FROM entries WHERE feed_id = @feed_id
        ORDER BY COALESCE(published_at, created_at) DESC, id DESC LIMIT @keep
      )
  `);

  return {
    /** 插入新條目;已存在則跳過。回傳 { inserted: bool, entry }(entry 用到才查:每輪每篇都會呼叫,不必次次撈整列內文) */
    upsertNew(entry, now) {
      const at = now ?? Date.now();
      const info = insertIgnore.run({
        feed_id: entry.feed_id,
        guid: entry.guid,
        url: entry.url ?? null,
        title: entry.title ?? null,
        author: entry.author ?? null,
        image_url: entry.image_url ?? null,
        content_html: entry.content_html ?? null,
        published_at: entry.published_at ?? null,
        created_at: at,
      });
      if (info.changes === 0 && entry.author) {
        backfillAuthor.run({ feed_id: entry.feed_id, guid: entry.guid, author: entry.author });
      }
      if (info.changes === 0 && entry.image_url) {
        backfillImage.run({ feed_id: entry.feed_id, guid: entry.guid, image_url: entry.image_url });
      }
      return {
        inserted: info.changes > 0,
        get entry() { return byGuid.get(entry.feed_id, entry.guid); },
      };
    },
    get(id) { return byId.get(id); },
    getByGuid(feedId, guid) { return byGuid.get(feedId, guid); },
    listByFeed(feedId, limit = 50) { return listByFeed.all(feedId, limit); },
    pendingByFeed(feedId) { return pendingByFeed.all(feedId); },
    countPending() { return countPending.get().n; },
    /** 各 feed 的狀態篇數:Map<feed_id, {pending, done, error}>(一次 GROUP BY,供列表附 counts) */
    statusCountsByFeed() {
      const out = new Map();
      for (const r of statusCounts.all()) {
        let c = out.get(r.feed_id);
        if (!c) { c = { pending: 0, done: 0, error: 0 }; out.set(r.feed_id, c); }
        c[r.status] = r.n;
      }
      return out;
    },
    markDone(id, { titleTranslated, contentTranslated, tokensIn = 0, tokensOut = 0, translatedAt, previewSegments = null }) {
      markDone.run({
        id,
        title_translated: titleTranslated ?? null,
        content_translated: contentTranslated ?? null,
        tokens_in: tokensIn,
        tokens_out: tokensOut,
        translated_at: translatedAt ?? Date.now(),
        preview_segments: Array.isArray(previewSegments) ? JSON.stringify(previewSegments) : null,
      });
      return byId.get(id);
    },
    /** 補翻全文完成(只對「done 且還是預覽」的文章生效);回傳是否有更新 */
    markCompleted(id, { contentTranslated, tokensIn = 0, tokensOut = 0, at }) {
      return markCompleted.run({
        id, content_translated: contentTranslated, tokens_in: tokensIn, tokens_out: tokensOut, at: at ?? Date.now(),
      }).changes > 0;
    },
    /** 依文章網址找(同網址多筆取最新) */
    getByUrl(feedId, url) {
      const exact = byUrlInFeed.get(feedId, url);
      if (exact) return exact;
      const base = String(url).replace(/[?#].*$/, '');
      return base ? byUrlLoose.get({ feed_id: feedId, base }) : undefined;
    },
    /**
     * 依 guid 的 SHA-256(hex)找。Miniflux 不留 guid 原文,只存它的雜湊(entries.hash),
     * 而本服務輸出 Atom 的 <id> 就是 guid —— 所以 Miniflux 那邊的 hash 可以直接拿來對。
     */
    getByGuidHash(feedId, hash) {
      const want = String(hash).toLowerCase();
      for (const r of guidsByFeed.all(feedId)) {
        if (createHash('sha256').update(r.guid).digest('hex') === want) return byId.get(r.id);
      }
      return undefined;
    },
    /** since 之後補翻完成的文章(RSS 輸出用) */
    completedSince(feedId, since) { return completedSince.all(feedId, since); },
    /** 標記翻譯失敗;失敗次數 +1 並記下時間(自動重試的上限 / 退避靠這兩欄) */
    markError(id, err, now) {
      markError.run({ id, err: String(err).slice(0, 500), at: now ?? Date.now() });
      return byId.get(id);
    },
    /**
     * 可自動重試的失敗文章:失敗次數未達 maxAttempts。最久沒試的排前面(升級前的舊 error
     * translation_failed_at 為 null → 最優先)。退避時間是否已到由呼叫端判斷(排程表在 pipeline)。
     */
    errorRetryCandidates(feedId, maxAttempts) {
      return errorRetryCandidates.all(feedId, maxAttempts);
    },
    /** 翻譯失敗的文章清單(給前端「N 失敗」badge 展開失敗原因用) */
    listErrorsByFeed(feedId) {
      return listErrors.all(feedId);
    },
    /** 放棄翻譯:失敗文章標成 done(譯文留空 → RSS 輸出退回原文),清掉錯誤、不再重試 */
    dismissError(id) {
      return dismissError.run(id).changes > 0;
    },
    /** 更新原文 HTML(供 fetch_article 抓到全文後覆蓋摘要) */
    updateContent(id, html) {
      updateContent.run(html, id);
      return byId.get(id);
    },
    /** 全文抓取失敗 +1(內文目前是摘要 fallback,等下次刷新補抓) */
    bumpFullTextFailure(id) {
      bumpFullText.run(id);
      return byId.get(id);
    },
    /** 全文抓到了 → 歸零失敗計數 */
    clearFullTextFailure(id) {
      clearFullText.run(id);
      return byId.get(id);
    },
    /**
     * 待補抓全文的條目:曾失敗(>0)但還沒用完次數(< maxAttempts)、有網址、已不在 pending
     * (pending 的下一輪翻譯本來就會抓,不必在這裡重複)。
     */
    fullTextRetryable(feedId, maxAttempts) {
      return fullTextRetryable.all(feedId, maxAttempts);
    },
    /** 單篇重設回 pending(供補抓到全文後重譯) */
    resetToPending(id) {
      return resetToPending.run(id).changes > 0;
    },
    /** 把某 feed 的 error 條目重設回 pending(供「重翻」);回傳重設筆數。手動重翻 = 失敗次數歸零,自動重試重新給滿額度 */
    resetErrorsToPending(feedId) {
      clearLedgerForErrors.run({ f: feedId });
      return resetErrors.run(feedId).changes;
    },
    /**
     * 把某 feed 的所有條目(含 done)重設回 pending(供「整 feed 重譯」);回傳重設筆數。
     * 一併歸零 full_text_retries —— 「整 feed 重譯」語意是全部重來,先前放棄補抓的也重新給機會。
     */
    resetAllToPending(feedId) {
      clearLedgerForFeed.run(feedId); // 同上:手動「全部重譯」不受保險絲限制
      return resetAll.run(feedId).changes;
    },
    deleteByFeed(feedId) { return delByFeed.run(feedId).changes; },
    /**
     * 只保留該 feed 最新 keep 篇(published_at 新→舊,同 listByFeed 排序);回傳刪除筆數。
     * protectGuids:來源還在列的 guid,不論多舊都不刪(防重插重翻迴圈)。
     */
    pruneByFeed(feedId, keep, protectGuids = []) {
      return pruneOld.run({ feed_id: feedId, keep, protect: JSON.stringify(protectGuids) }).changes;
    },
  };
}

// ─── usage(用量,單一資料源)─────────────────────────────────
function makeUsageDao(db) {
  const insert = db.prepare(`
    INSERT INTO usage (ts, feed_id, entry_id, model, input_tokens, output_tokens, cached_tokens, chars, uid, synced)
    VALUES (@ts, @feed_id, @entry_id, @model, @input_tokens, @output_tokens, @cached_tokens, @chars, @uid, @synced)
  `);
  // 待上傳(舊到新)
  const unsyncedRows = db.prepare(`
    SELECT u.id, u.uid, u.ts, u.model, u.input_tokens, u.output_tokens, u.cached_tokens, u.chars,
           f.source_url, e.title AS entry_title, e.url AS entry_url
    FROM usage u
    LEFT JOIN feeds f   ON f.id = u.feed_id
    LEFT JOIN entries e ON e.id = u.entry_id
    WHERE u.synced = 0 ORDER BY u.id LIMIT ?
  `);
  const unsyncedCount = db.prepare('SELECT COUNT(*) n FROM usage WHERE synced = 0');
  const setSynced = db.prepare('UPDATE usage SET synced = 1 WHERE id IN (SELECT value FROM json_each(?))');
  const resetSynced = db.prepare('UPDATE usage SET synced = (model IS ?)');
  const clearAll = db.prepare('DELETE FROM usage');
  const statsRange = db.prepare(`
    SELECT COUNT(*) calls,
           COALESCE(SUM(input_tokens),0)  input_tokens,
           COALESCE(SUM(output_tokens),0) output_tokens,
           COALESCE(SUM(cached_tokens),0) cached_tokens
    FROM usage WHERE ts >= @from AND ts < @to
  `);
  // 註:逐日 / 逐模型彙總不在 DAO 做 —— /api/usage 需要逐列算費用(計價覆蓋),
  // 只能掃 getRaw 邊掃邊彙總;DAO 再留一套 GROUP BY 版本就是同一份事實雙實作,必 drift。
  // CSV 用:原始列 join feed 標題 / entry 標題
  const rawRows = db.prepare(`
    SELECT u.ts, u.feed_id, u.model, u.input_tokens, u.output_tokens, u.cached_tokens,
           f.title AS feed_title, e.title AS entry_title, e.url AS entry_url
    FROM usage u
    LEFT JOIN feeds f   ON f.id = u.feed_id
    LEFT JOIN entries e ON e.id = u.entry_id
    WHERE u.ts >= @from AND u.ts < @to ORDER BY u.ts
  `);
  // 明細(新到舊),支援分頁,供用量頁「明細」表顯示時間 + 模型
  const recentRows = db.prepare(`
    SELECT u.ts, u.model, u.input_tokens, u.output_tokens, u.cached_tokens,
           f.title AS feed_title, e.title AS entry_title
    FROM usage u
    LEFT JOIN feeds f   ON f.id = u.feed_id
    LEFT JOIN entries e ON e.id = u.entry_id
    WHERE u.ts >= @from AND u.ts < @to ORDER BY u.ts DESC LIMIT @limit OFFSET @offset
  `);

  return {
    /** 記一筆用量。usage 形狀 = translateBatch 回傳的 { inputTokens, outputTokens, cachedTokens } */
    log({ ts, feedId = null, entryId = null, model = null, usage = {} }) {
      insert.run({
        ts: ts ?? Date.now(),
        feed_id: feedId,
        entry_id: entryId,
        model,
        input_tokens: usage.inputTokens ?? 0,
        output_tokens: usage.outputTokens ?? 0,
        cached_tokens: usage.cachedTokens ?? 0,
        chars: usage.chars ?? 0,
        uid: randomUUID(),
        synced: model === FREE_USAGE_MODELS.opencc ? 1 : 0, // OpenCC 沒有用量可言,不上傳
      });
    },
    getUnsynced(limit) {
      return unsyncedRows.all(limit);
    },
    countUnsynced() {
      return unsyncedCount.get().n;
    },
    markSynced(ids) {
      setSynced.run(JSON.stringify(ids));
    },
    /** 全部重新排入上傳(OpenCC 除外) */
    markAllUnsynced() {
      resetSynced.run(FREE_USAGE_MODELS.opencc);
    },
    getStats({ from = 0, to = Number.MAX_SAFE_INTEGER } = {}) {
      return statsRange.get({ from, to });
    },
    getRaw({ from = 0, to = Number.MAX_SAFE_INTEGER } = {}) {
      return rawRows.all({ from, to });
    },
    /** 用量明細分頁(含時間 + 模型 + feed 標題),新到舊 */
    getRecords({ from = 0, to = Number.MAX_SAFE_INTEGER, limit = 50, offset = 0 } = {}) {
      return recentRows.all({ from, to, limit, offset });
    },
    /** 清空所有用量紀錄。回傳刪除筆數。 */
    clear() {
      return clearAll.run().changes;
    },
  };
}

// ─── translation_ledger(重翻保險絲的帳本)───────────────────
// 只有兩個問題要答:「這篇最近被成功翻過幾次」與「記一筆」。識別用 guid 或 url 任一相符 ——
// 來源 guid 不穩(每次抓取都變)時,url 通常還是同一個,兩個都比才擋得住那類重翻。
function makeLedgerDao(db) {
  const insert = db.prepare('INSERT INTO translation_ledger (feed_id, guid, url, ts) VALUES (@feed_id, @guid, @url, @ts)');
  const count = db.prepare(`
    SELECT COUNT(*) n FROM translation_ledger
    WHERE feed_id = @feed_id AND ts > @since AND (guid = @guid OR (@url IS NOT NULL AND url = @url))
  `);
  const prune = db.prepare('DELETE FROM translation_ledger WHERE ts < ?');
  return {
    record({ feedId, guid, url = null, ts }) {
      insert.run({ feed_id: feedId, guid, url: url || null, ts: ts ?? Date.now() });
    },
    countSince({ feedId, guid, url = null, since }) {
      return count.get({ feed_id: feedId, guid, url: url || null, since }).n;
    },
    pruneBefore(ts) { return prune.run(ts).changes; },
  };
}

// ─── logs(翻譯 / 事件紀錄)─────────────────────────────────
function makeLogsDao(db) {
  const insert = db.prepare(`
    INSERT INTO logs (ts, level, category, message, feed_id, detail)
    VALUES (@ts, @level, @category, @message, @feed_id, @detail)
  `);
  const pruneStmt = db.prepare('DELETE FROM logs WHERE ts < ?');
  const clearStmt = db.prepare('DELETE FROM logs');

  // query / count 共用的過濾條件(單一資料源)。加 l. 前綴:JOIN feeds 後欄位可能撞名,一律鎖定 logs 表。
  // 關鍵字裡的 % 與 _ 是字面字元(搜「100%」不該變成萬用字元)→ 跳脫後才包 %…%
  function logFilter({ from = 0, to = Number.MAX_SAFE_INTEGER, level = null, category = null, q = null } = {}) {
    const where = ['l.ts >= @from', 'l.ts < @to'];
    const params = { from, to };
    if (level) { where.push('l.level = @level'); params.level = level; }
    if (category) { where.push('l.category = @category'); params.category = category; }
    if (q) {
      where.push("(l.message LIKE @q ESCAPE '\\' OR l.detail LIKE @q ESCAPE '\\' OR f.title LIKE @q ESCAPE '\\')");
      params.q = `%${String(q).replace(/[\\%_]/g, '\\$&')}%`;
    }
    return { where: where.join(' AND '), params };
  }

  return {
    /** 寫一筆 log */
    append({ ts, level = 'info', category = 'system', message, feedId = null, detail = null }) {
      insert.run({
        ts: ts ?? Date.now(),
        level, category,
        message: String(message ?? ''),
        feed_id: feedId,
        detail: detail == null ? null : (typeof detail === 'string' ? detail : JSON.stringify(detail)),
      });
    },
    /** 查詢:可依 level / category / 關鍵字(訊息、細節、feed 標題)過濾,新到舊,支援分頁 */
    query({ limit = 50, offset = 0, ...filter } = {}) {
      const { where, params } = logFilter(filter);
      return db.prepare(
        `SELECT l.*, f.title AS feed_title FROM logs l
         LEFT JOIN feeds f ON f.id = l.feed_id
         WHERE ${where} ORDER BY l.ts DESC LIMIT @limit OFFSET @offset`,
      ).all({ ...params, limit, offset });
    },
    /** 符合過濾條件的總筆數(分頁用);條件與 query 共用 logFilter,頁數不會對不上 */
    count(filter = {}) {
      const { where, params } = logFilter(filter);
      return db.prepare(
        `SELECT COUNT(*) n FROM logs l LEFT JOIN feeds f ON f.id = l.feed_id WHERE ${where}`,
      ).get(params).n;
    },
    /** 刪除早於指定時間的 log(保留天數用);回傳刪除筆數 */
    pruneBefore(ts) {
      return pruneStmt.run(ts).changes;
    },
    /** 清空所有 log。回傳刪除筆數。 */
    clear() {
      return clearStmt.run().changes;
    },
  };
}
