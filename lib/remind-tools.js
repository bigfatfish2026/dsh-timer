/**
 * 一次性提醒的三个模型工具：排一条、看列表、取消。
 *
 * 和周期规则的区别写在工具描述里：规则按周期投事件，timer_remind 是「直接发一条
 * QQ 消息」——到点出站，模型不参与，也不消耗对话。
 */
import { defineTool } from '@deepseek-ai/dsh-tools';

const WHEN_HELP =
  '什么时候提醒。认三种写法：'
  + '「2026-11-10 18:00」（也收 18:00:30、2026-11-10T18:00，按本机时区）、'
  + '带时区的 ISO8601（2026-11-10T10:00:00Z / 2026-11-10T18:00+08:00）、'
  + '「18:00」（今天这个钟点；已经过了就明天同一时刻）。绝对时刻落在过去会报错。';

const TARGET_HELP =
  '发给谁，写 c2c:<openid> 或 group:<openid>。不写就用默认的当前私聊（用户的 c2c）。';

const MODE_HELP =
  "owner = 到点直接推 QQ 给用户，不进会话（默认）；self = 到点唤醒用户自己干一轮活。"
  + 'self 的 text 要写清到时候干什么，别写「记得看看」。';

const MODE_LABEL = {
  owner: '发给用户',
  self: '叫醒用户',
};

const STATE_LABEL = {
  pending: '待发',
  sending: '发送中',
  failed: '失败',
};

function clock(isoText) {
  const d = new Date(isoText);
  if (!Number.isFinite(d.getTime())) return String(isoText);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 注册 timer_remind。 */
export function applyRemindTool(service) {
  return defineTool({
    name: 'timer_remind',
    description:
      'Set a one-shot reminder. mode="owner" (default) sends one QQ message directly to the owner '
      + 'at the due time — it does NOT wake an agent session and does NOT start a turn. '
      + 'mode="self" wakes the user\'s own main session at the due time (agent followup) so the user can do the work; '
      + 'if waking fails after retries it falls back to a QQ message to the owner, prefixed with 「叫醒失败」. '
      + 'The entry deletes itself once delivered; failures stay visible in timer_remind_list.',
    parameters: {
      when: { type: 'string', required: true, description: WHEN_HELP },
      text: {
        type: 'string',
        required: true,
        description: '正文。owner 原样发到 QQ；self 是到点要用户干什么，写清楚。',
      },
      mode: { type: 'string', enum: ['owner', 'self'], description: MODE_HELP },
      target: { type: 'string', description: TARGET_HELP },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          dueAt: { type: 'string', required: true },
          target: { type: 'string', required: true },
          text: { type: 'string', required: true },
          mode: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [
        {
          type: 'text',
          text: value.mode === 'self'
            ? `提醒排好了：${value.id}，${clock(value.dueAt)} 叫醒用户：${value.text}`
            : `提醒排好了：${value.id}，${clock(value.dueAt)} 发往 ${value.target}`,
        },
      ],
    },
    isConcurrencySafe: () => false,
    execute(args) {
      const row = service.create({
        when: args.when,
        text: args.text,
        target: args.target,
        mode: args.mode,
      });
      return { id: row.id, dueAt: row.dueAt, target: row.target, text: row.text, mode: row.kind };
    },
  });
}

/** 注册 timer_remind_list。 */
export function applyRemindListTool(service) {
  return defineTool({
    name: 'timer_remind_list',
    description:
      'List pending (and failed) one-shot reminders stored in the dsh-timer sqlite. '
      + 'Failed rows stay here after retries are exhausted; cancel them with timer_remind_cancel.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          items: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                dueAt: { type: 'string', required: true },
                text: { type: 'string', required: true },
                target: { type: 'string', required: true },
                mode: { type: 'string', required: true },
                state: { type: 'string', required: true },
                attempts: { type: 'number', required: true },
                lastError: { type: 'string' },
              },
            },
          },
        },
      },
      render: (_args, value) => {
        if (!value.items.length) return [{ type: 'text', text: '没有待发的提醒。' }];
        const lines = value.items.map((item) => {
          const where = item.mode === 'self' ? MODE_LABEL.self : `${MODE_LABEL.owner} → ${item.target}`;
          return `- ${item.id} · ${clock(item.dueAt)} · ${item.state === 'failed' ? '失败' : STATE_LABEL[item.state] ?? item.state}`
            + ` · ${where}\n  ${item.text}${item.lastError ? `\n  最后错误：${item.lastError}` : ''}`;
        });
        return [{ type: 'text', text: [`提醒 ${value.items.length} 条：`, ...lines].join('\n') }];
      },
    },
    isConcurrencySafe: () => true,
    execute() {
      const items = service.list().map((row) => ({
        id: row.id,
        dueAt: row.dueAt,
        text: row.text,
        target: row.target,
        mode: row.kind,
        state: row.state,
        attempts: row.attempts,
        ...(row.lastError ? { lastError: row.lastError } : {}),
      }));
      return { items };
    },
  });
}

/** 注册 timer_remind_cancel。 */
export function applyRemindCancelTool(service) {
  return defineTool({
    name: 'timer_remind_cancel',
    description: 'Cancel one one-shot reminder by id (removes the row). Returns cancelled=false when the id is unknown or already delivered.',
    parameters: {
      id: { type: 'string', required: true, description: 'timer_remind / timer_remind_list 给的 id。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          cancelled: { type: 'boolean', required: true },
        },
      },
      render: (_args, value) => [
        {
          type: 'text',
          text: value.cancelled ? `已取消 ${value.id}` : `没这条提醒：${value.id}`,
        },
      ],
    },
    isConcurrencySafe: () => false,
    execute(args) {
      return { id: args.id, cancelled: service.cancel(args.id) };
    },
  });
}

/**
 * 三个一起挂。tools 服务缺失时返回 0（不抛，别把插件启动搞挂）。
 * @returns {number} 实际注册条数
 */
export function registerRemindTools(tools, service, logger) {
  if (!tools || typeof tools.register !== 'function') {
    logger.warn?.('dsh-timer: 没有 tools 服务，timer_remind 系列没注册');
    return 0;
  }
  const definitions = [applyRemindTool(service), applyRemindListTool(service), applyRemindCancelTool(service)];
  for (const definition of definitions) tools.register(definition);
  return definitions.length;
}
