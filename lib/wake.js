/**
 * 到点叫醒用户自己：往主会话的 agent 里塞一条 user 消息，等它开一轮。
 *
 * 和 timer_remind 的 owner 模式（到点直接发 QQ、不进会话）是两条路：
 * 这条路要的就是「进会话、开一轮、让用户自己动手」，所以走 agent.followup。
 *
 * 主会话只认 qqbot 偏好里成对出现的那条：sessionKey 形如
 * `qqbot:<appId>:<c2c|group>:<peerOpenid>`，取 `:c2c:` 的那条对应的 sessionId。
 * 一条都没有、或 c2c 多于一条（不知道该叫醒谁）一律抛错，不瞎猜——
 * 猜错的代价是把消息塞进别人的会话里。
 */
import { randomUUID } from 'node:crypto';

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * 从偏好快照里挑主会话 sessionId。
 *
 * @param {Record<string, string>} payload qqbot prefs 的 payload()（含 sessionIds）
 * @param {{ error?: Function }} log
 * @returns {string}
 */
export function pickMainSession(payload, log = console) {
  const ids = payload?.sessionIds;
  if (!ids || typeof ids !== 'object') {
    throw codedError('NO_MAIN_SESSION', 'qqbot 偏好里没有 sessionIds，找不到主会话');
  }
  const candidates = Object.keys(ids).filter((key) => key.includes(':c2c:'));
  if (candidates.length === 0) {
    throw codedError('NO_MAIN_SESSION', 'qqbot 偏好里没有 c2c 会话，找不到主会话');
  }
  if (candidates.length > 1) {
    log.error?.(`dsh-timer: c2c 会话不止一条，不知道该叫醒哪个，拒绝瞎猜：${candidates.join(' | ')}`);
    throw codedError(
      'AMBIGUOUS_MAIN_SESSION',
      `qqbot 偏好里有 ${candidates.length} 条 c2c 会话，选不出主会话：${candidates.join(' | ')}`,
    );
  }
  const sessionId = ids[candidates[0]];
  if (!sessionId) {
    throw codedError('NO_MAIN_SESSION', `c2c 会话 ${candidates[0]} 没有对应的 sessionId`);
  }
  return String(sessionId);
}

/**
 * 造一个唤醒器。
 *
 * @param {object} options
 * @param {{ get?: (id: string) => any }} options.agents 宿主的 agent 注册表
 * @param {() => Record<string, any>} options.prefs 偏好快照读取函数（返回 payload）
 * @param {{ error?: Function, warn?: Function, info?: Function }} [options.log]
 */
export function createWaker({ agents, prefs, log = console } = {}) {
  /**
   * 叫醒主会话干一轮活。失败一律抛错，交给调用方退避重试/降级。
   * @param {string} text 到点要用户干什么
   */
  async function wake(text) {
    const body = String(text ?? '').trim();
    if (!body) throw codedError('BAD_TEXT', '唤醒正文是空的，没东西可叫醒');
    const payload = typeof prefs === 'function' ? prefs() : prefs;
    const sessionId = pickMainSession(payload, log);
    let agent;
    try {
      agent = agents?.get?.(sessionId);
    } catch (error) {
      throw codedError('AGENT_LOOKUP', `取主会话 agent 出错：${String(error?.message ?? error)}`);
    }
    if (!agent || typeof agent.followup !== 'function') {
      // 宿主刚重启、会话还没 resume 时会走到这里：不是致命错，重试和降级由上层管
      throw codedError('AGENT_NOT_LIVE', 'main session agent not live');
    }
    await agent.followup({
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: body }],
      source: { kind: 'dsh-timer' },
    });
    log.info?.(`dsh-timer: 已叫醒主会话 ${sessionId}：${body.slice(0, 40)}`);
  }

  return { wake };
}
