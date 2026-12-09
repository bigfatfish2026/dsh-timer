/**
 * dsh-timer 的一次性提醒：到点直接往 QQ 发一条消息，不经会话、不开新轮次。
 *
 * 与周期规则（schedule.js）的区别：
 * - 规则是「按周期投事件」，落在 dsh_timer_rule，到点只 publish；
 * - reminder 是「发一条消息」，到点直接出站，模型完全不知情，也不消耗一轮对话。
 *
 * 提醒分两种（表里的 kind 列）：
 * - kind='owner'：到点直接发 QQ 给用户，不进会话。老行、老调用都落这里，行为不变。
 * - kind='self'：到点叫醒用户自己的主会话（agent.followup），让用户开一轮去干活；
 *   唤醒失败按同样的退避重试，重试耗尽后降级成 QQ 发给用户，正文带前缀，不让提醒丢。
 *
 * 存 timer 自己的 sqlite（和 dsh_timer_state / dsh_timer_rule 同一个库文件，
 * 独立的表 dsh_timer_reminder），不动规则表语义：dsh_timer_rule 只装周期规则。
 *
 * 去重与并发：
 * - 每条从 pending 出发送前先 CAS 成 sending（`UPDATE ... WHERE state='pending'`），
 *   并发的两次扫描只有一次能拿到 changes=1，因此同一 id 只发一次；
 * - 发成功即删行（一次性）；失败按退避重试，尝试次数用尽转 failed 并保留，list 看得见；
 * - sending 是瞬态，进程崩在中间会卡住，所以开库时统一复位成 pending。
 *
 * 补发：
 * - 进程停机/重启错过了时点，启动后第一次扫描会把 dueAt 早已过去的条目补发一次，
 *   正文前加前缀「（补发，原定 HH:MM）」；catchUp=false 时改为丢弃并 warn，不静默。
 * - 「早已过去」的判定是超过 graceMs（默认 3 秒，约等于一个 tick 的容差）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export const REMINDER_TABLE = 'dsh_timer_reminder';
/** 发起 + 重试一共最多试几次（默认 1 次首发 + 3 次重试）。 */
export const DEFAULT_MAX_ATTEMPTS = 4;

const pad = (n) => String(n).padStart(2, '0');
const hhmm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const iso = (d) => new Date(d).toISOString();

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/* ── when 解析 ────────────────────────────────────────────────────── */

// 本地时区的「年-月-日 时:分(:秒)」，空格和 T 都收
const RE_ABS = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/;
// 带时区标记的 ISO8601：Z 或 ±HH:MM，交给 Date.parse 按绝对时刻解释
const RE_ISO_TZ = /^(\d{4})-(\d{2})-(\d{2})T(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/;
// 只有钟点：当天最近的一次，过了就顺延到明天同一时刻
const RE_HM = /^(\d{1,2}):(\d{2})$/;

function badWhen(message) {
  return codedError('BAD_WHEN', message);
}

/**
 * 把 when 解析成绝对时刻。
 *
 * 认三种写法：
 * 1. `2026-11-10 18:00`（也收 `2026-11-10 18:00:30`、`2026-11-10T18:00`）——按本机时区；
 * 2. 带时区的 ISO8601，如 `2026-11-10T10:00:00Z`、`2026-11-10T18:00+08:00`——绝对时刻；
 * 3. `18:00`——今天这一刻；今天这一刻已经过去（含同一分钟）就取明天同一时刻。
 *
 * 绝对写法的时刻落在过去、日期不存在（2026-02-30）、钟点越界（25:00）一律抛 BAD_WHEN。
 *
 * @returns {{ dueAt: Date, raw: string, kind: 'absolute' | 'clock' }}
 */
export function parseWhen(when, nowMs = Date.now()) {
  const raw = String(when ?? '').trim();
  if (!raw) {
    throw badWhen('when 是空的（可以用 2026-11-10 18:00、ISO8601、18:00）');
  }

  const tz = RE_ISO_TZ.exec(raw);
  if (tz) {
    const ms = Date.parse(raw);
    if (!Number.isFinite(ms)) throw badWhen(`when 不是合法时刻：${raw}`);
    if (ms <= nowMs) throw badWhen(`when 已经过去了：${raw}`);
    // 用 raw 里的偏移解释，但显示仍按本机时区，交给调用方
    return { dueAt: new Date(ms), raw, kind: 'absolute' };
  }

  const abs = RE_ABS.exec(raw);
  if (abs) {
    const [, y, mo, d, h, mi, s] = abs;
    const sec = Number(s ?? 0);
    const date = new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), sec);
    // 回读校验：2026-02-30 会被 Date 悄悄滚到 3 月 2 日，必须当场拒
    if (
      date.getFullYear() !== Number(y) ||
      date.getMonth() + 1 !== Number(mo) ||
      date.getDate() !== Number(d) ||
      date.getHours() !== Number(h) ||
      date.getMinutes() !== Number(mi) ||
      date.getSeconds() !== sec
    ) {
      throw badWhen(`when 里这个日期/时刻不存在：${raw}`);
    }
    if (date.getTime() <= nowMs) throw badWhen(`when 已经过去了：${raw}`);
    return { dueAt: date, raw, kind: 'absolute' };
  }

  const hm = RE_HM.exec(raw);
  if (hm) {
    const h = Number(hm[1]);
    const mi = Number(hm[2]);
    if (h > 23 || mi > 59) {
      throw badWhen(`when 的钟点越界：${raw}（小时 0-23，分钟 0-59）`);
    }
    const now = new Date(nowMs);
    let date = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, mi);
    if (date.getTime() <= nowMs) {
      date = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, h, mi);
    }
    return { dueAt: date, raw, kind: 'clock' };
  }

  throw badWhen(`认不出 when 的写法：${raw}（可以用 2026-11-10 18:00、ISO8601、18:00）`);
}

/** target 只收 `c2c:openid` / `group:openid`。 */
export function parseTarget(input) {
  const raw = String(input ?? '').trim();
  const m = /^(c2c|group):(.+)$/.exec(raw);
  if (!m) {
    throw codedError('BAD_TARGET', `target 格式不对：${raw || '(空)'}（要 c2c:openid 或 group:openid）`);
  }
  return `${m[1]}:${m[2]}`;
}

/** 降级时给用户的正文前缀：让人一看就知道原本是「叫醒用户」那条没叫成。 */
export const WAKE_FALLBACK_PREFIX = '[叫醒失败，用户自己那条提醒] ';

/** mode 只认 'owner' / 'self'，不写算 'owner'（老调用行为不变）。 */
export function parseMode(input) {
  const raw = String(input ?? '').trim().toLowerCase();
  if (!raw) return 'owner';
  if (raw === 'owner' || raw === 'self') return raw;
  throw codedError('BAD_MODE', `mode 只认 owner / self：${raw}`);
}

/* ── 存储 ─────────────────────────────────────────────────────────── */

function openStore(dbPath, logger) {
  let db = null;
  try {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec(
      `CREATE TABLE IF NOT EXISTS ${REMINDER_TABLE} (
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
         sentAt TEXT,
         kind TEXT NOT NULL DEFAULT 'owner'
       )`,
    );
    // 老库没有 kind 列：幂等补一列，已有行按默认值落 'owner'（原来的发 QQ 行为）
    const columns = db.prepare(`PRAGMA table_info(${REMINDER_TABLE})`).all();
    if (!columns.some((column) => column.name === 'kind')) {
      db.exec(`ALTER TABLE ${REMINDER_TABLE} ADD COLUMN kind TEXT NOT NULL DEFAULT 'owner'`);
      logger.info?.(`dsh-timer: ${REMINDER_TABLE} 补上 kind 列，老提醒按 'owner' 处理`);
    }
    db.exec(`CREATE INDEX IF NOT EXISTS ${REMINDER_TABLE}_due ON ${REMINDER_TABLE}(state, dueAt)`);
    // sending 是瞬态：上一次进程死在发送中间，行会永远卡住，开库统一复位
    db.exec(`UPDATE ${REMINDER_TABLE} SET state = 'pending' WHERE state = 'sending'`);
  } catch (error) {
    logger.error?.(
      `dsh-timer: 打开提醒库 ${dbPath} 失败，一次性提醒不可用：${String(error?.message ?? error)}`,
    );
    db = null;
  }

  const stmt = db
    ? {
        insert: db.prepare(
          `INSERT INTO ${REMINDER_TABLE}(id, dueAt, whenRaw, text, target, createdAt, state, attempts, kind)
           VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?)`,
        ),
        one: db.prepare(`SELECT * FROM ${REMINDER_TABLE} WHERE id = ?`),
        selectAll: db.prepare(`SELECT * FROM ${REMINDER_TABLE} ORDER BY dueAt ASC, createdAt ASC`),
        due: db.prepare(
          `SELECT * FROM ${REMINDER_TABLE}
           WHERE state = 'pending' AND dueAt <= ?
             AND (nextAttemptAt IS NULL OR nextAttemptAt <= ?)
           ORDER BY dueAt ASC`,
        ),
        claim: db.prepare(
          `UPDATE ${REMINDER_TABLE} SET state = 'sending', attempts = attempts + 1
           WHERE id = ? AND state = 'pending' AND dueAt <= ?
             AND (nextAttemptAt IS NULL OR nextAttemptAt <= ?)`,
        ),
        remove: db.prepare(`DELETE FROM ${REMINDER_TABLE} WHERE id = ?`),
        fail: db.prepare(
          `UPDATE ${REMINDER_TABLE} SET state = ?, attempts = ?, lastError = ?, nextAttemptAt = ?
           WHERE id = ?`,
        ),
      }
    : null;

  const shape = (row) =>
    row
      ? {
          id: row.id,
          dueAt: row.dueAt,
          when: row.whenRaw,
          text: row.text,
          target: row.target,
          createdAt: row.createdAt,
          state: row.state,
          kind: row.kind === 'self' ? 'self' : 'owner',
          attempts: Number(row.attempts ?? 0),
          nextAttemptAt: row.nextAttemptAt ?? undefined,
          lastError: row.lastError ?? undefined,
          sentAt: row.sentAt ?? undefined,
        }
      : undefined;

  return {
    get ready() {
      return Boolean(stmt);
    },
    add(row) {
      try {
        stmt.insert.run(row.id, row.dueAt, row.when, row.text, row.target, row.createdAt, row.kind ?? 'owner');
        return true;
      } catch (error) {
        logger.warn?.(`dsh-timer: 写 ${REMINDER_TABLE} 失败（${row.id}）：${String(error?.message ?? error)}`);
        return false;
      }
    },
    list() {
      if (!stmt) return [];
      try {
        return stmt.selectAll.all().map(shape);
      } catch (error) {
        logger.warn?.(`dsh-timer: 读 ${REMINDER_TABLE} 失败：${String(error?.message ?? error)}`);
        return [];
      }
    },
    get(id) {
      if (!stmt) return undefined;
      try {
        return shape(stmt.one.get(String(id)));
      } catch {
        return undefined;
      }
    },
    due(nowIso) {
      if (!stmt) return [];
      try {
        return stmt.due.all(nowIso, nowIso).map(shape);
      } catch (error) {
        logger.warn?.(`dsh-timer: 扫 ${REMINDER_TABLE} 失败：${String(error?.message ?? error)}`);
        return [];
      }
    },
    /** 返回 true 才允许发送：并发的两次扫描只有一次能抢到。 */
    claim(id, nowIso) {
      if (!stmt) return false;
      try {
        return Number(stmt.claim.run(String(id), nowIso, nowIso).changes) > 0;
      } catch (error) {
        logger.warn?.(`dsh-timer: 认领提醒 ${id} 失败：${String(error?.message ?? error)}`);
        return false;
      }
    },
    remove(id) {
      if (!stmt) return false;
      try {
        return Number(stmt.remove.run(String(id)).changes) > 0;
      } catch (error) {
        logger.warn?.(`dsh-timer: 删提醒 ${id} 失败：${String(error?.message ?? error)}`);
        return false;
      }
    },
    fail(id, state, attempts, lastError, nextAttemptAt) {
      if (!stmt) return false;
      try {
        stmt.fail.run(state, attempts, lastError, nextAttemptAt, String(id));
        return true;
      } catch (error) {
        logger.warn?.(`dsh-timer: 记提醒 ${id} 失败态出错：${String(error?.message ?? error)}`);
        return false;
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

/* ── 服务 ─────────────────────────────────────────────────────────── */

/**
 * 造一个一次性提醒服务。
 *
 * @param {object} options
 * @param {string} options.dbPath       timer 自己的 sqlite（与 dsh_timer_state 同库文件）
 * @param {{ send: (target: string, text: string) => Promise<unknown> }} options.sender 出站发送器
 * @param {() => number} [options.now]  时钟，测试可注入
 * @param {number} [options.graceMs]    宽限：超过就按「补发」处理
 * @param {boolean} [options.catchUp]   错过时点后是否补发（false = 丢弃并 warn）
 * @param {number} [options.maxAttempts] 首发 + 重试的上限次数
 * @param {string} [options.defaultTarget] 不传 target 时的默认出站目标
 * @param {{ wake: (text: string) => Promise<unknown> }} [options.waker] kind='self' 的唤醒器
 */
export function createReminderService({
  dbPath,
  logger = console,
  sender,
  now = () => Date.now(),
  graceMs = 3000,
  catchUp = true,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  retryBaseMs = 1000,
  defaultTarget = '',
  waker,
} = {}) {
  const store = openStore(dbPath, logger);
  const limit = Math.max(1, Number(maxAttempts) || DEFAULT_MAX_ATTEMPTS);
  let scanning = false;
  // 没配 waker（工具没挂/宿主太老）时 self 提醒也别静默成功，当成一次失败走退避
  const wakeSession =
    waker && typeof waker.wake === 'function'
      ? waker.wake.bind(waker)
      : async () => {
          throw codedError('NO_WAKER', '没配唤醒器，自己那条提醒叫不醒会话');
        };

  function requireReady() {
    if (!store.ready) {
      throw codedError('STORE_DOWN', `提醒库 ${dbPath} 打不开，一次性提醒不可用`);
    }
  }

  /**
   * 新建一条提醒。
   * @param {{ when: string, text: string, target?: string, mode?: string }} input
   *   mode='owner'（默认）到点直接发 QQ；mode='self' 到点唤醒主会话，target 只当降级出口
   */
  function create({ when, text, target, mode } = {}) {
    requireReady();
    const kind = parseMode(mode);
    const body = String(text ?? '').trim();
    if (!body) throw codedError('BAD_TEXT', 'text 是空的，提醒正文不能为空');
    const parsed = parseWhen(when, now());
    const targetRaw = target === undefined || target === null || target === '' ? defaultTarget : target;
    // self 模式没有降级目标也能建：真到重试耗尽时没处发，才在 scan 里标 failed
    const where = targetRaw ? parseTarget(targetRaw) : '';
    if (!where && kind === 'owner') {
      throw codedError('BAD_TARGET', '没给 target，配置里也没有默认私聊 openid');
    }
    const id = `rem_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const row = {
      id,
      dueAt: iso(parsed.dueAt),
      when: parsed.raw,
      text: body,
      target: where,
      createdAt: iso(now()),
      kind,
    };
    if (!store.add(row)) throw codedError('STORE_WRITE', `提醒 ${id} 没写进去`);
    logger.info?.(
      `dsh-timer: 记下提醒 ${id}（${kind === 'self' ? '叫醒用户' : `→ ${where}`}）`
        + ` @ ${parsed.dueAt.toLocaleString('zh-CN')}`,
    );
    return { ...row, whenRaw: undefined, dueAtLocal: hhmm(parsed.dueAt) };
  }

  /** 全部条目（含 failed），按到点时间排。 */
  function list() {
    return store.list();
  }

  /** 取消一条：删行。返回 true 表示确实删掉了。 */
  function cancel(id) {
    const key = String(id ?? '').trim();
    if (!key) throw codedError('BAD_ID', 'cancel 需要 id');
    const existed = store.get(key) !== undefined;
    if (!existed) return false;
    store.remove(key);
    logger.info?.(`dsh-timer: 取消提醒 ${key}`);
    return true;
  }

  /**
   * 扫一遍到点的提醒并发送。返回本轮真正发出去的条数。
   * 正常 tick 与启动补发走的是同一个函数：到点就发，错过就按 catchUp 决定补发还是丢弃。
   */
  async function scan() {
    if (scanning) return 0;
    scanning = true;
    let sent = 0;
    try {
      const nowMs = now();
      const nowIso = iso(nowMs);
      for (const row of store.due(nowIso)) {
        // 先认领再发：并发的两次扫描只有一次能拿到 changes=1
        if (!store.claim(row.id, nowIso)) continue;
        const dueMs = Date.parse(row.dueAt);
        const late = Number.isFinite(dueMs) && nowMs - dueMs > graceMs;

        if (late && catchUp === false) {
          store.remove(row.id);
          logger.warn?.(
            `dsh-timer: 提醒 ${row.id} 错过时点（原定 ${row.dueAt}），catchUp 关着，丢弃：${row.text.slice(0, 40)}`,
          );
          continue;
        }

        const body = late ? `（补发，原定 ${hhmm(new Date(dueMs))}）${row.text}` : row.text;
        const attempt = row.attempts + 1; // claim 时数据库里已经 +1，这里算上本次

        // kind='self'：叫醒主会话；失败退避重试，耗尽后降级发 QQ，别让提醒丢
        if (row.kind === 'self') {
          try {
            await wakeSession(body);
            store.remove(row.id);
            sent += 1;
            logger.info?.(
              `dsh-timer: 自己那条提醒 ${row.id} 已唤醒主会话${late ? '（补发）' : ''}：${body.slice(0, 40)}`,
            );
          } catch (error) {
            const message = String(error?.message ?? error);
            if (attempt < limit) {
              const nextAt = iso(nowMs + retryBaseMs * 2 ** (attempt - 1));
              store.fail(row.id, 'pending', attempt, message, nextAt);
              logger.warn?.(`dsh-timer: 叫醒失败第 ${attempt} 次，${nextAt} 再试：${message}`);
            } else {
              const fallbackTarget = row.target || defaultTarget;
              if (!fallbackTarget) {
                store.fail(row.id, 'failed', attempt, `${message}；没有可用的降级出口`, null);
                logger.error?.(`dsh-timer: 叫醒失败 ${attempt} 次且没有 QQ 兜底，标记 failed：${message}`);
              } else {
                try {
                  await sender.send(fallbackTarget, `${WAKE_FALLBACK_PREFIX}${body}`);
                  store.remove(row.id);
                  sent += 1;
                  logger.warn?.(
                    `dsh-timer: 叫醒失败 ${attempt} 次，已降级发 QQ ${fallbackTarget}：${body.slice(0, 40)}`,
                  );
                } catch (fallbackError) {
                  const second = String(fallbackError?.message ?? fallbackError);
                  store.fail(row.id, 'failed', attempt, `${message}；降级发送也失败：${second}`, null);
                  logger.error?.(`dsh-timer: 自己那条提醒 ${row.id} 降级发送也失败，标记 failed：${second}`);
                }
              }
            }
          }
          continue;
        }

        try {
          await sender.send(row.target, body);
          store.remove(row.id); // 一次性：发完即删
          sent += 1;
          logger.info?.(
            `dsh-timer: 提醒 ${row.id} 已发往 ${row.target}${late ? '（补发）' : ''}：${body.slice(0, 40)}`,
          );
        } catch (error) {
          const message = String(error?.message ?? error);
          if (attempt >= limit) {
            store.fail(row.id, 'failed', attempt, message, null);
            logger.error?.(`dsh-timer: 提醒 ${row.id} 发送失败 ${attempt} 次，标记 failed 保留：${message}`);
          } else {
            const nextAt = iso(nowMs + retryBaseMs * 2 ** (attempt - 1));
            store.fail(row.id, 'pending', attempt, message, nextAt);
            logger.warn?.(`dsh-timer: 提醒 ${row.id} 第 ${attempt} 次发送失败，${nextAt} 再试：${message}`);
          }
        }
      }
    } finally {
      scanning = false;
    }
    return sent;
  }

  function dispose() {
    store.close();
  }

  return { create, list, cancel, scan, dispose, ready: () => store.ready };
}
