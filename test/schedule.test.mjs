// dsh-timer 新调度面（schedule）的测试：不碰真实会话、不碰生产库，全部用临时 sqlite。
// 时钟用假 now 直接喂 scan()，所以不靠真实等待，跑得快。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createSchedule, periodKeyFor, MIN_EVERY_MS } from '../lib/schedule.js';

const mkDbPath = () =>
  path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-timer-sched-')), 'timer.db');

function fakeEvents(known = []) {
  const published = [];
  const names = new Set(known);
  return {
    published,
    names,
    service: {
      has: (name) => names.has(name),
      publish: (input) => {
        published.push(input);
        return { seq: null, eventId: `evt-${published.length}` };
      },
    },
  };
}

function makeCtx(eventsService) {
  const services = { events: eventsService };
  const logs = { info: [], warn: [], error: [] };
  const logger = {
    info: (...a) => logs.info.push(a.join(' ')),
    warn: (...a) => logs.warn.push(a.join(' ')),
    error: (...a) => logs.error.push(a.join(' ')),
  };
  const ctx = {
    logger,
    get: (name) => (name === 'events' ? services.events : undefined),
  };
  return { ctx, logs, services };
}

function harness({ events, tickSeconds = 2, dbPath = mkDbPath() } = {}) {
  const { ctx, logs, services } = makeCtx(events);
  const handle = createSchedule({ ctx, logger: ctx.logger, dbPath, tickSeconds });
  return { ...handle, ctx, logs, services, dbPath };
}

// 1 760 000 000 000 对 5000 / 60000 都整除，拿它当基准拍
const T0 = 1_760_000_000_000;

test('periodKey 生成：cron 用本地时区、every 用秒级时间戳对齐', () => {
  assert.equal(
    periodKeyFor({ id: 'bili', topic: 'bili.daily.tick', cron: '20 19 * * *', catchUp: 'once' }, new Date(2026, 10, 9, 19, 20, 5).getTime()),
    'bili.daily.2026-11-09',
  );
  assert.equal(
    periodKeyFor({ id: 'ego', topic: 'ego.hourly.tick', cron: '0 * * * *', catchUp: 'skip' }, new Date(2026, 10, 9, 11, 30).getTime()),
    'ego.hourly.2026-11-09T11',
  );
  assert.equal(
    periodKeyFor({ id: 'm', topic: 'm.tick', cron: '*/10 * * * *', catchUp: 'once' }, new Date(2026, 10, 9, 11, 30, 5).getTime()),
    'm.minute.2026-11-09T11:30',
  );
  assert.equal(
    periodKeyFor({ id: 'sweep', topic: 'sweep.tick', every: 10000, catchUp: 'skip' }, T0 + 3_000),
    'sweep.every10s.1760000000',
  );
  // 周期中段算出来还是同一个键：判断的是「哪一拍」，不是「第几秒扫的」
  assert.equal(
    periodKeyFor({ id: 'sweep', topic: 'sweep.tick', every: 10000, catchUp: 'skip' }, T0 + 9_999),
    'sweep.every10s.1760000000',
  );
});

test('同一拍连扫多次只发一次，重启后同一拍也不重发', async () => {
  const ev = fakeEvents(['sweep.tick']);
  const dbPath = mkDbPath();
  const a = harness({ events: ev.service, dbPath });
  a.service.register({ id: 'sweep', every: 5000, topic: 'sweep.tick', catchUp: 'skip' });

  assert.equal(await a.scan(T0), 1);
  assert.equal(await a.scan(T0 + 1_000), 0);
  assert.equal(await a.scan(T0 + 2_000), 0);
  assert.equal(await a.scan(T0 + 4_000), 0);
  assert.equal(ev.published.length, 1, `同一拍应只发 1 次，实际 ${ev.published.length} 次`);

  const payload = ev.published[0].payload;
  assert.deepEqual(Object.keys(payload).sort(), ['firedAt', 'name', 'periodKey']);
  assert.equal(payload.name, 'sweep.tick');
  assert.equal(payload.periodKey, 'sweep.every5s.1760000000');
  assert.ok(!Number.isNaN(Date.parse(payload.firedAt)), 'firedAt 应是 ISO 字符串');

  // 下一拍照常发
  assert.equal(await a.scan(T0 + 5_000), 1);
  assert.equal(ev.published.length, 2);
  a.dispose();

  // 重启：同一份 timer.db、同一条规则、同一拍 → 不重发
  const b = harness({ events: ev.service, dbPath });
  b.service.register({ id: 'sweep', every: 5000, topic: 'sweep.tick', catchUp: 'skip' });
  assert.equal(b.service.list()[0].periodKey, 'sweep.every5s.1760000005');
  assert.equal(await b.scan(T0 + 5_000), 0);
  assert.equal(ev.published.length, 2, '重启后同一拍不该重发');
  b.dispose();
});

test('注册即校验：topic 没注册抛 EV-006，且注册表不留半条规则', () => {
  const ev = fakeEvents([]);
  const h = harness({ events: ev.service });
  assert.throws(
    () => h.service.register({ id: 'ego', cron: '0 * * * *', topic: 'ego.hourly.tick', catchUp: 'skip' }),
    (error) => error.code === 'EV-006' && /EV-006/.test(error.message),
  );
  assert.equal(h.service.list().length, 0);
  h.dispose();
});

test('events 不在时允许注册并标记 pending，events 出现后补校验；校验失败 error 一次并停用', async () => {
  const h = harness({ events: undefined });
  const registered = h.service.register({ id: 'ego', every: 5000, topic: 'ego.hourly.tick', catchUp: 'skip' });
  assert.equal(registered.pending, true);
  assert.equal(h.service.list()[0].pending, true);

  // 降级期：这一拍不发布、periodKey 不推进
  assert.equal(await h.scan(T0), 0);
  assert.equal(h.service.list()[0].periodKey, undefined);
  assert.equal(h.service.list()[0].lastFiredAt, undefined);

  // events 出现但 topic 没注册 → 补校验失败：error 一次、停用、绝不拖到第一次触发才报
  h.services.events = fakeEvents([]).service;
  assert.equal(await h.scan(T0 + 1_000), 0);
  assert.equal(h.logs.error.filter((line) => line.includes('EV-006')).length, 1);
  const listed = h.service.list()[0];
  assert.equal(listed.disabled, true);
  assert.equal(listed.pending, false);
  assert.equal(listed.periodKey, undefined);

  // 再扫也不再报第二次
  await h.scan(T0 + 2_000);
  assert.equal(h.logs.error.filter((line) => line.includes('EV-006')).length, 1);
  h.dispose();
});

test('events 晚出现且 topic 已注册：补校验通过后照常发这一拍', async () => {
  const h = harness({ events: undefined });
  h.service.register({ id: 'sweep', every: 5000, topic: 'sweep.tick', catchUp: 'once' });
  assert.equal(await h.scan(T0), 0);

  const ev = fakeEvents(['sweep.tick']);
  h.services.events = ev.service;
  assert.equal(await h.scan(T0 + 1_000), 1);
  assert.equal(ev.published[0].payload.periodKey, 'sweep.every5s.1760000000');
  assert.equal(h.service.list()[0].disabled, false);
  h.dispose();
});

test('every 硬下限 5000 毫秒', () => {
  const h = harness({ events: fakeEvents(['x.tick']).service });
  assert.throws(
    () => h.service.register({ id: 'x', every: MIN_EVERY_MS - 1, topic: 'x.tick', catchUp: 'skip' }),
    (error) => /5000/.test(error.message),
  );
  assert.throws(
    () => h.service.register({ id: 'x', every: 0, topic: 'x.tick', catchUp: 'skip' }),
    (error) => /5000/.test(error.message),
  );
  assert.doesNotThrow(() =>
    h.service.register({ id: 'x', every: MIN_EVERY_MS, topic: 'x.tick', catchUp: 'skip' }),
  );
  h.dispose();
});

test('catchUp：once 补最近一拍、skip 直接跳到当前周期', async () => {
  const t0 = Math.floor(T0 / 60_000) * 60_000;
  const ev = fakeEvents(['a.tick', 'b.tick']);
  const h = harness({ events: ev.service });
  h.service.register({ id: 'once-rule', every: 60_000, topic: 'a.tick', catchUp: 'once' });
  h.service.register({ id: 'skip-rule', every: 60_000, topic: 'b.tick', catchUp: 'skip' });

  // 拍子过了 30 秒才扫：once 补这一拍，skip 不补
  await h.scan(t0 + 30_000);
  assert.deepEqual(ev.published.map((e) => e.name), ['a.tick']);

  // 下一拍整点扫到：once 发新的一拍，skip 也发自己的第一拍
  await h.scan(t0 + 60_000);
  assert.deepEqual(ev.published.map((e) => e.name), ['a.tick', 'a.tick', 'b.tick']);
  assert.equal(ev.published[0].payload.periodKey, `once-rule.every60s.${t0 / 1000}`);
  assert.equal(ev.published[1].payload.periodKey, `once-rule.every60s.${t0 / 1000 + 60}`);
  assert.equal(ev.published[2].payload.periodKey, `skip-rule.every60s.${t0 / 1000 + 60}`);
  h.dispose();
});

test('cron 的 catchUp：once 在周期内补，skip 迟到就不补', async () => {
  const at = new Date(2026, 10, 9, 19, 20, 10).getTime(); // bili 每天 19:20，迟到 10 秒
  const ev = fakeEvents(['bili.tick', 'other.tick']);
  const h = harness({ events: ev.service, tickSeconds: 2 });
  h.service.register({ id: 'bili', cron: '20 19 * * *', topic: 'bili.tick', catchUp: 'once' });
  h.service.register({ id: 'other', cron: '20 19 * * *', topic: 'other.tick', catchUp: 'skip' });

  await h.scan(at);
  assert.deepEqual(ev.published.map((e) => e.name), ['bili.tick']);
  assert.equal(ev.published[0].payload.periodKey, 'bili.daily.2026-11-09');
  h.dispose();
});

test('发布失败进重试队列：同 periodKey 只留一条，退避重试，过期丢一行日志', async () => {
  let attempts = 0;
  const ev = {
    service: {
      has: () => true,
      publish: () => {
        attempts += 1;
        throw Object.assign(new Error('EV-005 后端不可用'), { code: 'EV-005' });
      },
    },
  };
  const h = harness({ events: ev.service });
  h.service.register({ id: 'retry', every: 5000, topic: 'retry.tick', catchUp: 'once' });

  await h.scan(T0);
  assert.equal(attempts, 1);
  assert.equal(h.service.list()[0].periodKey, undefined, '发布失败不许推进 periodKey');

  await h.scan(T0 + 2_000); // 队列退避到点：只重试，不再另发一条
  assert.equal(attempts, 2);

  await h.scan(T0 + 6_001); // 超过一个周期：丢弃并记一行
  assert.ok(h.logs.warn.some((line) => line.includes('重试过期丢弃')), JSON.stringify(h.logs.warn));
  h.dispose();
});

test('重名 id 直接抛错', () => {
  const h = harness({ events: fakeEvents(['x.tick']).service });
  h.service.register({ id: 'dup', every: 5000, topic: 'x.tick', catchUp: 'skip' });
  assert.throws(
    () => h.service.register({ id: 'dup', every: 5000, topic: 'x.tick', catchUp: 'once' }),
    (error) => error.code === 'DUP_RULE_ID',
  );
  assert.equal(h.service.list().length, 1);
  h.dispose();
});

/* ── 规则表 dsh_timer_rule：注册成功可从库外查到 ─────────────────────── */

function readRules(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA query_only = ON');
    return db
      .prepare('SELECT id, topic, kind, spec, catchUp, registeredAt FROM dsh_timer_rule ORDER BY id')
      .all()
      .map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

function readState(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA query_only = ON');
    return db.prepare('SELECT id, lastFiredAt, periodKey FROM dsh_timer_state ORDER BY id').all().map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

test('规则表：注册成功落一行，kind/spec/catchUp 与入参一致', () => {
  const dbPath = mkDbPath();
  const h = harness({ events: fakeEvents(['sweep.tick', 'ego.hourly.tick']).service, dbPath });
  h.service.register({ id: 'dispatcher.sweep', topic: 'sweep.tick', every: 10000, catchUp: 'skip' });
  h.service.register({ id: 'ego.hourly', topic: 'ego.hourly.tick', cron: '0 * * * *', catchUp: 'skip' });

  const rows = readRules(dbPath);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], {
    id: 'dispatcher.sweep',
    topic: 'sweep.tick',
    kind: 'every',
    spec: '10000',
    catchUp: 'skip',
    registeredAt: rows[0].registeredAt,
  });
  assert.equal(rows[1].id, 'ego.hourly');
  assert.equal(rows[1].kind, 'cron');
  assert.equal(rows[1].spec, '0 * * * *');
  for (const row of rows) assert.ok(!Number.isNaN(Date.parse(row.registeredAt)), `registeredAt 应是 ISO：${row.registeredAt}`);
  // 对外 listRules 读的就是这份库数据
  assert.deepEqual(h.service.listRules(), rows);
  h.dispose();
});

test('规则表：unregister 后行没了', () => {
  const dbPath = mkDbPath();
  const h = harness({ events: fakeEvents(['sweep.tick']).service, dbPath });
  h.service.register({ id: 'sweep', topic: 'sweep.tick', every: 10000, catchUp: 'skip' });
  assert.equal(readRules(dbPath).length, 1);
  assert.equal(h.service.unregister('sweep'), true);
  assert.deepEqual(readRules(dbPath), []);
  // 注销不存在的 id 也照删残留行，幂等
  assert.equal(h.service.unregister('sweep'), false);
  assert.deepEqual(readRules(dbPath), []);
  h.dispose();
});

test('规则表：注册失败（EV-006 / 参数错 / id 重复）不留行', () => {
  const dbPath = mkDbPath();
  const h = harness({ events: fakeEvents(['ok.tick']).service, dbPath });

  // EV-006：topic 没注册
  assert.throws(
    () => h.service.register({ id: 'ego', cron: '0 * * * *', topic: 'ego.hourly.tick', catchUp: 'skip' }),
    (error) => error.code === 'EV-006',
  );
  // 参数错：every 小于下限 / catchUp 缺失 / cron 非法
  assert.throws(() => h.service.register({ id: 'x', every: MIN_EVERY_MS - 1, topic: 'ok.tick', catchUp: 'skip' }));
  assert.throws(() => h.service.register({ id: 'y', every: 5000, topic: 'ok.tick' }));
  assert.throws(() => h.service.register({ id: 'z', cron: '61 * * * *', topic: 'ok.tick', catchUp: 'skip' }));
  // id 重复：第一条已占了 id，第二条同 id 不覆盖
  h.service.register({ id: 'dup', topic: 'ok.tick', every: 5000, catchUp: 'skip' });
  assert.throws(
    () => h.service.register({ id: 'dup', topic: 'ok.tick', every: 60000, catchUp: 'once' }),
    (error) => error.code === 'DUP_RULE_ID',
  );

  const rows = readRules(dbPath);
  assert.deepEqual(rows.map((r) => r.id), ['dup'], '失败路径只留下成功注册的那一行');
  assert.equal(rows[0].spec, '5000');
  h.dispose();
});

test('规则表：重启后同一 id 重注册是覆盖，不长第二行', () => {
  const dbPath = mkDbPath();
  const ev = fakeEvents(['sweep.tick']);
  const a = harness({ events: ev.service, dbPath });
  a.service.register({ id: 'sweep', topic: 'sweep.tick', every: 10000, catchUp: 'skip' });
  const first = readRules(dbPath);
  assert.equal(first.length, 1);
  a.dispose();

  const b = harness({ events: ev.service, dbPath });
  b.service.register({ id: 'sweep', topic: 'sweep.tick', every: 20000, catchUp: 'once' });
  const second = readRules(dbPath);
  assert.equal(second.length, 1, '同 id 重注册应 ON CONFLICT 覆盖，不能长第二行');
  assert.equal(second[0].spec, '20000');
  assert.equal(second[0].catchUp, 'once');
  assert.ok(Date.parse(second[0].registeredAt) >= Date.parse(first[0].registeredAt), '重注册应刷新 registeredAt');
  b.dispose();
});

test('规则表：重启后开库即清表，register 后才有行，没注册的旧规则不残留', async () => {
  const dbPath = mkDbPath();
  const ev = fakeEvents(['sweep.tick', 'ghost.tick']);
  const a = harness({ events: ev.service, dbPath });
  a.service.register({ id: 'sweep', topic: 'sweep.tick', every: 5000, catchUp: 'skip' });
  a.service.register({ id: 'ghost', topic: 'ghost.tick', every: 5000, catchUp: 'skip' });
  assert.equal(await a.scan(T0), 2);
  const stateBefore = readState(dbPath);
  assert.equal(readRules(dbPath).length, 2);
  a.dispose();

  // 进程重开、还没碰库时，文件里还是上一次启动留下的两行
  const b = harness({ events: ev.service, dbPath });
  assert.equal(readRules(dbPath).length, 2);

  // 第一次开库（listRules 就会开库）先把整张表清空：规则只来自代码，旧行不许冒充这次注册
  assert.deepEqual(b.service.listRules(), []);
  assert.deepEqual(readRules(dbPath), []);
  assert.deepEqual(readState(dbPath), stateBefore, '清表不该动 dsh_timer_state');

  // 这次只注册 sweep：ghost 没注册就不许有行残留
  b.service.register({ id: 'sweep', topic: 'sweep.tick', every: 5000, catchUp: 'skip' });
  assert.deepEqual(readRules(dbPath).map((r) => [r.id, r.spec]), [['sweep', '5000']]);
  assert.deepEqual(readState(dbPath), stateBefore, '注册不该动 dsh_timer_state');
  assert.equal(await b.scan(T0), 0, '重启后同一拍不重发');
  b.dispose();
});
