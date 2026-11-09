// dsh-timer 的接线测试：单例守卫 + 两处循环定时器的 unref。
// 这里不再有「到点比 HH:MM、写 state.fired」那类用例——那条路径已整个摘掉；
// 周期规则的行为在 schedule.test.mjs，一次性提醒在 remind.test.mjs。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply } from '../lib/index.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mkDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-timer-test-'));

function harness({ tickSeconds = 60 } = {}) {
  const dir = mkDir();
  const disposers = [];
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: { get: () => undefined },
    get: () => undefined,
    provide() {},
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
      return dispose;
    },
  };
  apply(ctx, {
    enabled: true,
    stateDbPath: path.join(dir, 'timer.db'),
    tickSeconds,
  });
  return {
    async stop() {
      disposers.forEach((dispose) => dispose());
      // 等可能在跑的 scan 收尾
      await sleep(200);
    },
  };
}

test('同进程第二次 apply 会被拒', async (t) => {
  const h1 = harness();
  t.after(() => h1.stop());

  assert.throws(
    () => harness(),
    /dsh-timer 已在当前进程注册过，请检查是否重复加载或热重载残留/,
  );
});

test('两处循环定时器都 unref，不单独把宿主钉住', () => {
  const dir = mkDir();
  const created = [];
  const origin = globalThis.setInterval;
  globalThis.setInterval = (fn, ms) => {
    const handle = origin(fn, ms);
    created.push(handle);
    return handle;
  };
  const disposers = [];
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: { get: () => undefined },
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
      stateDbPath: path.join(dir, 'timer.db'),
      tickSeconds: 60,
    });
    assert.equal(created.length, 2, 'schedule 扫描 + 提醒扫描 两个循环都要建出来');
    for (const handle of created) {
      assert.equal(handle.hasRef(), false, '定时器句柄该是 unref 过的');
    }
  } finally {
    globalThis.setInterval = origin;
    disposers.forEach((dispose) => dispose());
  }
});
