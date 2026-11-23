// 一次性提醒（timer_remind）的测试：时间解析、到点发送、失败重试、取消、补发、
// 重启后读回、并发两次扫描不重发。时钟和 sender 全部注入，不碰真实 QQ、不靠等待。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseWhen, parseTarget, createReminderService, REMINDER_TABLE } from '../lib/remind.js';
import {
  createQqTextSender,
  readCredentialsFromProfile,
  resolveEnv,
  stripYamlComment,
} from '../lib/remind-sender.js';

const mkDbPath = () =>
  path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-timer-remind-')), 'timer.db');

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

function harness({ dbPath = mkDbPath(), catchUp = true, maxAttempts = 3, retryBaseMs = 0, fail = 0, delayMs = 0 } = {}) {
  let clock = T0;
  const calls = [];
  const state = { failuresLeft: fail };
  const sender = {
    async send(target, text) {
      calls.push({ target, text });
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      if (state.failuresLeft > 0) {
        state.failuresLeft -= 1;
        throw new Error('QQ API 500');
      }
      return { ok: true };
    },
  };
  const { logger, logs } = silentLogger();
  const service = createReminderService({
    dbPath,
    logger,
    sender,
    now: () => clock,
    graceMs: 0,
    catchUp,
    maxAttempts,
    retryBaseMs,
    defaultTarget: 'c2c:OWNER',
  });
  return {
    service,
    dbPath,
    calls,
    logs,
    state,
    setClock: (ms) => {
      clock = ms;
    },
    advance: (ms) => {
      clock += ms;
    },
    stop: () => service.dispose(),
  };
}

/* ── 时间解析 ─────────────────────────────────────────────────────── */

test('parseWhen：绝对日期时间按本机时区解析', () => {
  assert.equal(parseWhen('2026-11-10 18:00', T0).dueAt.getTime(), at(18, 0));
  assert.equal(parseWhen('2026-11-10T18:30', T0).dueAt.getTime(), at(18, 30));
  // 带秒
  assert.equal(parseWhen('2026-11-10 18:30:45', T0).dueAt.getTime(), at(18, 30, 45));
});

test('parseWhen：ISO8601 带时区按绝对时刻解析', () => {
  const utc = parseWhen('2026-11-10T10:00:00Z', T0);
  assert.equal(utc.dueAt.getTime(), Date.UTC(2026, 10, 10, 10, 0, 0));
  const off = parseWhen('2026-11-10T18:00+08:00', T0);
  assert.equal(off.dueAt.getTime(), Date.UTC(2026, 10, 10, 10, 0, 0));
});

test('parseWhen：只写钟点取今天最近的一次，过了就明天', () => {
  // 17:00 现在，18:00 还没到 → 今天
  assert.equal(parseWhen('18:00', T0).dueAt.getTime(), at(18, 0));
  // 16:00 已经过了 → 明天
  const tomorrow = new Date(2026, 10, 11, 16, 0).getTime();
  assert.equal(parseWhen('16:00', T0).dueAt.getTime(), tomorrow);
  // 同一分钟也算过了
  assert.equal(parseWhen('17:00', T0).dueAt.getTime(), new Date(2026, 10, 11, 17, 0).getTime());
});

test('parseWhen：非法输入一律抛 BAD_WHEN', () => {
  for (const bad of ['', '   ', '明天早上', '25:00', '18:60', '2026-02-30 10:00', '2026-13-01 10:00', '2026-11-10', '2026-11-10 18:00 好']) {
    assert.throws(() => parseWhen(bad, T0), (error) => error.code === 'BAD_WHEN', `应拒：${bad}`);
  }
  // 过去时刻也不收
  assert.throws(() => parseWhen('2026-11-10 16:00', T0), (error) => error.code === 'BAD_WHEN');
});

test('parseTarget：只认 c2c:/group:，并原样返回', () => {
  assert.equal(parseTarget('c2c:OWNER'), 'c2c:OWNER');
  assert.equal(parseTarget('group:BD81'), 'group:BD81');
  // 冒号后的内容整体算 openid
  assert.equal(parseTarget('c2c:a:b'), 'c2c:a:b');
  for (const bad of ['', 'OWNER', 'user:1', 'c2c:', 'group']) {
    assert.throws(() => parseTarget(bad), (error) => error.code === 'BAD_TARGET');
  }
});

/* ── 新建 / 列表 / 取消 ───────────────────────────────────────────── */

test('创建：返回 id / dueAt / target / text，行落在 dsh_timer_reminder', () => {
  const h = harness();
  const row = h.service.create({ when: '18:00', text: '换钥匙' });
  assert.match(row.id, /^rem_[0-9a-f]{12}$/);
  assert.equal(new Date(row.dueAt).getTime(), at(18, 0));
  assert.equal(row.target, 'c2c:OWNER');
  const all = h.service.list();
  assert.equal(all.length, 1);
  assert.equal(all[0].state, 'pending');
  assert.equal(all[0].attempts, 0);
  h.stop();

  const db = new DatabaseSync(h.dbPath);
  const raw = db.prepare(`SELECT COUNT(*) AS n FROM ${REMINDER_TABLE}`).get();
  db.close();
  assert.equal(Number(raw.n), 1);
});

test('创建：参数非法直接抛，不落行', () => {
  const h = harness();
  assert.throws(() => h.service.create({ when: '瞎写', text: 'x' }), (e) => e.code === 'BAD_WHEN');
  assert.throws(() => h.service.create({ when: '18:00', text: '   ' }), (e) => e.code === 'BAD_TEXT');
  assert.throws(() => h.service.create({ when: '18:00', text: 'x', target: 'nope' }), (e) => e.code === 'BAD_TARGET');
  assert.equal(h.service.list().length, 0);
  h.stop();
});

test('列表：按到点时间排，字段齐全', () => {
  const h = harness();
  h.service.create({ when: '2026-11-11 09:00', text: '晚的' });
  h.service.create({ when: '2026-11-10 18:00', text: '早的' });
  const all = h.service.list();
  assert.deepEqual(all.map((r) => r.text), ['早的', '晚的']);
  for (const key of ['id', 'dueAt', 'when', 'text', 'target', 'createdAt', 'state', 'attempts']) {
    assert.ok(key in all[0], `缺字段 ${key}`);
  }
  h.stop();
});

test('取消：删行，重复取消返回 false，未知 id 也 false', () => {
  const h = harness();
  const row = h.service.create({ when: '18:00', text: '待取消' });
  assert.equal(h.service.cancel(row.id), true);
  assert.equal(h.service.list().length, 0);
  assert.equal(h.service.cancel(row.id), false);
  assert.equal(h.service.cancel('rem_nope'), false);
  h.stop();
});

/* ── 到点发送 ─────────────────────────────────────────────────────── */

test('到点发送：时间到才发，正文原样，发完删行', async () => {
  const h = harness();
  h.service.create({ when: '18:00', text: '去换 GitHub PAT' });
  assert.equal(await h.service.scan(), 0); // 17:00 还没到
  assert.equal(h.calls.length, 0);

  h.setClock(at(18, 0));
  assert.equal(await h.service.scan(), 1);
  assert.deepEqual(h.calls, [{ target: 'c2c:OWNER', text: '去换 GitHub PAT' }]);
  assert.equal(h.service.list().length, 0);
  h.stop();
});

test('到点发送：两次扫描同一时刻只发一次（并发）', async () => {
  const h = harness({ delayMs: 30 });
  h.service.create({ when: '18:00', text: '只发一次' });
  h.setClock(at(18, 0));
  const results = await Promise.all([h.service.scan(), h.service.scan()]);
  assert.equal(results.reduce((a, b) => a + b, 0), 1);
  assert.equal(h.calls.length, 1);
  h.stop();
});

test('发送失败：按退避重试，用尽后转 failed 并保留条目', async () => {
  const h = harness({ fail: 10, maxAttempts: 3, retryBaseMs: 1000 });
  const row = h.service.create({ when: '18:00', text: '发不出去' });
  h.setClock(at(18, 0));

  assert.equal(await h.service.scan(), 0);
  let item = h.service.list()[0];
  assert.equal(item.state, 'pending');
  assert.equal(item.attempts, 1);
  assert.ok(item.lastError.includes('500'));

  // 退避没到：不试
  h.advance(500);
  assert.equal(await h.service.scan(), 0);
  assert.equal(h.calls.length, 1);

  h.advance(600);
  await h.service.scan();
  assert.equal(h.calls.length, 2);

  // 第三次（attempts 到上限）→ failed 终态
  h.advance(3000);
  await h.service.scan();
  assert.equal(h.calls.length, 3);
  item = h.service.list()[0];
  assert.equal(item.id, row.id);
  assert.equal(item.state, 'failed');
  assert.equal(item.attempts, 3);
  assert.equal(item.nextAttemptAt, undefined);

  // failed 不再重试
  h.advance(60_000);
  assert.equal(await h.service.scan(), 0);
  assert.equal(h.calls.length, 3);
  assert.ok(h.logs.error.some((line) => line.includes('标记 failed')));
  h.stop();
});

test('发送失败后恢复：第二次成功就不留 failed 行', async () => {
  const h = harness({ fail: 1, retryBaseMs: 1000 });
  h.service.create({ when: '18:00', text: '抖一下' });
  h.setClock(at(18, 0));
  await h.service.scan();
  assert.equal(h.service.list()[0].state, 'pending');
  h.advance(1000);
  assert.equal(await h.service.scan(), 1);
  assert.equal(h.service.list().length, 0);
  h.stop();
});

/* ── 补发与重启 ───────────────────────────────────────────────────── */

test('错过补发：正文前加「（补发，原定 HH:MM）」', async () => {
  const h = harness();
  h.service.create({ when: '18:00', text: '补我' });
  // 停机到 18:30 才起来
  h.setClock(at(18, 30));
  assert.equal(await h.service.scan(), 1);
  assert.deepEqual(h.calls, [{ target: 'c2c:OWNER', text: '（补发，原定 18:00）补我' }]);
  assert.equal(h.service.list().length, 0);
  h.stop();
});

test('错过不补发：catchUp=false 时丢弃并 warn，不静默', async () => {
  const h = harness({ catchUp: false });
  h.service.create({ when: '18:00', text: '别补了' });
  h.setClock(at(18, 30));
  assert.equal(await h.service.scan(), 0);
  assert.equal(h.calls.length, 0);
  assert.equal(h.service.list().length, 0);
  assert.ok(h.logs.warn.some((line) => line.includes('丢弃')));
  h.stop();
});

test('重启后：同库新开服务仍能读到待发条目', () => {
  const h = harness();
  const row = h.service.create({ when: '2026-11-12 09:00', text: '重启也要在' });
  h.stop();

  const again = harness({ dbPath: h.dbPath });
  const items = again.service.list();
  assert.equal(items.length, 1);
  assert.equal(items[0].id, row.id);
  assert.equal(items[0].text, '重启也要在');
  again.stop();
});

test('重启后：sending 卡住的条目复位成 pending，可继续发', async () => {
  const h = harness();
  const row = h.service.create({ when: '18:00', text: '卡住的' });
  h.stop();
  const db = new DatabaseSync(h.dbPath);
  db.prepare(`UPDATE ${REMINDER_TABLE} SET state = 'sending', attempts = 1 WHERE id = ?`).run(row.id);
  db.close();

  const again = harness({ dbPath: h.dbPath });
  assert.equal(again.service.list()[0].state, 'pending');
  again.setClock(at(18, 10));
  assert.equal(await again.service.scan(), 1);
  assert.equal(again.calls.length, 1);
  again.stop();
});

/* ── 出站发送器 ───────────────────────────────────────────────────── */

test('sender：先取 token 再按 scope 拼 URL，带 Authorization 与 appid', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, init });
    if (url.includes('getAppAccessToken')) {
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        text: async () => JSON.stringify({ access_token: 'TK', expires_in: '7200' }),
      };
    }
    return { ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify({ id: 'msg-1' }) };
  };
  const sender = createQqTextSender({ appId: '123', appSecret: 'sec', fetchImpl });

  await sender.send('c2c:OPENID', '你好');
  await sender.send('c2c:OPENID', '第二条');
  await sender.send('group:GRP', '群里');

  assert.equal(seen.length, 4); // token 只取一次
  assert.equal(seen[0].url, 'https://bots.qq.com/app/getAppAccessToken');
  assert.deepEqual(JSON.parse(seen[0].init.body), { appId: '123', clientSecret: 'sec' });
  assert.equal(seen[1].url, 'https://api.sgroup.qq.com/v2/users/OPENID/messages');
  assert.equal(seen[1].init.headers.Authorization, 'QQBot TK');
  assert.equal(seen[1].init.headers['X-Union-Appid'], '123');
  assert.deepEqual(JSON.parse(seen[1].init.body), { content: '你好', msg_type: 0 });
  assert.equal(seen[3].url, 'https://api.sgroup.qq.com/v2/groups/GRP/messages');
});

test('sender：非 2xx 抛错带状态与响应片段，非法 target 直接抛', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('getAppAccessToken')) {
      return { ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify({ access_token: 'TK' }) };
    }
    return { ok: false, status: 403, statusText: 'Forbidden', text: async () => '主动消息失败, 无权限' };
  };
  const sender = createQqTextSender({ appId: '1', appSecret: 's', fetchImpl });
  await assert.rejects(() => sender.send('group:G', 'x'), /403.*无权限/);
  await assert.rejects(() => sender.send('nope', 'x'), /target 格式不对/);
});

test('sender：没有凭据时给出明确错误，不发请求', async () => {
  let requested = 0;
  const fetchImpl = async () => {
    requested += 1;
    return { ok: true, status: 200, statusText: 'OK', text: async () => '{}' };
  };
  const { logger, logs } = silentLogger();
  const sender = createQqTextSender({
    appId: '',
    appSecret: '',
    credentialPath: '/nonexistent/whatever.yml',
    fetchImpl,
    logger,
  });
  await assert.rejects(() => sender.send('c2c:O', 'x'), /凭据缺失/);
  assert.equal(requested, 0);
  assert.ok(logs.error.some((line) => line.includes('没有可用的 QQ 凭据')));
});

/* ── 出站凭据：profile 形态 + 环境变量回退 ─────────────────────────── */

/** 把一段 yml 写进临时目录，返回路径（每个用例独立，不共用）。 */
function writeCredentialFile(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-timer-cred-'));
  const file = path.join(dir, 'cordis.patch.yml');
  fs.writeFileSync(file, content);
  return file;
}

test('凭据：profile 的行尾注释被剥掉，值里带 # 的引号串完整保留', () => {
  const file = writeCredentialFile(
    [
      'qqbot:',
      "  appId: '1234567890' # 应用 id",
      "  appSecret: 'ab#cd' # 真实值在 ~/.dsh/.env.secrets",
      '',
    ].join('\n'),
  );
  assert.deepEqual(readCredentialsFromProfile(file, {}), {
    appId: '1234567890',
    appSecret: 'ab#cd',
  });
});

test('凭据：不带引号的值里 # 前面没空白，不算注释', () => {
  const file = writeCredentialFile('appSecret: ab#cd\n');
  assert.equal(readCredentialsFromProfile(file, {}).appSecret, 'ab#cd');
  // 注释判定只认「引号外的 #」且「前面是空白」
  assert.equal(stripYamlComment("a: 'x # y' # 注释"), "a: 'x # y' ");
  assert.equal(stripYamlComment('a: x#y'), 'a: x#y');
  assert.equal(stripYamlComment('a: b #c'), 'a: b ');
  // 不带引号的值里有撇号，不能当成开引号把后面的注释吞掉
  assert.equal(stripYamlComment("a: it's # 注释"), "a: it's ");
});

test("凭据：值是 '__FROM_ENV__' 时回退 process.env", () => {
  const file = writeCredentialFile(
    [
      "  appId: '__FROM_ENV__'",
      "  appSecret: '__FROM_ENV__' # 真实值在 ~/.dsh/.env.secrets 的 QQBOT_SECRET",
      '',
    ].join('\n'),
  );
  const env = { QQBOT_APPID: '9876543210', QQBOT_SECRET: 'env-secret' };
  assert.deepEqual(readCredentialsFromProfile(file, env), {
    appId: '9876543210',
    appSecret: 'env-secret',
  });
});

test('凭据：profile 读不到、值空、process.env 模板都回退 env，明文不从 env 覆盖', () => {
  const env = { QQBOT_APPID: 'APP', QQBOT_SECRET: 'SEC' };
  assert.deepEqual(readCredentialsFromProfile('/nonexistent/whatever.yml', env), {
    appId: 'APP',
    appSecret: 'SEC',
  });
  assert.equal(resolveEnv('', 'QQBOT_SECRET', env), 'SEC');
  assert.equal(resolveEnv('process.env.QQBOT_SECRET', 'QQBOT_SECRET', env), 'SEC');
  assert.equal(resolveEnv('明 文', 'QQBOT_SECRET', env), '明 文');
  assert.equal(resolveEnv("'带引号'", 'QQBOT_SECRET', env), '带引号');
});

test('凭据：别的映射里靠前的伪 appId/appSecret 整对都不算，只认插件 config 那一对', () => {
  const file = writeCredentialFile(
    [
      'notes:',
      '  appSecret: 假的',
      '  appId: 也是假的',
      'qqbot:',
      '  config:',
      "    appId: '1234567890'",
      "    appSecret: '真值'",
      '',
    ].join('\n'),
  );
  assert.deepEqual(readCredentialsFromProfile(file, {}), {
    appId: '1234567890',
    appSecret: '真值',
  });
});

test('凭据：只有伪 appSecret 排在前面时，后面同映射的一对照常取到', () => {
  const file = writeCredentialFile(
    [
      'notes:',
      '  appSecret: 假值',
      'qqbot:',
      '  appId: 111',
      '  appSecret: 真值',
      '',
    ].join('\n'),
  );
  assert.deepEqual(readCredentialsFromProfile(file, {}), { appId: '111', appSecret: '真值' });
});

test('凭据：appId 与 appSecret 分在两个映射时不拼对，整体回退 env', () => {
  const file = writeCredentialFile(
    ['account-a:', '  appId: AAA', 'account-b:', '  appSecret: BBB', ''].join('\n'),
  );
  const { logger, logs } = silentLogger();
  assert.deepEqual(readCredentialsFromProfile(file, {}, logger), { appId: '', appSecret: '' });
  assert.ok(logs.warn.some((line) => line.includes('不跨映射拼凭据')));
});

test('凭据：独立注释行、冒号后只有注释、真空值都算缺失，回退 env', () => {
  const file = writeCredentialFile(
    [
      'qqbot:',
      '  # appSecret: 注释里的伪键',
      "  appId: '' # 真空值",
      '  appSecret:   # 冒号后只有注释',
      '    这一行不是值',
      '',
    ].join('\n'),
  );
  const env = { QQBOT_APPID: 'ENV_ID', QQBOT_SECRET: 'ENV_SEC' };
  assert.deepEqual(readCredentialsFromProfile(file, env), { appId: 'ENV_ID', appSecret: 'ENV_SEC' });
});

test('凭据：冒号后不是空白的行不算键（appId:word 不认）', () => {
  const file = writeCredentialFile(['qqbot:', '  appId:word', '  appSecret: 真值', ''].join('\n'));
  assert.deepEqual(readCredentialsFromProfile(file, { QQBOT_APPID: 'ENV_ID' }), {
    appId: 'ENV_ID',
    appSecret: '真值',
  });
});

test('凭据：块标量单行按值取，多行判不可用回退 env，折叠式折成一行', () => {
  const single = writeCredentialFile(
    ['qqbot:', '  appId: |', '    111', '  appSecret: |', '    密文', ''].join('\n'),
  );
  assert.deepEqual(readCredentialsFromProfile(single, {}), { appId: '111', appSecret: '密文' });

  const multi = writeCredentialFile(
    ['qqbot:', '  appId: 111', '  appSecret: |', '    第一行', '    第二行', ''].join('\n'),
  );
  const { logger, logs } = silentLogger();
  assert.deepEqual(readCredentialsFromProfile(multi, { QQBOT_SECRET: 'ENV_SEC' }, logger), {
    appId: '111',
    appSecret: 'ENV_SEC',
  });
  assert.ok(logs.warn.some((line) => line.includes('多行块标量')));

  const folded = writeCredentialFile(
    ['qqbot:', '  appId: 111', '  appSecret: >-', '    abc def', ''].join('\n'),
  );
  assert.deepEqual(readCredentialsFromProfile(folded, {}), { appId: '111', appSecret: 'abc def' });

  const empty = writeCredentialFile(
    ['qqbot:', '  appId: 111', '  appSecret: |', '  other: x', ''].join('\n'),
  );
  assert.deepEqual(readCredentialsFromProfile(empty, { QQBOT_SECRET: 'E' }), {
    appId: '111',
    appSecret: 'E',
  });
});

test('凭据：重复键取最后一次并 warn，仅大小写不同的键不采用', () => {
  const file = writeCredentialFile(
    [
      'qqbot:',
      "  appId: 'first'",
      "  appSecret: 's1'",
      "  appId: 'last'",
      "  AppSecret: '大小写变体'",
      '',
    ].join('\n'),
  );
  const { logger, logs } = silentLogger();
  assert.deepEqual(readCredentialsFromProfile(file, {}, logger), { appId: 'last', appSecret: 's1' });
  assert.ok(logs.warn.some((line) => line.includes('appId 出现 2 次') && line.includes('取最后一次')));
  assert.ok(logs.warn.some((line) => line.includes('AppSecret')));
});

test('凭据：env 缺失、空串、纯空白都算缺失，两端空格被 trim', () => {
  assert.equal(resolveEnv('', 'QQBOT_SECRET', {}), '');
  assert.equal(resolveEnv('', 'QQBOT_SECRET', { QQBOT_SECRET: '' }), '');
  assert.equal(resolveEnv('', 'QQBOT_SECRET', { QQBOT_SECRET: '   ' }), '');
  assert.equal(resolveEnv('   ', 'QQBOT_SECRET', { QQBOT_SECRET: ' S ' }), 'S');
  assert.equal(resolveEnv(' 明文 ', 'QQBOT_SECRET', { QQBOT_SECRET: 'x' }), '明文');
  assert.equal(resolveEnv('__FROM_ENV__', 'QQBOT_APPID', { QQBOT_APPID: ' 1 ' }), '1');
  assert.deepEqual(readCredentialsFromProfile('/nonexistent/whatever.yml', { QQBOT_SECRET: '  ' }), {
    appId: '',
    appSecret: '',
  });
});

test('sender：只显式配了 appId 时不被 profile 整对换掉，secret 补自 profile 并 warn', async () => {
  const file = writeCredentialFile(
    ['qqbot:', '  appId: profile-id', '  appSecret: profile-secret', ''].join('\n'),
  );
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, init });
    const body = url.includes('getAppAccessToken') ? { access_token: 'TK' } : { id: 'msg-1' };
    return { ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify(body) };
  };
  const { logger, logs } = silentLogger();
  const sender = createQqTextSender({
    appId: 'explicit-id',
    appSecret: '',
    credentialPath: file,
    env: {},
    fetchImpl,
    logger,
  });
  await sender.send('c2c:O', 'x');
  assert.deepEqual(JSON.parse(seen[0].init.body), { appId: 'explicit-id', clientSecret: 'profile-secret' });
  assert.ok(logs.warn.some((line) => line.includes('只配了 appId')));
});

test('sender：显式配置是 __FROM_ENV__ 时取环境变量，不把占位符发出去', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, init });
    const body = url.includes('getAppAccessToken')
      ? { access_token: 'TK' }
      : { id: 'msg-1' };
    return { ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify(body) };
  };
  const sender = createQqTextSender({
    appId: '__FROM_ENV__',
    appSecret: '__FROM_ENV__',
    credentialPath: '/nonexistent/whatever.yml',
    env: { QQBOT_APPID: '111', QQBOT_SECRET: '222' },
    fetchImpl,
  });
  await sender.send('c2c:O', 'x');
  assert.deepEqual(JSON.parse(seen[0].init.body), { appId: '111', clientSecret: '222' });
});

/* ── index 接线 ───────────────────────────────────────────────────── */

test('index 接线：apply 后挂上三个工具，建/列/取消走通', async () => {
  const { apply } = await import('../lib/index.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-timer-wire-'));
  const registered = [];
  const disposers = [];
  const { logger } = silentLogger();
  const ctx = {
    logger,
    get: (name) => (name === 'tools' ? { register: (def) => registered.push(def) } : undefined),
    agents: { get: () => undefined },
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
      return dispose;
    },
  };

  apply(ctx, {
    enabled: true,
    sessionId: 'session-test',
    stateDbPath: path.join(tmpDir, 'timer.db'),
    tickSeconds: 60, // 别让测试期间的 tick 去真扫
    remindEnabled: true,
    appId: '123',
    appSecret: 'sec',
    ownerOpenId: 'TEST_OWNER',
    credentialPath: '/nonexistent/whatever.yml',
  });

  try {
    assert.deepEqual(registered.map((def) => def.name).sort(), [
      'timer_remind',
      'timer_remind_cancel',
      'timer_remind_list',
    ]);
    const tools = Object.fromEntries(registered.map((def) => [def.name, def]));

    const soon = new Date(Date.now() + 3_600_000);
    const pad = (n) => String(n).padStart(2, '0');
    const when = `${soon.getFullYear()}-${pad(soon.getMonth() + 1)}-${pad(soon.getDate())} ${pad(soon.getHours())}:${pad(soon.getMinutes())}`;

    const created = await tools.timer_remind.execute({ when, text: '接线测试' }, {});
    assert.match(created.id, /^rem_/);
    assert.equal(created.target, 'c2c:TEST_OWNER'); // 不传 target 走默认私聊

    const listed = await tools.timer_remind_list.execute({}, {});
    assert.equal(listed.items.length, 1);
    assert.equal(listed.items[0].text, '接线测试');

    const cancelled = await tools.timer_remind_cancel.execute({ id: created.id }, {});
    assert.deepEqual(cancelled, { id: created.id, cancelled: true });
    assert.equal((await tools.timer_remind_list.execute({}, {})).items.length, 0);
  } finally {
    disposers.forEach((dispose) => dispose());
  }
});
