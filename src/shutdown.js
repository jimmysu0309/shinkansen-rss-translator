// shutdown.js — 收到 SIGTERM / SIGINT 時依序收尾再結束。
//
// 為什麼需要:容器裡 node 是 PID 1,核心不會替 PID 1 套用訊號的預設動作,沒掛 handler 的話
// `docker stop` 送的 SIGTERM 會被忽略 → 乾等 10 秒後被 SIGKILL。每次部署都多等 10 秒,
// 而且是硬砍:進行中的請求斷線、SQLite 沒機會收 WAL。
//
// 訊號層次:
//   ✓ 步驟依序執行、單一步驟失敗不擋後面的、重複訊號只跑一次、逾時強制結束
//   ✗ 不驗:真的收訊號與真的結束行程(server.js entry 接線;部署時 docker stop 實測)

/**
 * @param {object} args
 * @param {Array<[string, () => any]>} args.steps 依序執行的收尾步驟 [名稱, 函式]
 * @param {(code:number)=>void} [args.exit] 結束行程(測試注入)
 * @param {{info:Function, error:Function}} [args.log]
 * @param {number} [args.timeoutMs] 收尾總時限;卡住就以代碼 1 強制結束(須短於 docker stop 的 10 秒)
 * @returns {(signal?:string)=>Promise<void>}
 */
export function createShutdown({ steps, exit = (code) => process.exit(code), log = console, timeoutMs = 8000 }) {
  let started = false;
  return async function shutdown(signal = '') {
    if (started) return;
    started = true;
    log.info(`收到 ${signal || '結束訊號'},開始收尾`);
    const timer = setTimeout(() => {
      log.error('收尾逾時,強制結束');
      exit(1);
    }, timeoutMs);
    timer.unref?.();
    for (const [name, fn] of steps) {
      try {
        await fn();
      } catch (err) {
        log.error(`收尾步驟失敗(${name}):${err?.message || err}`);
      }
    }
    clearTimeout(timer);
    exit(0);
  };
}
