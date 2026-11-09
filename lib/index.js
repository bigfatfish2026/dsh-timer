/**
 * dsh-timer — 按钟点自己叫醒鱼鱼
 *
 * 为什么要有它：QQ 会话里的鱼鱼只有收到一条消息才会动。她说了「12 点你自己开始」，
 * 那就得有个东西在 12:00 替她把这句话塞回会话里，而不是等她开口。
 *
 * 做法：每 tickSeconds 秒看一眼本地时钟，命中 tasks 里的 HH:MM 就往她的私聊会话
 * followup 一条 user 消息（source.kind = 'dsh-timer'）。同一个时间点同一天只触发一次；
 * 会话正忙就等到下一 tick 再试，不丢。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import z from '@deepseek-ai/schemastery';
import { createSchedule } from './schedule.js';
import { createReminderService } from './remind.js';
import { createQqTextSender, DEFAULT_CREDENTIAL_PATH } from './remind-sender.js';
import { registerRemindTools } from './remind-tools.js';

export const name = 'dsh-timer';
export const inject = ['agents', 'timer'];

export const Config = z.object({
  enabled: z.boolean().default(true),
  // 不填就从 qqbot 的偏好文件里认她的私聊会话
  sessionId: z.string().default(''),
  qqPrefsPath: z.string().default(path.join(os.homedir(), '.dsh-qqbot', 'model-prefs.json')),
  ownerOpenId: z.string().default(''),
  statePath: z.string().default(path.join(os.homedir(), 'fatfish', 'timer', 'timer.state.json')),
  // 新调度面的状态库：timer 自己的 sqlite，和 tickets.db 无关
  stateDbPath: z.string().default(path.join(os.homedir(), 'fatfish', 'timer', 'timer.db')),
  // 新调度面总开关（只影响 schedule，不影响旧 tasks 路径）
  scheduleEnabled: z.boolean().default(true),
  // 一次性提醒（timer_remind）：到点直接发 QQ 消息，不经会话
  remindEnabled: z.boolean().default(true),
  // 出站凭据：留空就从 credentialPath 里读（和 notify.sh 同源，过渡用）
  appId: z.string().default(''),
  appSecret: z.string().default(''),
  credentialPath: z.string().default(DEFAULT_CREDENTIAL_PATH),
  // 停机/重启错过的提醒，启动后补发一次；false 就丢弃（只 warn，不静默）
  remindCatchUp: z.boolean().default(true),
  // 首发 + 重试一共最多几次，默认 1 发 + 3 重试
  remindMaxAttempts: z.number().step(1).min(1).max(10).default(4),
  tickSeconds: z.number().step(1).min(1).max(300).default(2),
  // 每条：{ at: 'HH:MM', prompt: '说什么', days: [1-7]，once: true 只响一次 }
  tasks: z
    .array(
      z.object({
        at: z.string(),
        prompt: z.string(),
        days: z.array(z.number().step(1)).default([]),
        once: z.boolean().default(false),
      }),
    )
    .default([]),
});

const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const hhmm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;

const DEFAULTS = {
  enabled: true,
  sessionId: '',
  qqPrefsPath: path.join(os.homedir(), '.dsh-qqbot', 'model-prefs.json'),
  ownerOpenId: '',
  statePath: path.join(os.homedir(), 'fatfish', 'timer', 'timer.state.json'),
  stateDbPath: path.join(os.homedir(), 'fatfish', 'timer', 'timer.db'),
  scheduleEnabled: true,
  remindEnabled: true,
  appId: '',
  appSecret: '',
  credentialPath: DEFAULT_CREDENTIAL_PATH,
  remindCatchUp: true,
  remindMaxAttempts: 4,
  tickSeconds: 2,
  tasks: [],
};

// 重入锁：tick 是 async 的，state.fired 要等 followup 返回才写。
// 没有这把锁时，followup 慢于 tick 间隔就会在同一个 HH:MM 上重复叫醒。
// 但锁不能永久卡死：持有超过 LOCK_TIMEOUT_MS 就强制释放，宁可偶尔重发也不能停摆。
// 超时值默认 60 秒，测试用 DSH_TIMER_LOCK_TIMEOUT_MS 压短。
const LOCK_TIMEOUT_MS = Number(process.env.DSH_TIMER_LOCK_TIMEOUT_MS) || 60_000;

let ticking = false;
let tickStartedAt = 0;
let tickSkipped = 0; // 本轮持锁期间被让路跳过的 tick 数
let lockToken = 0; // 强制释放时作废旧一轮的 finally，别让它误清新锁

// 单例守卫：同进程只许挂一个实例。热重载残留或重复加载都会撞上。
let instance = null;
const DUPLICATE_MSG = 'dsh-timer 已在当前进程注册过，请检查是否重复加载或热重载残留';

/* ── qqbot 的偏好文件：只走 `qqbot/prefs` 接口 ─────────────────────────
 * 路径、格式、并发写语义都归 qqbot 管，这里不再自己 readFileSync 那个文件。
 * 出口不在（没装 qqbot、或 qqbot 还在扫码未绑定）时打一次 warning，退回读文件。
 */
const PREFS_SERVICE = 'qqbot/prefs';

/** 从 ctx 上摸出口：ctx.get 是 cordis 的 reflect.get，服务没注册就返回 undefined。 */
function probePrefsService(ctx) {
  if (!ctx) return undefined;
  let raw;
  try {
    raw = ctx.get?.(PREFS_SERVICE);
  } catch {
    raw = undefined;
  }
  if (raw === undefined || raw === null) {
    // 宿主包了别的代理时再退一步：直接读属性
    try {
      raw = ctx[PREFS_SERVICE];
    } catch {
      raw = undefined;
    }
  }
  return raw && typeof raw.payload === 'function' ? raw : undefined;
}

/** 回退路径：直接读 qqbot 的偏好文件。待 qqbot/prefs 全覆盖后删除。 */
function fallbackReadPrefs(prefsPath) {
  try {
    return JSON.parse(fs.readFileSync(prefsPath, 'utf8'));
  } catch {
    return {};
  }
}

/**
 * 取一份偏好快照：优先 service，缺失或抛错就回退读文件。
 * service 缺失只 warning 一次，别每 tick 刷日志。
 */
function makePrefsReader(ctx, prefsPath, logger) {
  let warned = false;
  return function readPrefs() {
    const service = probePrefsService(ctx);
    if (service) {
      try {
        const payload = service.payload();
        if (payload && typeof payload === 'object') return payload;
      } catch (error) {
        if (!warned) {
          warned = true;
          logger.warn?.(`dsh-timer: qqbot/prefs.payload() 读失败，回退读文件：${String(error?.message ?? error)}`);
        }
      }
    } else if (!warned) {
      warned = true;
      logger.warn?.(`dsh-timer: 没有 qqbot/prefs 服务，回退直接读 ${prefsPath}`);
    }
    return fallbackReadPrefs(prefsPath);
  };
}

export function apply(ctx, config) {
  const cfg = { ...DEFAULTS, ...(config ?? {}) };
  const logger = ctx.logger ?? console;
  if (instance) {
    logger.error?.(DUPLICATE_MSG);
    throw new Error(DUPLICATE_MSG);
  }
  instance = ctx;
  // 卸载/热重载时把位置让出来，否则下一次 apply 会被自己挡住
  ctx.effect(() => () => {
    if (instance === ctx) instance = null;
  }, 'dsh-timer.singleton');
  const readPrefs = makePrefsReader(ctx, cfg.qqPrefsPath, logger);
  if (cfg.enabled === false) return;

  /* ── 新调度面：register / periodKey / publish tick ──────────────────
   * 与旧 tasks 路径并存：旧路径一行没动，这里只是多挂一个服务和一个循环。
   * 硬红线：events 不进 `export const inject`——硬 inject 缺服务会让 timer
   * 整个不 apply，旧 tasks 也叫不醒。这里惰性探测，没有就降级。
   */
  if (cfg.scheduleEnabled !== false) {
    if (ctx.get?.('schedule') !== undefined) {
      const busy = 'dsh-timer: schedule 服务已被注册过，拒绝重复挂载';
      logger.error?.(busy);
      throw new Error(busy);
    }
    const scheduleHandle = createSchedule({
      ctx,
      logger,
      dbPath: cfg.stateDbPath,
      tickSeconds: Math.max(1, Number(cfg.tickSeconds) || 2),
    });
    if (typeof ctx.provide === 'function') {
      ctx.provide('schedule', scheduleHandle.service);
    } else {
      logger.warn?.('dsh-timer: ctx.provide 不可用，schedule 服务只在本插件内可见');
    }
    ctx.effect(() => {
      const timer = setInterval(() => {
        void scheduleHandle.scan();
      }, Math.max(1, Number(cfg.tickSeconds) || 2) * 1000);
      // 扫描拍子不保活宿主：宿主自己还挂着 QQ 连接和 agent 会话，
      // 进程该退的时候别让这个 interval 拦着（否则热重载/停机要等它）。
      timer.unref?.();
      void scheduleHandle.scan();
      return () => {
        clearInterval(timer);
        scheduleHandle.dispose();
      };
    }, 'dsh-timer.schedule');
  }

  /* ── 一次性提醒（timer_remind）：到点直接发 QQ，不经会话 ──────────────
   * 和上面 tasks 路径的区别：这里不碰 agent、不开轮次，到点只做出站。
   * 状态落在 cfg.stateDbPath 同一个库的新表 dsh_timer_reminder，规则表语义不变。
   * 启动先扫一遍：停机/重启期间错过的条目就是在这里补发（或按配置丢弃并 warn）。
   */
  function resolveOwnerOpenId() {
    if (cfg.ownerOpenId) return String(cfg.ownerOpenId);
    try {
      const data = readPrefs();
      const keys = Object.keys(data.sessionIds ?? {}).filter(
        (k) => String(k).split(':')[2] === 'c2c',
      );
      const pick = keys[keys.length - 1];
      // sessionKey 形如 qqbot:<appId>:<c2c|group>:<peerOpenid>
      return pick ? String(pick).split(':').slice(3).join(':') : '';
    } catch {
      return '';
    }
  }

  if (cfg.remindEnabled !== false) {
    const sender = createQqTextSender({
      appId: cfg.appId,
      appSecret: cfg.appSecret,
      credentialPath: cfg.credentialPath,
      logger,
    });
    const ownerOpenId = resolveOwnerOpenId();
    const reminder = createReminderService({
      dbPath: cfg.stateDbPath,
      logger,
      sender,
      catchUp: cfg.remindCatchUp !== false,
      maxAttempts: cfg.remindMaxAttempts,
      defaultTarget: ownerOpenId ? `c2c:${ownerOpenId}` : '',
    });
    const tools = ctx.get?.('tools');
    const registered = registerRemindTools(tools, reminder, logger);
    ctx.effect(() => {
      const timer = setInterval(() => {
        void reminder.scan();
      }, Math.max(1, Number(cfg.tickSeconds) || 2) * 1000);
      // 同上：提醒的拍子不保活宿主
      timer.unref?.();
      void reminder.scan();
      return () => {
        clearInterval(timer);
        reminder.dispose();
      };
    }, 'dsh-timer.remind');
    logger.info?.(
      `dsh-timer: 提醒待命，工具 ${registered} 个，默认发往 ${ownerOpenId ? `c2c:…${ownerOpenId.slice(-6)}` : '(没有 ownerOpenId)'}`,
    );
  }

  const tasks = Array.isArray(cfg.tasks) ? cfg.tasks : [];
  if (!tasks.length) {
    logger.info?.('dsh-timer: 没有任务，待着');
    return;
  }

  let state = { fired: {}, done: {} };
  try {
    state = { fired: {}, done: {}, ...JSON.parse(fs.readFileSync(cfg.statePath, 'utf8')) };
  } catch {
    /* 第一次跑，没有 state 很正常 */
  }
  const saveState = () => {
    try {
      fs.mkdirSync(path.dirname(cfg.statePath), { recursive: true });
      fs.writeFileSync(cfg.statePath, JSON.stringify(state, null, 1));
    } catch (error) {
      logger.warn?.(`dsh-timer: 写 state 失败 ${String(error?.message ?? error)}`);
    }
  };

  function resolveC2cSession() {
    try {
      const data = readPrefs();
      const keys = Object.keys(data.sessionIds ?? {}).filter(
        (k) => String(k).split(':')[2] === 'c2c',
      );
      const own = keys.filter((k) => cfg.ownerOpenId && String(k).endsWith(`:${cfg.ownerOpenId}`));
      const pick = own[0] ?? (keys.length === 1 ? keys[0] : keys[keys.length - 1]);
      return pick ? String(data.sessionIds[pick]) : '';
    } catch {
      return '';
    }
  }

  function findAgent(id) {
    if (!id) return undefined;
    const candidates = [id, id.startsWith('session-') ? id.slice(8) : `session-${id}`];
    for (const one of candidates) {
      try {
        const agent = ctx.agents.get(one);
        if (agent !== undefined) return agent;
      } catch {
        /* 查不动就当没有 */
      }
    }
    return undefined;
  }

  const doneKey = (task) => createHash('sha1').update(`${task.at}|${task.prompt}`).digest('hex').slice(0, 12);
  // fired 的键带上 doneKey：同一个 at 有两条任务时各占一个键，不会互相顶掉
  const firedKey = (day, task) => `${day}|${task.at}|${doneKey(task)}`;

  async function tick() {
    if (ticking) {
      const held = Date.now() - tickStartedAt;
      if (held <= LOCK_TIMEOUT_MS) {
        tickSkipped += 1; // 上一轮还没跑完（多半卡在 followup），这一 tick 让路
        return;
      }
      // 卡太久了：强制释放。旧那轮可能还在跑，下一轮扫描可能把同一次 followup 再发一遍——
      // 这个代价比永久停摆小，取舍写在 README。
      logger.warn?.(
        `dsh-timer: 上一轮 tick 持锁 ${held}ms，超过 ${LOCK_TIMEOUT_MS}ms 上限，强制释放（期间让路 ${tickSkipped} 次）`,
      );
      lockToken += 1; // 作废旧那轮的 finally，别让它把新锁清掉
      ticking = false;
      tickSkipped = 0;
    }
    const myToken = ++lockToken;
    ticking = true;
    tickStartedAt = Date.now();
    tickSkipped = 0;
    try {
      const now = new Date();
      const stamp = hhmm(now);
      const day = ymd(now);
      const weekday = now.getDay() === 0 ? 7 : now.getDay(); // 1=周一 … 7=周日

      for (const task of tasks) {
        if (String(task.at) !== stamp) continue;
        if (Array.isArray(task.days) && task.days.length && !task.days.includes(weekday)) continue;
        const key = firedKey(day, task);
        if (task.once && state.done?.[doneKey(task)]) continue;
        if (state.fired?.[key] === doneKey(task)) continue;

        const id = String(cfg.sessionId || resolveC2cSession() || '').trim();
        const agent = findAgent(id);
        if (!agent) {
          logger.warn?.(`dsh-timer: ${stamp} 到点了，但没找到会话 ${String(id).slice(-8)}`);
          continue;
        }
        const busy = new Set(['running', 'streaming', 'thinking', 'tool', 'tool-call', 'cancelling']);
        if (agent.status !== undefined && busy.has(String(agent.status))) continue; // 忙，下一 tick 再试

        try {
          await agent.followup({
            id: randomUUID(),
            role: 'user',
            content: [{ type: 'text', text: String(task.prompt) }],
            source: { kind: 'dsh-timer' },
          });
          // 合并写入：同一天的记录一条条攒，谁也不顶掉谁；顺手裁掉非当天的，免得越滚越大
          const todayPrefix = `${day}|`;
          state.fired = Object.fromEntries(
            Object.entries({ ...(state.fired ?? {}), [key]: doneKey(task) }).filter(([k]) =>
              k.startsWith(todayPrefix),
            ),
          );
          if (task.once) state.done = { ...(state.done ?? {}), [doneKey(task)]: day };
          saveState();
          logger.info?.(`dsh-timer: ${stamp} 已叫醒鱼鱼`);
        } catch (error) {
          logger.warn?.(`dsh-timer: ${stamp} 唤醒失败 ${String(error?.message ?? error)}`);
        }
      }
    } finally {
      if (lockToken === myToken) ticking = false;
    }
  }

  ctx.effect(() => {
    const timer = setInterval(() => {
      void tick();
    }, Math.max(1, Number(cfg.tickSeconds) || 2) * 1000);
    // 同上：到点叫醒的拍子不该单独把宿主钉住，活跃句柄由宿主的连接兜着。
    timer.unref?.();
    void tick();
    return () => clearInterval(timer);
  }, 'dsh-timer.tick');

  logger.info?.(`dsh-timer: 待命 ${tasks.map((t) => t.at).join(' / ')}`);
}
