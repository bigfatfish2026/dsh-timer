/**
 * dsh-timer 的调度面：规则注册、periodKey 去重、按拍往 dsh-events 发 tick。
 *
 * 这里只放新 API。旧 tasks / followup 叫醒那条路径在 index.js 原样保留，两边互不引用。
 *
 * 时序约定：
 * - 扫描周期沿用 tickSeconds（默认 2 秒），只决定「最多晚几秒叫醒」，不决定触发几次。
 * - 触发次数由 periodKey 决定：`<id>.<粒度>.<周期标识>`，publish 成功才把
 *   lastFiredAt / periodKey 写进 dsh_timer_state，重启、时钟回拨、重复扫都不会重发。
 * - tick 一律 volatile（payload 只有 name / firedAt / periodKey），不在事件表留行。
 * - events 不在时不 publish、periodKey 不推进，等它回来自会重扫当前这一拍。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { probeEvents, ev006 } from './events-port.js';

export const MIN_EVERY_MS = 5000;
export const STATE_TABLE = 'dsh_timer_state';
// 规则表：注册成功才落行，给库外（自检脚本、排查）看「注册上没有」。
// 和 STATE_TABLE 共用同一个连接、同一个 WAL。spec 存原样：cron 表达式或毫秒数。
export const RULE_TABLE = 'dsh_timer_rule';

const DAY_MS = 86_400_000;
const RETRY_BASE_MS = 1000;
const RETRY_CAP_MS = 60_000;

const pad = (n) => String(n).padStart(2, '0');

/* ── cron 解析（5 段：分 时 日 月 周，按本地时区解释） ───────────────── */

function parseField(text, min, max, label) {
  const out = new Set();
  const raw = String(text ?? '').trim();
  if (!raw) throw new Error(`cron 的${label}字段是空的`);
  for (const part of raw.split(',')) {
    if (!part) throw new Error(`cron 的${label}字段有空的段：${raw}`);
    const [rangeText, stepText] = part.split('/');
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) {
      throw new Error(`cron 的${label}字段步长非法：${part}`);
    }
    let lo;
    let hi;
    if (rangeText === '*' || rangeText === '?') {
      lo = min;
      hi = max;
    } else if (rangeText.includes('-')) {
      const [a, b] = rangeText.split('-');
      lo = Number(a);
      hi = Number(b);
    } else {
      lo = Number(rangeText);
      hi = stepText === undefined ? lo : max;
    }
    if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo > hi || lo < min || hi > max) {
      throw new Error(`cron 的${label}字段越界：${part}（允许 ${min}-${max}）`);
    }
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

export function parseCron(expr) {
  const fields = String(expr ?? '').trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`cron 需要 5 段（分 时 日 月 周），实际「${String(expr)}」`);
  }
  const minute = parseField(fields[0], 0, 59, '分');
  const hour = parseField(fields[1], 0, 23, '时');
  const dom = parseField(fields[2], 1, 31, '日');
  const month = parseField(fields[3], 1, 12, '月');
  const dow = parseField(fields[4], 0, 7, '周');
  if (dow.delete(7)) dow.add(0); // 7 与 0 都是周日
  return { expr: String(expr).trim(), minute, hour, dom, month, dow };
}

/** 周期的「粒度」：决定 periodKey 里第二段和补跑窗口有多大。 */
function granularityOf(cron) {
  if (cron.minute.size > 1) return 'minute';
  if (cron.hour.size > 1) return 'hourly';
  const domAll = cron.dom.size >= 31;
  const dowAll = cron.dow.size >= 7;
  const monthAll = cron.month.size >= 12;
  if (domAll && dowAll) return 'daily';
  if (domAll && monthAll && cron.dow.size === 1) return 'weekly';
  if (domAll && monthAll) return 'daily';
  if (dowAll && monthAll && cron.dom.size === 1) return 'monthly';
  if (dowAll && monthAll) return 'daily';
  if (dowAll && cron.month.size === 1 && cron.dom.size === 1) return 'yearly';
  // 少见的组合（例如「三月每周一」）退回分钟粒度：键更细，但绝不漏拍也不重复。
  return 'minute';
}

function cronMatches(cron, date) {
  return (
    cron.minute.has(date.getMinutes()) &&
    cron.hour.has(date.getHours()) &&
    cron.dom.has(date.getDate()) &&
    cron.month.has(date.getMonth() + 1) &&
    cron.dow.has(date.getDay())
  );
}

function periodStart(nowMs, granularity) {
  const d = new Date(nowMs);
  const y = d.getFullYear();
  const mo = d.getMonth();
  const day = d.getDate();
  switch (granularity) {
    case 'minute':
      return new Date(y, mo, day, d.getHours(), d.getMinutes());
    case 'hourly':
      return new Date(y, mo, day, d.getHours());
    case 'daily':
      return new Date(y, mo, day);
    case 'weekly': {
      const offset = (d.getDay() + 6) % 7; // 周一为一周之始
      return new Date(y, mo, day - offset);
    }
    case 'monthly':
      return new Date(y, mo, 1);
    case 'yearly':
      return new Date(y, 0, 1);
    default:
      return new Date(y, mo, day, d.getHours(), d.getMinutes());
  }
}

function nextPeriodStart(start, granularity) {
  const y = start.getFullYear();
  const mo = start.getMonth();
  const day = start.getDate();
  switch (granularity) {
    case 'minute':
      return new Date(y, mo, day, start.getHours(), start.getMinutes() + 1);
    case 'hourly':
      return new Date(y, mo, day, start.getHours() + 1);
    case 'daily':
      return new Date(y, mo, day + 1);
    case 'weekly':
      return new Date(y, mo, day + 7);
    case 'monthly':
      return new Date(y, mo + 1, 1);
    case 'yearly':
      return new Date(y + 1, 0, 1);
    default:
      return new Date(y, mo, day, start.getHours(), start.getMinutes() + 1);
  }
}

function isoWeek(date) {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const dayNum = (d.getDay() + 6) % 7; // 周一 = 0
  d.setDate(d.getDate() - dayNum + 3); // 这周的周四
  const firstThursday = new Date(d.getFullYear(), 0, 4);
  firstThursday.setDate(firstThursday.getDate() - ((firstThursday.getDay() + 6) % 7) + 3);
  return 1 + Math.round((d - firstThursday) / (7 * DAY_MS));
}

function periodId(start, granularity) {
  const y = start.getFullYear();
  const mo = pad(start.getMonth() + 1);
  const day = pad(start.getDate());
  switch (granularity) {
    case 'minute':
      return `${y}-${mo}-${day}T${pad(start.getHours())}:${pad(start.getMinutes())}`;
    case 'hourly':
      return `${y}-${mo}-${day}T${pad(start.getHours())}`;
    case 'daily':
      return `${y}-${mo}-${day}`;
    case 'weekly':
      return `${y}-W${pad(isoWeek(start))}`;
    case 'monthly':
      return `${y}-${mo}`;
    case 'yearly':
      return String(y);
    default:
      return `${y}-${mo}-${day}T${pad(start.getHours())}:${pad(start.getMinutes())}`;
  }
}

/** 这一周期里 cron 命中的时刻；命不中（或日期越界滚到下月）返回 undefined。 */
function cronDueInstant(start, granularity, cron) {
  const y = start.getFullYear();
  const mo = start.getMonth();
  const day = start.getDate();
  const minute = Math.min(...cron.minute);
  const hour = Math.min(...cron.hour);
  switch (granularity) {
    case 'minute':
      return new Date(start);
    case 'hourly':
      return new Date(y, mo, day, start.getHours(), minute);
    case 'daily':
      return new Date(y, mo, day, hour, minute);
    case 'weekly': {
      const dow = Math.min(...cron.dow);
      const offset = (dow + 6) % 7;
      return new Date(y, mo, day + offset, hour, minute);
    }
    case 'monthly':
      return new Date(y, mo, Math.min(...cron.dom), hour, minute);
    case 'yearly':
      return new Date(y, Math.min(...cron.month) - 1, Math.min(...cron.dom), hour, minute);
    default:
      return new Date(start);
  }
}

/* ── 规则校验 ─────────────────────────────────────────────────────── */

function ruleError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function everyLabel(everyMs) {
  return everyMs % 1000 === 0 ? `every${everyMs / 1000}s` : `every${everyMs}ms`;
}

/**
 * 校验并把注册入参摊成内部规则。抛错时不碰注册表。
 * 校验项：id/topic 非空、cron 与 every 二选一、every ≥ 5000、catchUp 显式二选一。
 */
export function normalizeRule(def) {
  const id = String(def?.id ?? '').trim();
  if (!id) throw ruleError('BAD_RULE', 'schedule.register 缺少 id');
  const topic = String(def?.topic ?? '').trim();
  if (!topic) throw ruleError('BAD_RULE', `规则 ${id} 缺少 topic`);

  const hasCron = def.cron !== undefined && def.cron !== null && def.cron !== '';
  const hasEvery = def.every !== undefined && def.every !== null;
  if (hasCron === hasEvery) {
    throw ruleError('BAD_RULE', `规则 ${id} 的 cron 与 every 必须二选一（不能都给，也不能都不给）`);
  }
  if (def.catchUp !== 'once' && def.catchUp !== 'skip') {
    throw ruleError('BAD_RULE', `规则 ${id} 的 catchUp 必须显式给 'once' 或 'skip'`);
  }

  if (hasCron) {
    let cron;
    try {
      cron = parseCron(def.cron);
    } catch (error) {
      throw ruleError('BAD_RULE', `规则 ${id} 的 cron 非法：${error?.message ?? error}`);
    }
    const granularity = granularityOf(cron);
    return { id, topic, catchUp: def.catchUp, kind: 'cron', cron, granularity, pending: false, disabled: false };
  }

  const everyMs = Number(def.every);
  if (!Number.isFinite(everyMs) || everyMs < MIN_EVERY_MS) {
    throw ruleError('BAD_RULE', `规则 ${id} 的 every 不能小于 ${MIN_EVERY_MS} 毫秒（实际 ${String(def.every)}）`);
  }
  return { id, topic, catchUp: def.catchUp, kind: 'every', everyMs, pending: false, disabled: false };
}

/**
 * 算这一拍：返回 { periodKey, dueAt, periodMs, granularity } 或 undefined（本周期 cron 不命中）。
 * 单独导出是给测试用的，也是 periodKey 格式的唯一实现。
 */
export function slotForRule(rule, nowMs = Date.now()) {
  if (rule.kind === 'every') {
    const every = rule.everyMs;
    const slotStart = Math.floor(nowMs / every) * every;
    const id = String(Math.floor(slotStart / 1000)); // every 用秒级时间戳对齐
    return {
      periodKey: `${rule.id}.${everyLabel(every)}.${id}`,
      dueAt: slotStart,
      slotStart,
      periodMs: every,
      granularity: everyLabel(every),
    };
  }
  const granularity = rule.granularity;
  const start = periodStart(nowMs, granularity);
  const due = cronDueInstant(start, granularity, rule.cron);
  if (!due) return undefined;
  if (periodStart(due.getTime(), granularity).getTime() !== start.getTime()) return undefined;
  if (!cronMatches(rule.cron, due)) return undefined;
  return {
    periodKey: `${rule.id}.${granularity}.${periodId(start, granularity)}`,
    dueAt: due.getTime(),
    slotStart: start.getTime(),
    periodMs: nextPeriodStart(start, granularity).getTime() - start.getTime(),
    granularity,
  };
}

/** 只算 periodKey，给排查和测试用。 */
export function periodKeyFor(def, nowMs = Date.now()) {
  const rule = normalizeRule(def);
  return slotForRule(rule, nowMs)?.periodKey;
}

/* ── 状态库：timer 自己的 sqlite（不是 tickets.db，不用迁移脚本那套） ── */

function openStateStore(dbPath, logger) {
  const memory = new Map();
  let db = null;
  try {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec(
      `CREATE TABLE IF NOT EXISTS ${STATE_TABLE} (
         id TEXT PRIMARY KEY,
         lastFiredAt TEXT NOT NULL,
         periodKey TEXT NOT NULL
       )`,
    );
    db.exec(
      `CREATE TABLE IF NOT EXISTS ${RULE_TABLE} (
         id TEXT PRIMARY KEY,
         topic TEXT NOT NULL,
         kind TEXT NOT NULL,
         spec TEXT NOT NULL,
         catchUp TEXT NOT NULL,
         registeredAt TEXT NOT NULL
       )`,
    );
    // 规则只来自代码，表是运行时副本：启动开库就清空整张表，随后各插件按代码重新注册。
    // 不清的话，某条规则这次没注册上，旧行还留着会骗人（自检/排查都以为它注册了）。
    db.exec(`DELETE FROM ${RULE_TABLE}`);
  } catch (error) {
    logger.error?.(
      `dsh-timer: 打开状态库 ${dbPath} 失败，退化成内存态（重启会重发同一拍）：${String(error?.message ?? error)}`,
    );
    db = null;
  }

  const upsert = db
    ? db.prepare(
        `INSERT INTO ${STATE_TABLE}(id, lastFiredAt, periodKey) VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET lastFiredAt = excluded.lastFiredAt, periodKey = excluded.periodKey`,
      )
    : null;

  const upsertRule = db
    ? db.prepare(
        `INSERT INTO ${RULE_TABLE}(id, topic, kind, spec, catchUp, registeredAt) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET topic = excluded.topic, kind = excluded.kind, spec = excluded.spec,
           catchUp = excluded.catchUp, registeredAt = excluded.registeredAt`,
      )
    : null;
  const deleteRule = db ? db.prepare(`DELETE FROM ${RULE_TABLE} WHERE id = ?`) : null;
  const selectRules = db
    ? db.prepare(`SELECT id, topic, kind, spec, catchUp, registeredAt FROM ${RULE_TABLE} ORDER BY id`)
    : null;

  return {
    db,
    load(id) {
      if (!db) return memory.get(id);
      try {
        const row = db.prepare(`SELECT lastFiredAt, periodKey FROM ${STATE_TABLE} WHERE id = ?`).get(id);
        return row ? { lastFiredAt: row.lastFiredAt, periodKey: row.periodKey } : undefined;
      } catch (error) {
        logger.warn?.(`dsh-timer: 读 ${STATE_TABLE} 失败：${String(error?.message ?? error)}`);
        return undefined;
      }
    },
    set(id, lastFiredAt, periodKey) {
      memory.set(id, { lastFiredAt, periodKey });
      if (!upsert) return;
      upsert.run(id, lastFiredAt, periodKey);
    },
    /** 注册成功才写：同 id 覆盖（重启后重注册不该长第二行）。写失败只 warn，不回滚注册。 */
    saveRule(row) {
      if (!upsertRule) return false;
      try {
        upsertRule.run(row.id, row.topic, row.kind, row.spec, row.catchUp, row.registeredAt);
        return true;
      } catch (error) {
        logger.warn?.(`dsh-timer: 写 ${RULE_TABLE} 失败（规则 ${row.id}）：${String(error?.message ?? error)}`);
        return false;
      }
    },
    deleteRule(id) {
      if (!deleteRule) return false;
      try {
        deleteRule.run(id);
        return true;
      } catch (error) {
        logger.warn?.(`dsh-timer: 删 ${RULE_TABLE} 失败（规则 ${id}）：${String(error?.message ?? error)}`);
        return false;
      }
    },
    /** 只读列表；库打不开/读失败返回 null，调用方自己退回内存视图。 */
    listRules() {
      if (!selectRules) return null;
      try {
        return selectRules.all().map((row) => ({ ...row }));
      } catch (error) {
        logger.warn?.(`dsh-timer: 读 ${RULE_TABLE} 失败：${String(error?.message ?? error)}`);
        return null;
      }
    },
    close() {
      try {
        db?.close();
      } catch {
        /* 关不掉就算了 */
      }
    },
  };
}

/* ── 服务本体 ─────────────────────────────────────────────────────── */

function isThenable(value) {
  return Boolean(value) && typeof value.then === 'function';
}

/**
 * 造一个 schedule 服务。
 * @returns {{ service: {register:Function, unregister:Function, list:Function, listRules:Function}, scan:Function, dispose:Function, logSummary:Function }}
 */
export function createSchedule({
  ctx,
  logger = console,
  dbPath,
  tickSeconds = 2,
  now = () => Date.now(),
  eventsProbe = probeEvents,
} = {}) {
  const rules = new Map();
  const retries = new Map(); // periodKey → { ruleId, topic, payload, periodKey, firstFailedAt, periodMs, attempts, nextAt }
  const tickMs = Math.max(1, Number(tickSeconds) || 2) * 1000;
  const graceMs = Math.max(3000, tickMs + 1000); // skip 的容差：晚于这个就算「错过」
  let store = null;
  let scanning = false;
  let degraded = !eventsProbe(ctx);

  function state() {
    if (!store) store = openStateStore(dbPath, logger);
    return store;
  }

  /** pending 规则的补校验：events 一出现就查，查不到就 error 一次并停用。 */
  function validatePending(events) {
    if (!events) return 0;
    let fixed = 0;
    for (const rule of rules.values()) {
      if (!rule.pending) continue;
      rule.pending = false;
      if (events.hasEvent === undefined) {
        logger.warn?.(`dsh-timer: events 服务在，但认不出注册表查询接口，规则 ${rule.id} 的 topic 校验跳过`);
        continue;
      }
      let ok = false;
      try {
        ok = events.hasEvent(rule.topic) === true;
      } catch (error) {
        logger.warn?.(`dsh-timer: 查 topic ${rule.topic} 失败：${String(error?.message ?? error)}`);
        continue;
      }
      if (ok) {
        logger.info?.(`dsh-timer: 规则 ${rule.id} 的 topic ${rule.topic} 补校验通过`);
        fixed += 1;
      } else {
        rule.disabled = true;
        logger.error?.(ev006(rule.topic, rule.id).message);
      }
    }
    return fixed;
  }

  /** events 在/不在只打一次日志，别每 2 秒刷屏。 */
  function trackEvents(events) {
    const present = Boolean(events);
    if (present === !degraded) return;
    degraded = !present;
    if (present) logger.info?.('dsh-timer: events 服务回来了，调度恢复发布');
    else logger.warn?.('dsh-timer: 没有 events 服务，tick 不发布、periodKey 不推进，等它回来重扫当前拍');
  }

  async function publishAndRecord(rule, payload, periodKey, nowMs, events) {
    const firedAt = new Date(nowMs).toISOString();
    const st = state();
    if (st.db) {
      // publish 与两列状态同一个事务：要么都成，要么都不成。
      st.db.exec('BEGIN IMMEDIATE');
      let result;
      try {
        result = events.publish({ name: rule.topic, payload });
      } catch (error) {
        try {
          st.db.exec('ROLLBACK');
        } catch {
          /* 已经回滚了 */
        }
        throw error;
      }
      if (isThenable(result)) {
        // 文档约定 publish 同步；真撞上异步实现也不能把事务挂在 await 上。
        st.db.exec('ROLLBACK');
        result = await result;
        st.set(rule.id, firedAt, periodKey);
        return result;
      }
      try {
        st.set(rule.id, firedAt, periodKey);
        st.db.exec('COMMIT');
      } catch (error) {
        try {
          st.db.exec('ROLLBACK');
        } catch {
          /* 已经回滚了 */
        }
        throw error;
      }
      return result;
    }
    let result = events.publish({ name: rule.topic, payload });
    if (isThenable(result)) result = await result;
    st.set(rule.id, firedAt, periodKey);
    return result;
  }

  function enqueueRetry(rule, payload, slot, nowMs, error) {
    const existing = retries.get(slot.periodKey);
    if (existing) {
      existing.attempts += 1;
      existing.lastError = String(error?.message ?? error);
      existing.nextAt = nowMs + Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** existing.attempts);
      return;
    }
    retries.set(slot.periodKey, {
      ruleId: rule.id,
      topic: rule.topic,
      payload,
      periodKey: slot.periodKey,
      firstFailedAt: nowMs,
      periodMs: slot.periodMs,
      attempts: 1,
      nextAt: nowMs + RETRY_BASE_MS,
      lastError: String(error?.message ?? error),
    });
  }

  async function drainRetries(nowMs, events) {
    if (!retries.size) return;
    for (const [key, entry] of retries) {
      if (nowMs - entry.firstFailedAt > entry.periodMs) {
        retries.delete(key);
        logger.warn?.(
          `dsh-timer: 重试过期丢弃 period=${key}（超过一个周期 ${entry.periodMs}ms，失败 ${entry.attempts} 次，最后错误：${entry.lastError}）`,
        );
        continue;
      }
      if (!events?.publish) continue;
      if (nowMs < entry.nextAt) continue;
      const rule = rules.get(entry.ruleId);
      if (!rule || rule.disabled) {
        retries.delete(key);
        continue;
      }
      try {
        await publishAndRecord(rule, entry.payload, entry.periodKey, nowMs, events);
        rule.lastFiredAt = new Date(nowMs).toISOString();
        rule.periodKey = entry.periodKey;
        retries.delete(key);
        logger.info?.(`dsh-timer: 重试成功 period=${key}（失败 ${entry.attempts} 次后恢复）`);
      } catch (error) {
        entry.attempts += 1;
        entry.lastError = String(error?.message ?? error);
        entry.nextAt = nowMs + Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** entry.attempts);
        logger.error?.(
          `dsh-timer: tick 重试失败 topic=${entry.topic} period=${key} 失败次数=${entry.attempts}：${entry.lastError}`,
        );
      }
    }
  }

  /** 发一拍。返回 true 表示真的 publish 成功并记了账。 */
  async function fire(rule, slot, nowMs, events) {
    const payload = {
      name: rule.topic,
      firedAt: new Date(nowMs).toISOString(),
      periodKey: slot.periodKey,
    };
    if (!events?.publish) return false; // 降级：不发布也不推进，日志在 trackEvents 里打
    try {
      await publishAndRecord(rule, payload, slot.periodKey, nowMs, events);
      rule.lastFiredAt = payload.firedAt;
      rule.periodKey = slot.periodKey;
      logger.info?.(`dsh-timer: tick ${rule.topic} period=${slot.periodKey}`);
      return true;
    } catch (error) {
      enqueueRetry(rule, payload, slot, nowMs, error);
      logger.error?.(
        `dsh-timer: tick 发布失败 topic=${rule.topic} period=${slot.periodKey} 失败次数=1：${String(error?.message ?? error)}`,
      );
      return false;
    }
  }

  /** 扫一遍：补校验 → 清重试队列 → 逐条算这一拍。返回本轮发布数。 */
  async function scan(nowMs = now()) {
    if (scanning) return 0;
    scanning = true;
    let fired = 0;
    try {
      const events = eventsProbe(ctx);
      trackEvents(events);
      validatePending(events);
      await drainRetries(nowMs, events);
      for (const rule of rules.values()) {
        if (rule.disabled || rule.pending) continue;
        const slot = slotForRule(rule, nowMs);
        if (!slot) continue;
        if (nowMs < slot.dueAt) continue;
        if (rule.periodKey === slot.periodKey) continue;
        // 这一拍已经在重试队列里：交给 drainRetries 按退避重试，主循环不再另发一条
        if (retries.has(slot.periodKey)) continue;
        if (rule.catchUp === 'skip' && nowMs - slot.dueAt > graceMs) continue;
        if (await fire(rule, slot, nowMs, events)) fired += 1;
      }
    } finally {
      scanning = false;
    }
    return fired;
  }

  function register(def) {
    const rule = normalizeRule(def); // 先校验形状，抛错时注册表一个字没动
    if (rules.has(rule.id)) {
      throw ruleError('DUP_RULE_ID', `schedule.register 的 id 重复：${rule.id}（id 必须全局唯一）`);
    }

    const events = eventsProbe(ctx);
    if (events) {
      if (events.hasEvent === undefined) {
        logger.warn?.(`dsh-timer: events 服务在，但认不出注册表查询接口，规则 ${rule.id} 的 topic 不校验`);
      } else if (events.hasEvent(rule.topic) !== true) {
        throw ev006(rule.topic, rule.id); // 注册即校验，绝不拖到第一次触发
      }
    } else {
      rule.pending = true; // events 还没起来：先收下，等它出现补校验
    }

    const saved = state().load(rule.id);
    if (saved) {
      rule.lastFiredAt = saved.lastFiredAt;
      rule.periodKey = saved.periodKey;
    }
    rule.registeredAt = new Date(now()).toISOString();
    rules.set(rule.id, rule);
    // 注册成功才落规则表：上面任何一步抛错（EV-006 / 参数错 / id 重复）都走不到这里，
    // 所以失败路径不可能留下半行。
    state().saveRule({
      id: rule.id,
      topic: rule.topic,
      kind: rule.kind,
      spec: rule.kind === 'cron' ? rule.cron.expr : String(rule.everyMs),
      catchUp: rule.catchUp,
      registeredAt: rule.registeredAt,
    });
    logger.info?.(
      `dsh-timer: 注册规则 ${rule.id}（${rule.kind === 'cron' ? `cron ${rule.cron.expr} → ${rule.granularity}` : everyLabel(rule.everyMs)} → ${rule.topic}，catchUp=${rule.catchUp}），当前共 ${rules.size} 条${rule.pending ? '，等 events 补校验' : ''}`,
    );
    return { id: rule.id, topic: rule.topic, pending: rule.pending };
  }

  function unregister(id) {
    const key = String(id ?? '');
    const existed = rules.delete(key);
    for (const [periodKey, entry] of retries) {
      if (entry.ruleId === key) retries.delete(periodKey);
    }
    // 内存里没有也照样删：上一次进程退出前注册过、这次没重注册的残留行要清掉，库才是现状。
    state().deleteRule(key);
    if (existed) logger.info?.(`dsh-timer: 注销规则 ${key}`);
    return existed;
  }

  function list() {
    return [...rules.values()].map((rule) => ({
      id: rule.id,
      topic: rule.topic,
      cron: rule.kind === 'cron' ? rule.cron.expr : undefined,
      every: rule.kind === 'every' ? rule.everyMs : undefined,
      catchUp: rule.catchUp,
      pending: rule.pending,
      disabled: rule.disabled,
      lastFiredAt: rule.lastFiredAt,
      periodKey: rule.periodKey,
    }));
  }

  /** 只读规则表：排查「注册上没有」用，数据来源是库里的 dsh_timer_rule。库不可用退回内存视图。 */
  function listRules() {
    const rows = state().listRules();
    if (rows) return rows;
    return [...rules.values()].map((rule) => ({
      id: rule.id,
      topic: rule.topic,
      kind: rule.kind,
      spec: rule.kind === 'cron' ? rule.cron.expr : String(rule.everyMs),
      catchUp: rule.catchUp,
      registeredAt: rule.registeredAt,
    }));
  }

  function logSummary(phase = '启动') {
    const events = eventsProbe(ctx);
    logger.info?.(
      `dsh-timer: schedule ${phase}：规则 ${rules.size} 条，events ${events ? '在' : '不在'}，降级=${events ? '否' : '是'}`,
    );
  }

  let disposed = false;
  function dispose() {
    if (disposed) return;
    disposed = true;
    store?.close();
    store = null; // 关掉的连接不能再被 register/unregister 拿去用
    retries.clear();
    rules.clear();
  }

  logSummary();

  return {
    service: { register, unregister, list, listRules },
    scan,
    dispose,
    logSummary,
  };
}
