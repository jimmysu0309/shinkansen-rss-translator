// server.js — 進入點:開 DB、載入 .env、註冊靜態前端、排程、listen。
//
// 環境變數:
//   DB_PATH          SQLite 檔路徑(預設 data/shinkansen-feed.sqlite)
//   PORT             監聽埠(預設 8088)
//   POLL_CRON        首次啟動的預設更新頻率(僅當 DB 尚未設過時採用;之後以 web 設定為準)
//   AUTH_PASSWORD    網頁介面與 API 的 Basic Auth 密碼;不設 = 不認證(僅限受信任內網)
//
// 註:Gemini 金鑰改由 web 介面「設定」頁輸入(存 SQLite),不再讀環境變數。

import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import cron from 'node-cron';
import { createDb } from './db/index.js';
import { backupDb } from './db/backup.js';
import { buildServer, registerStatic, DEFAULT_LOG_RETENTION_DAYS, DEFAULT_POLL_CRON } from './web/server.js';
import { processAllFeeds, pruneLogs } from './pipeline/run.js';
import { createUsageSync } from './usage-sync.js';
import { createShutdown } from './shutdown.js';

// 載入 .env(沒有也不報錯)—— 只為 PORT / DB_PATH / 初始 POLL_CRON
const envPath = fileURLToPath(new URL('../.env', import.meta.url));
if (existsSync(envPath) && typeof process.loadEnvFile === 'function') process.loadEnvFile(envPath);

const DB_PATH = process.env.DB_PATH || fileURLToPath(new URL('../data/shinkansen-feed.sqlite', import.meta.url));
const PORT = Number(process.env.PORT) || 8088;

if (!existsSync(dirname(DB_PATH))) mkdirSync(dirname(DB_PATH), { recursive: true });

const ctx = createDb(DB_PATH);
const usageSync = createUsageSync(ctx);

const retention = () => ctx.settings.get('logRetentionDays', DEFAULT_LOG_RETENTION_DAYS);
const resolveKey = () => ctx.settings.get('apiKey', '');

// 更新頻率來源:web 設定 > 環境變數 POLL_CRON(僅初始預設)> 內建預設
const initialCron = ctx.settings.get('pollCron', process.env.POLL_CRON ?? DEFAULT_POLL_CRON);

// ─── 可重排的排程 ───
let pollTask = null;
function applyPollCron(cronStr) {
  if (pollTask) { pollTask.stop(); pollTask = null; }
  if (!cronStr) { app.log.info('自動更新:已關閉'); return; }
  if (!cron.validate(cronStr)) { app.log.warn(`無效的 cron:${cronStr},略過`); return; }
  pollTask = cron.schedule(cronStr, async () => {
    app.log.info('排程觸發:處理所有 feed');
    try {
      const results = await processAllFeeds(ctx, { apiKey: resolveKey() });
      if (results === null) { app.log.info('上一輪還在處理,略過本次排程'); return; }
      app.log.info({ results }, '排程完成');
      pruneLogs(ctx, retention());
    } catch (err) {
      app.log.error({ err }, '排程失敗');
    }
  });
  app.log.info(`自動更新已排程:${cronStr}`);
}

// buildServer 需要 onPollCronChange(設定頁改頻率時即時重排)
const app = buildServer(ctx, {
  logger: true,
  usageSync,
  onPollCronChange: applyPollCron,
  authPassword: process.env.AUTH_PASSWORD || '',
  // 閱讀器訂閱用的網址前綴(例:與 Miniflux 同一個 Docker 網路時設 http://shinkansen-rss:8088)。
  // 沒設就用目前請求的網址(瀏覽器網址列那個)。
  feedUrlBase: process.env.FEED_URL_BASE || '',
});
await registerStatic(app);
if (!process.env.AUTH_PASSWORD) {
  app.log.warn('未設定 AUTH_PASSWORD:網頁介面與 API 無認證,僅建議在受信任內網使用');
}

// 啟動清理 log
const pruned = pruneLogs(ctx, retention());
if (pruned) app.log.info(`啟動清理:刪除 ${pruned} 筆過期 log`);

applyPollCron(initialCron);

// log 清理獨立排程(每日 03:30):不能綁在 pollCron 上,否則關閉自動更新後 log 無限累積
cron.schedule('30 3 * * *', () => {
  const n = pruneLogs(ctx, retention());
  if (n) app.log.info(`每日清理:刪除 ${n} 筆過期 log`);
});

// 用量上傳:每分鐘看一次有沒有待送的紀錄(沒連結伺服器時直接返回,不連線)
cron.schedule('* * * * *', () => usageSync.tick());

// 每日 04:00 自動備份 DB 到 data/backups/(留 7 份輪替)
cron.schedule('0 4 * * *', async () => {
  try {
    const r = await backupDb(ctx.db, DB_PATH);
    if (r) {
      ctx.logs.append({ level: 'info', category: 'system', message: `自動備份完成:${r.path}${r.removed ? `(輪替刪除 ${r.removed} 份)` : ''}` });
      app.log.info(`自動備份完成:${r.path}`);
    }
  } catch (err) {
    ctx.logs.append({ level: 'error', category: 'system', message: '自動備份失敗', detail: String(err?.message || err) });
    app.log.error({ err }, '自動備份失敗');
  }
});

// 收到 docker stop(SIGTERM)/ Ctrl-C(SIGINT):停排程 → 關 HTTP → 關 DB(收 WAL)→ 結束。
// 進行中的翻譯不等(可能要數十分鐘):該篇留在 pending,重啟後下一輪自動補翻。
const shutdown = createShutdown({
  log: { info: (m) => app.log.info(m), error: (m) => app.log.error(m) },
  steps: [
    ['停止排程', () => { for (const task of cron.getTasks().values()) task.stop(); }],
    ['關閉 HTTP', () => app.close()],
    ['關閉資料庫', () => ctx.db.close()],
  ],
});
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

await app.listen({ port: PORT, host: '0.0.0.0' });
console.log(`Shinkansen RSS Translator 已啟動:http://localhost:${PORT}  (DB: ${DB_PATH})`);
