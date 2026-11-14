// 「叫醒鱼鱼自己」那条提醒（timer_remind 的 mode='self'）的测试：
// followup 参数形状、agent 不在时降级发 QQ、不传 mode 行为不变、老库补 kind 列。
// 时钟、sender、agent 全部注入，不碰真实 QQ、不靠等待。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  createReminderService,
  parseMode,
  REMINDER_TABLE,
} from '../lib/remind.js';
import { createWaker, pickMainSession } from '../lib/wake.js';

const mkDbPath = () =>
  path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-timer-wake-')), 'timer.db');

const silentLogger = () => {
  const logs = { info: [], warn: [], error: [] };
  return {
    logs,
    logger: {
      info: (...a) => logs.info.push(a.join(' ')),
      warn: (...a) => logs.warn.push(a.join(' ')),
      error: (...a) => logs.error.push(a.join(' ')),
    },
  };
};

/** 2026-11-10 17:00 本地时间的毫秒数：约定即「现在」。 */
const T0 = new Date(2026, 10, 10, 17, 0, 0).getTime();
const at = (h, m, s = 0) => new Date(2026, 10, 10, h, m, s).getTime();

const MAIN_SESSION = 'session-main';
const PREFS = {
  sessionIds: {
    'qqbot:1905918172:c2c:OWNER': MAIN_SESSION,
    'qqbot:1905918172:group:GRP': 'session-group',
  },
};

function harness({ dbPath = mkDbPath(), agentLive = true, maxAttempts = 3, retryBaseMs = 0 } = {}) {
  let clock = T0;
  const sentCalls = [];
  const followups = [];
  const { logger, logs } = silentLogger();
  const sender = {
    async send(target, text) {
      sentCalls.push({ target, text });
      return { ok: true };
    },
  };
  const agents = {
    get: (sessionId) =>
      agentLive && sessionId === MAIN_SESSION
        ? { followup: (message) => followups.push(message) }
        : undefined,
  };
  const waker = createWaker({ agents, prefs: () => PREFS, log: logger });
  const service = createReminderService({
    dbPath,
    logger,
    sender,
    waker,
    now: () => clock,
    graceMs: 0,
    catchUp: true,
    maxAttempts,
    retryBaseMs,
    defaultTarget: 'c2c:OWNER',
  });
  return {
    service,
    dbPath,
    sentCalls,
    followups,
    logs,
    setClock: (ms) => {
      clock = ms;
    },
    advance: (ms) => {
      clock += ms;
    },
    stop: () => service.dispose(),
  };
}

/* ── mode='self' ──────────────────────────────────────────────────── */

test('mode=self：到点走 agent.followup，UserMessage 形状对，不发 QQ', async () => {
  const h = harness();
  const row = h.service.create({ when: '18:00', text: '去把 timer 的日志清一下', mode: 'self' });
  assert.equal(row.kind, 'self');
  assert.equal(h.service.list()[0].kind, 'self');

  assert.equal(await h.service.scan(), 0); // 还没到点
  assert.equal(h.followups.length, 0);

  h.setClock(at(18, 0));
  assert.equal(await h.service.scan(), 1);
  assert.equal(h.sentCalls.length, 0);
  assert.equal(h.followups.length, 1);

  const message = h.followups[0];
  assert.deepEqual(Object.keys(message).sort(), ['content', 'id', 'role', 'source']);
  assert.equal(message.role, 'user');
  assert.match(message.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.deepEqual(message.content, [{ type: 'text', text: '去把 timer 的日志清一下' }]);
  assert.deepEqual(message.source, { kind: 'dsh-timer' });

  assert.equal(h.service.list().length, 0); // 叫醒成功即删行
  h.stop();
});

test('mode=self：agent 取不到时退避重试，耗尽后降级发 QQ 且正文带前缀', async () => {
  const h = harness({ agentLive: false, maxAttempts: 2, retryBaseMs: 1000 });
  const row = h.service.create({ when: '18:00', text: '检查磁盘', mode: 'self' });
  h.setClock(at(18, 0));

  assert.equal(await h.service.scan(), 0);
  assert.equal(h.sentCalls.length, 0);
  let item = h.service.list()[0];
  assert.equal(item.state, 'pending');
  assert.equal(item.attempts, 1);
  assert.ok(item.lastError.includes('main session agent not live'));

  // 退避没到：不试
  h.advance(500);
  assert.equal(await h.service.scan(), 0);
  assert.equal(h.sentCalls.length, 0);

  // 第二次到上限：降级发给主人（重试已晚于时点，正文带补发前缀）
  h.advance(600);
  assert.equal(await h.service.scan(), 1);
  assert.equal(h.sentCalls.length, 1);
  assert.equal(h.sentCalls[0].target, 'c2c:OWNER');
  assert.equal(h.sentCalls[0].text.startsWith('[叫醒失败，鱼鱼自己那条提醒]'), true);
  assert.ok(h.sentCalls[0].text.includes('检查磁盘'));
  assert.equal(h.followups.length, 0);
  assert.equal(h.service.list().length, 0); // 降级成功后也删行，不留垃圾
  assert.ok(h.logs.warn.some((line) => line.includes('降级发 QQ')));
  h.stop();
});

/* ── 老行为不变 ───────────────────────────────────────────────────── */

test('不传 mode：仍按 owner 直接发 QQ，绝不碰 followup', async () => {
  const h = harness();
  const row = h.service.create({ when: '18:00', text: '去换 GitHub PAT' });
  assert.equal(row.kind, 'owner');
  assert.equal(row.target, 'c2c:OWNER');

  h.setClock(at(18, 0));
  assert.equal(await h.service.scan(), 1);
  assert.deepEqual(h.sentCalls, [{ target: 'c2c:OWNER', text: '去换 GitHub PAT' }]);
  assert.equal(h.followups.length, 0);
  assert.equal(h.service.list().length, 0);
  h.stop();
});

test('mode 解析：空 = owner，只认 owner/self', () => {
  assert.equal(parseMode(undefined), 'owner');
  assert.equal(parseMode(''), 'owner');
  assert.equal(parseMode('SELF'), 'self');
  assert.equal(parseMode('owner'), 'owner');
  assert.throws(() => parseMode('qq'), (error) => error.code === 'BAD_MODE');
});

/* ── 主会话挑选 ───────────────────────────────────────────────────── */

test('pickMainSession：取 c2c 那条，没有 c2c 抛错，多于一条拒绝瞎猜', () => {
  assert.equal(pickMainSession(PREFS), MAIN_SESSION);
  assert.throws(
    () => pickMainSession({ sessionIds: { 'qqbot:1:group:G': 'session-g' } }),
    (error) => error.code === 'NO_MAIN_SESSION',
  );
  assert.throws(
    () =>
      pickMainSession({
        sessionIds: { 'qqbot:1:c2c:A': 'session-a', 'qqbot:1:c2c:B': 'session-b' },
      }),
    (error) => error.code === 'AMBIGUOUS_MAIN_SESSION',
  );
});

/* ── 老库迁移 ─────────────────────────────────────────────────────── */

test('迁移：老表没有 kind 列时幂等补上，老行落 owner', () => {
  const dbPath = mkDbPath();
  const db = new DatabaseSync(dbPath);
  db.exec(
    `CREATE TABLE ${REMINDER_TABLE} (
       id TEXT PRIMARY KEY,
       dueAt TEXT NOT NULL,
       whenRaw TEXT NOT NULL,
       text TEXT NOT NULL,
       target TEXT NOT NULL,
       createdAt TEXT NOT NULL,
       state TEXT NOT NULL,
       attempts INTEGER NOT NULL DEFAULT 0,
       nextAttemptAt TEXT,
       lastError TEXT,
       sentAt TEXT
     )`,
  );
  db.prepare(
    `INSERT INTO ${REMINDER_TABLE}(id, dueAt, whenRaw, text, target, createdAt, state, attempts)
     VALUES ('rem_old', '2026-11-11T10:00:00.000Z', '18:00', '老提醒', 'c2c:OWNER', '2026-11-10T09:00:00.000Z', 'pending', 0)`,
  ).run();
  db.close();

  const { logger } = silentLogger();
  const service = createReminderService({
    dbPath,
    logger,
    sender: { send: async () => ({ ok: true }) },
    defaultTarget: 'c2c:OWNER',
  });
  try {
    const items = service.list();
    assert.equal(items.length, 1);
    assert.equal(items[0].kind, 'owner'); // 老行按默认值
  } finally {
    service.dispose();
  }

  // 再开一次不重复加列（幂等）
  const again = createReminderService({
    dbPath,
    logger,
    sender: { send: async () => ({ ok: true }) },
    defaultTarget: 'c2c:OWNER',
  });
  again.dispose();

  const check = new DatabaseSync(dbPath);
  const columns = check.prepare(`PRAGMA table_info(${REMINDER_TABLE})`).all();
  check.close();
  assert.equal(columns.filter((column) => column.name === 'kind').length, 1);
});

/* ── 工具层 ───────────────────────────────────────────────────────── */

test('工具层：timer_remind 收 mode，list 文本区分「发给主人 / 叫醒鱼鱼」', async () => {
  const h = harness();
  const { registerRemindTools } = await import('../lib/remind-tools.js');
  const registered = [];
  const { logger } = silentLogger();
  registerRemindTools({ register: (def) => registered.push(def) }, h.service, logger);
  const tools = Object.fromEntries(registered.map((def) => [def.name, def]));

  const self = await tools.timer_remind.execute({ when: '18:00', text: '干活', mode: 'self' }, {});
  assert.equal(self.mode, 'self');
  const owner = await tools.timer_remind.execute({ when: '18:00', text: '提醒主人' }, {});
  assert.equal(owner.mode, 'owner');

  const listed = await tools.timer_remind_list.execute({}, {});
  const byText = Object.fromEntries(listed.items.map((item) => [item.text, item]));
  assert.equal(byText['干活'].mode, 'self');
  assert.equal(byText['提醒主人'].mode, 'owner');

  const rendered = tools.timer_remind_list.output.render({}, listed)[0].text;
  assert.ok(rendered.includes('叫醒鱼鱼'));
  assert.ok(rendered.includes('发给主人'));
  h.stop();
});
