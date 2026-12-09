/**
 * dsh-timer — 到点自己动手
 *
 * 两条路，互不引用，状态都落在 timer 自己的 sqlite（stateDbPath），和 tickets.db 无关：
 *
 * 1) 周期规则（schedule 服务 → dsh_timer_rule / dsh_timer_state）
 *    cron / every 规则由代码注册，到点往 events 投一个 topic，不碰 agent、不开轮次。
 * 2) 一次性提醒（timer_remind 一族 → dsh_timer_reminder）
 *    到点直接发一条 QQ 消息，发完即删；停机错过的启动后补发一次。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import z from '@deepseek-ai/schemastery';
import { createSchedule } from './schedule.js';
import { createReminderService } from './remind.js';
import { createQqTextSender, DEFAULT_CREDENTIAL_PATH } from './remind-sender.js';
import { createWaker } from './wake.js';
import { registerRemindTools } from './remind-tools.js';

export const name = 'dsh-timer';
export const inject = ['agents', 'timer'];

export const Config = z.object({
  enabled: z.boolean().default(true),
  // 不填就从 qqbot 的偏好文件里认用户的私聊会话
  sessionId: z.string().default(''),
  qqPrefsPath: z.string().default(path.join(os.homedir(), '.dsh-qqbot', 'model-prefs.json')),
  ownerOpenId: z.string().default(''),
  // 调度面的状态库：timer 自己的 sqlite，和 tickets.db 无关
  stateDbPath: z.string().default(path.join(os.homedir(), 'fatfish', 'timer', 'timer.db')),
  // 周期规则总开关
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
});

const DEFAULTS = {
  enabled: true,
  sessionId: '',
  qqPrefsPath: path.join(os.homedir(), '.dsh-qqbot', 'model-prefs.json'),
  ownerOpenId: '',
  stateDbPath: path.join(os.homedir(), 'fatfish', 'timer', 'timer.db'),
  scheduleEnabled: true,
  remindEnabled: true,
  appId: '',
  appSecret: '',
  credentialPath: DEFAULT_CREDENTIAL_PATH,
  remindCatchUp: true,
  remindMaxAttempts: 4,
  tickSeconds: 2,
};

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

  /* ── 周期规则：register / periodKey / publish tick ──────────────────
   * 硬红线：events 不进 `export const inject`——硬 inject 缺服务会让 timer
   * 整个不 apply。这里惰性探测，没有就降级（规则还在，只是不投事件）。
   */
  let scheduleHandle;
  if (cfg.scheduleEnabled !== false) {
    if (ctx.get?.('schedule') !== undefined) {
      const busy = 'dsh-timer: schedule 服务已被注册过，拒绝重复挂载';
      logger.error?.(busy);
      throw new Error(busy);
    }
    scheduleHandle = createSchedule({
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
   * 这里不碰 agent、不开轮次，到点只做出站。
   * 状态落在 cfg.stateDbPath 的 dsh_timer_reminder 表。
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

  let remindSummary = '提醒未启用';
  if (cfg.remindEnabled !== false) {
    const sender = createQqTextSender({
      appId: cfg.appId,
      appSecret: cfg.appSecret,
      credentialPath: cfg.credentialPath,
      logger,
    });
    const ownerOpenId = resolveOwnerOpenId();
    // kind='self' 的提醒到点叫醒用户自己的主会话；主会话从 qqbot 偏好的 c2c 条目认
    const waker = createWaker({ agents: ctx.agents, prefs: readPrefs, log: logger });
    const reminder = createReminderService({
      dbPath: cfg.stateDbPath,
      logger,
      sender,
      catchUp: cfg.remindCatchUp !== false,
      maxAttempts: cfg.remindMaxAttempts,
      defaultTarget: ownerOpenId ? `c2c:${ownerOpenId}` : '',
      waker,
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
    let pending = 0;
    try {
      pending = reminder.list().length;
    } catch {
      pending = 0;
    }
    remindSummary = `待发提醒 ${pending} 条（工具 ${registered} 个，默认发往 ${
      ownerOpenId ? `c2c:…${ownerOpenId.slice(-6)}` : '(没有 ownerOpenId)'
    }）`;
  }

  /* ── 收尾：一条总账 ─────────────────────────────────────────────────
   * 只报条数，不列各条规则的时刻表——那张表随注册变，日志里读不出有用信息。
   */
  let ruleCount = 0;
  if (scheduleHandle) {
    try {
      ruleCount = scheduleHandle.service.list().length;
    } catch {
      ruleCount = 0;
    }
  }
  logger.info?.(`dsh-timer: 待命，周期规则 ${ruleCount} 条，${remindSummary}`);
}
