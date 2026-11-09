/**
 * dsh-events 的服务探测口。
 *
 * dsh-timer 不许把 events 写进 `export const inject`：硬 inject 缺服务会让整个插件
 * 不 apply，旧 tasks 也叫不醒。所以这里每次现查 ctx，拿到就把「查注册表」和
 * 「publish」两个能力摊成两个函数；拿不到就返回 undefined，由调度侧降级。
 *
 * events 的服务名在文档里没写死，按候选顺序探。服务形状也认几种常见写法，
 * 认不出注册表查询接口时 hasEvent 为 undefined，调度侧只告警、不瞎猜。
 */

export const EVENTS_SERVICE_CANDIDATES = ['events', 'dsh-events', 'dshEvents'];

/** 从 ctx 上摸一个服务：优先 ctx.get（服务没注册就 undefined），再退属性访问。 */
function getService(ctx, name) {
  if (!ctx) return undefined;
  let raw;
  try {
    raw = ctx.get?.(name);
  } catch {
    raw = undefined;
  }
  if (raw === undefined || raw === null) {
    try {
      raw = ctx[name];
    } catch {
      raw = undefined;
    }
  }
  return raw ?? undefined;
}

function describeService(svc) {
  if (!svc || (typeof svc !== 'object' && typeof svc !== 'function')) return undefined;

  let hasEvent;
  if (typeof svc.has === 'function') hasEvent = (n) => svc.has(n);
  else if (typeof svc.registry?.has === 'function') hasEvent = (n) => svc.registry.has(n);
  else if (typeof svc.registry?.get === 'function') hasEvent = (n) => svc.registry.get(n) !== undefined;
  else if (typeof svc.definitions?.has === 'function') hasEvent = (n) => svc.definitions.has(n);
  else if (typeof svc.types?.has === 'function') hasEvent = (n) => svc.types.has(n);
  else if (typeof svc.get === 'function') hasEvent = (n) => svc.get(n) !== undefined;

  const publish =
    typeof svc.publish === 'function' ? (input) => svc.publish(input) : undefined;

  if (!hasEvent && !publish) return undefined;
  return { hasEvent, publish };
}

/**
 * 探测 events 服务。返回 `{ name, hasEvent?, publish? }` 或 undefined。
 * 结果不要缓存：events 可能晚于 timer 装载，也可能中途卸载，每拍现查最省事。
 */
export function probeEvents(ctx) {
  for (const name of EVENTS_SERVICE_CANDIDATES) {
    const svc = getService(ctx, name);
    if (svc === undefined) continue;
    const port = describeService(svc);
    if (port) return { name, ...port };
  }
  return undefined;
}

/** EV-006：定时规则引用了未注册的 topic。装载期错误，别拖到第一次触发。 */
export function ev006(topic, id) {
  const error = new Error(`EV-006 定时规则引用了未注册的 topic：${topic}（规则 ${id}）`);
  error.code = 'EV-006';
  return error;
}
