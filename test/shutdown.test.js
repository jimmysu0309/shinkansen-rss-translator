// 關機收尾(shutdown.js)測試(離線)。
//
// 訊號層次:
//   ✓ 步驟依序執行後以 0 結束;單一步驟丟錯不擋後面;重複訊號只跑一次;卡住逾時以 1 強制結束
//   ✗ 不驗:真的收 SIGTERM、真的結束行程(server.js entry 接線,部署時 docker stop 實測)
import { describe, it, expect } from 'vitest';
import { createShutdown } from '../src/shutdown.js';

const quiet = { info() {}, error() {} };

describe('createShutdown', () => {
  it('步驟依序執行(等前一步的 promise),最後 exit(0)', async () => {
    const order = [];
    const codes = [];
    const shutdown = createShutdown({
      log: quiet, exit: (c) => codes.push(c),
      steps: [
        ['a', async () => { await new Promise((r) => setTimeout(r, 10)); order.push('a'); }],
        ['b', () => order.push('b')],
      ],
    });
    await shutdown('SIGTERM');
    expect(order).toEqual(['a', 'b']);
    expect(codes).toEqual([0]);
  });

  it('某一步丟錯 → 記錄後繼續跑後面的步驟', async () => {
    const order = [];
    const errors = [];
    const codes = [];
    const shutdown = createShutdown({
      log: { info() {}, error: (m) => errors.push(m) }, exit: (c) => codes.push(c),
      steps: [['壞掉', () => { throw new Error('boom'); }], ['關 DB', () => order.push('db')]],
    });
    await shutdown();
    expect(order).toEqual(['db']);
    expect(errors.join()).toContain('壞掉');
    expect(codes).toEqual([0]);
  });

  it('重複收到訊號只跑一次', async () => {
    let runs = 0;
    const codes = [];
    const shutdown = createShutdown({ log: quiet, exit: (c) => codes.push(c), steps: [['x', () => { runs++; }]] });
    await Promise.all([shutdown('SIGTERM'), shutdown('SIGINT')]);
    expect(runs).toBe(1);
    expect(codes).toEqual([0]);
  });

  it('步驟卡住 → 逾時以 1 強制結束', async () => {
    const codes = [];
    const shutdown = createShutdown({
      log: quiet, exit: (c) => codes.push(c), timeoutMs: 20,
      steps: [['卡住', () => new Promise(() => {})]],
    });
    shutdown('SIGTERM'); // 不 await:這一步永遠不會結束
    await new Promise((r) => setTimeout(r, 60));
    expect(codes).toEqual([1]);
  });
});
