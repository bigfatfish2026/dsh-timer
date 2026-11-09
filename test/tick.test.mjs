// dsh-timer 的 tick 行为测试：只测去重和重入，不碰真实会话。
// 用假 ctx 把 apply 跑起来，靠真实计时器等几秒，所以整个文件跑十几秒是正常的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply } from '../lib/index.js';

const pad = (n) => String(n).padStart(2, '0');
const nowStamp = () => {
  const d = new Date();
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mkStatePath = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-timer-test-')), 'timer.state.json');

function harness({ tasks, tickSeconds, followupDelay = 0, statePath = mkStatePath(), applyFn = apply }) {
  const calls = [];
  const disposers = [];
  const agent = {
    status: 'idle',
    async followup(msg) {
      calls.push(msg.content[0].text);
      if (followupDelay) await sleep(followupDelay);
    },
  };
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: { get: () => agent },
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
      return dispose;
    },
  };
  applyFn(ctx, { enabled: true, sessionId: 'session-test', statePath, tickSeconds, tasks });
  return {
    calls,
    statePath,
    async stop() {
      disposers.forEach((dispose) => dispose());
      // 等可能在跑的 tick 收尾，模块级重入锁不该被下一个用例继承
      await sleep(1500);
    },
  };
}

const task = (prompt) => ({ at: nowStamp(), prompt, days: [], once: false });

// 用例靠真实时钟匹配 HH:MM，跑 2~4 秒。贴到分钟末尾就开始，at 会当场对不上。
async function alignMinute(needMs) {
  const s = new Date().getSeconds();
  if ((60 - s) * 1000 < needMs + 800) await sleep((61 - s) * 1000);
}

test('同一个 at 有两条任务时，各只触发一次', async (t) => {
  await alignMinute(3000);
  const h = harness({ tickSeconds: 1, tasks: [task('第一条'), task('第二条')] });
  t.after(() => h.stop());

  await sleep(2400); // 1 秒间隔，至少 3 次 tick

  assert.deepEqual(h.calls.slice().sort(), ['第一条', '第二条'].sort());
  const state = JSON.parse(fs.readFileSync(h.statePath, 'utf8'));
  const keys = Object.keys(state.fired);
  assert.equal(keys.length, 2, `fired 应有 2 个键，实际 ${keys.length}`);
  for (const key of keys) assert.ok(key.startsWith(`${today()}|`), `键前缀不对：${key}`);
});

test('followup 慢于 tick 间隔时只发一次', async (t) => {
  await alignMinute(4000);
  const h = harness({ tickSeconds: 1, followupDelay: 1200, tasks: [task('慢的')] });
  t.after(() => h.stop());

  await sleep(3600); // followup 跨度盖住 3 个 tick 边界

  assert.equal(h.calls.length, 1, `应只发 1 次，实际 ${h.calls.length} 次`);
  const state = JSON.parse(fs.readFileSync(h.statePath, 'utf8'));
  assert.equal(Object.keys(state.fired).length, 1);
});

test('密集 tick（1 秒间隔跑 4 秒）只触发一次', async (t) => {
  await alignMinute(5000);
  const h = harness({ tickSeconds: 1, tasks: [task('密集')] });
  t.after(() => h.stop());

  await sleep(4200);

  assert.equal(h.calls.length, 1, `应只发 1 次，实际 ${h.calls.length} 次`);
});

test('老 state 的旧键：升级当天补触发一次，且不顶掉新键', async (t) => {
  // 模拟升级前的旧键「天|HH:MM」，正好命中本用例任务的 at
  await alignMinute(3000);
  const statePath = mkStatePath();
  fs.writeFileSync(
    statePath,
    JSON.stringify({ fired: { [`${today()}|${nowStamp()}`]: 'deadbeefdead' }, done: {} }),
  );
  const h = harness({ tickSeconds: 1, tasks: [task('升级日')], statePath });
  t.after(() => h.stop());

  await sleep(2400);

  // 旧键的取值跟新键格式对不上，读不到 → 当天会补触发一次，这是升级代价
  assert.equal(h.calls.length, 1, `升级当天应正好补触发 1 次，实际 ${h.calls.length} 次`);

  const keys = Object.keys(JSON.parse(fs.readFileSync(statePath, 'utf8')).fired);
  assert.equal(keys.length, 2, `旧键应保留、新键应写入，实际 ${keys.length} 个键`);
  const legacy = keys.filter((k) => k.split('|').length === 2);
  const fresh = keys.filter((k) => k.split('|').length === 3);
  assert.equal(legacy.length, 1, '当天旧键应保留');
  assert.equal(fresh.length, 1, '新键应是 天|HH:MM|doneKey 三段');
});

test('锁超时后能恢复扫描', async (t) => {
  // 独立的模块实例，把上限压到 400ms；不影响上面「慢 followup 不重发」那条（默认 60 秒）
  process.env.DSH_TIMER_LOCK_TIMEOUT_MS = '400';
  const fast = await import('../lib/index.js?lock-timeout-test');
  delete process.env.DSH_TIMER_LOCK_TIMEOUT_MS;

  await alignMinute(5000);

  const calls = [];
  const warns = [];
  let n = 0;
  const agent = {
    status: 'idle',
    async followup(msg) {
      n += 1;
      calls.push(msg.content[0].text);
      if (n === 1) await sleep(2200); // 第一轮卡住，远超 1 秒 tick + 400ms 上限
    },
  };
  const disposers = [];
  const ctx = {
    logger: { info() {}, error() {}, warn: (...a) => warns.push(a.join(' ')) },
    agents: { get: () => agent },
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
      return dispose;
    },
  };
  const statePath = mkStatePath();
  fast.apply(ctx, { enabled: true, sessionId: 'session-test', statePath, tickSeconds: 1, tasks: [task('超时')] });
  t.after(async () => {
    disposers.forEach((dispose) => dispose());
    await sleep(2500);
  });

  await sleep(3200);

  assert.ok(calls.length >= 2, `超时后应强制释放并恢复扫描（会重发一次），实际 ${calls.length} 次`);
  assert.ok(
    warns.some((w) => w.includes('强制释放')),
    `应有强制释放的 warn，实际：${JSON.stringify(warns)}`,
  );
});

test('同进程第二次 apply 会被拒', async (t) => {
  const h1 = harness({ tickSeconds: 1, tasks: [] }); // 空 tasks 也会占住单例位
  t.after(() => h1.stop());

  assert.throws(
    () => harness({ tickSeconds: 1, tasks: [] }),
    /dsh-timer 已在当前进程注册过，请检查是否重复加载或热重载残留/,
  );
});

test('三处循环定时器都 unref，不单独把宿主钉住', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-timer-unref-'));
  const created = [];
  const origin = globalThis.setInterval;
  globalThis.setInterval = (fn, ms) => {
    const handle = origin(fn, ms);
    created.push(handle);
    return handle;
  };
  const disposers = [];
  const agent = { status: 'idle', async followup() {} };
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: { get: () => agent },
    get: () => undefined,
    provide() {},
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
      return dispose;
    },
  };
  try {
    apply(ctx, {
      enabled: true,
      sessionId: 'session-unref',
      statePath: path.join(dir, 'timer.state.json'),
      stateDbPath: path.join(dir, 'timer.db'),
      tickSeconds: 60,
      tasks: [{ at: '23:59', prompt: '提醒一句就算跑了' }],
    });
    assert.equal(created.length, 3, 'schedule 扫描 + tasks tick + 提醒扫描 三个循环都要建出来');
    for (const handle of created) {
      assert.equal(handle.hasRef(), false, '定时器句柄该是 unref 过的');
    }
  } finally {
    globalThis.setInterval = origin;
    disposers.forEach((dispose) => dispose());
  }
});
