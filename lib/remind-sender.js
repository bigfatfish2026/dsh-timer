/**
 * 提醒的出站发送器：直接调 QQ 开放平台 API 发一条文本消息。
 *
 * 为什么不用会话：任务要的是「到点直接发一条 QQ 消息」，走 agent.followup 会塞一条
 * user 消息、让鱼鱼开一轮，完全不是一回事。qqbot 插件也没有对外暴露发送服务
 * （它只 provide `qqbot/prefs` 只读口，bot 实例留在插件内部），所以这里自己发 HTTP，
 * 和 ~/fatfish/notify.sh 用的是同一套接口：
 *   取 token: POST https://bots.qq.com/app/getAppAccessToken
 *   发消息:   POST https://api.sgroup.qq.com/v2/users/{openid}/messages       （c2c）
 *            POST https://api.sgroup.qq.com/v2/groups/{openid}/messages      （group）
 *
 * 凭据优先用插件配置 appId / appSecret；没配时回退从 qqbot 的 cordis.patch.yml 里读，
 * 和 notify.sh 同源，只为免掉「再改一处配置」的过渡，日志会 warn 一次提醒写进配置。
 * token 缓存在内存里，过期前 60 秒刷新；进程重启重新拿，不落盘。
 */
import fs from 'node:fs';

export const TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken';
export const API_BASE = 'https://api.sgroup.qq.com';
export const DEFAULT_CREDENTIAL_PATH = '~/.dsh/profiles/qqbot/cordis.patch.yml';
const TOKEN_REFRESH_AHEAD_MS = 60_000;

/** 从 qqbot 的 profile 补丁里扒 appId / appSecret（notify.sh 的老路子，读不到就空串）。 */
export function readCredentialsFromProfile(filePath = DEFAULT_CREDENTIAL_PATH) {
  try {
    const text = fs.readFileSync(filePath, 'utf8');
    const appId = /^\s*appId:\s*'?([0-9]+)'?\s*$/m.exec(text)?.[1] ?? '';
    const appSecret = /^\s*appSecret:\s*'?([^\s'"]+)'?\s*$/m.exec(text)?.[1] ?? '';
    return { appId, appSecret };
  } catch {
    return { appId: '', appSecret: '' };
  }
}

/**
 * 造一个文本发送器。
 *
 * @param {object} options
 * @param {string} [options.appId]
 * @param {string} [options.appSecret]
 * @param {string} [options.credentialPath] appId/secret 没配时去哪读
 * @param {typeof fetch} [options.fetchImpl] 测试注入用
 * @param {string} [options.apiBase]
 * @param {string} [options.tokenUrl]
 * @param {() => number} [options.now]
 * @param {{ warn?: Function, info?: Function, error?: Function }} [options.logger]
 */
export function createQqTextSender({
  appId = '',
  appSecret = '',
  credentialPath = DEFAULT_CREDENTIAL_PATH,
  fetchImpl = globalThis.fetch,
  apiBase = API_BASE,
  tokenUrl = TOKEN_URL,
  now = () => Date.now(),
  logger = console,
  timeoutMs = 15_000,
} = {}) {
  let credentials = { appId: String(appId ?? '').trim(), appSecret: String(appSecret ?? '').trim() };
  let warnedFallback = false;
  let cache = null; // { token, expiresAt }

  function creds() {
    if (credentials.appId && credentials.appSecret) return credentials;
    if (!warnedFallback) {
      warnedFallback = true;
      const fromProfile = readCredentialsFromProfile(credentialPath);
      if (fromProfile.appId && fromProfile.appSecret) {
        credentials = fromProfile;
        logger.warn?.(
          `dsh-timer: 配置里没有 appId/appSecret，用的是 ${credentialPath} 里的；建议写进 dsh-timer 配置`,
        );
      } else {
        logger.error?.(
          `dsh-timer: 没有可用的 QQ 凭据（配置和 ${credentialPath} 都没读到），提醒发不出去`,
        );
      }
    }
    return credentials;
  }

  async function requestJson(url, init) {
    const response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout?.(timeoutMs) });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`QQ API ${response.status} ${response.statusText || ''} ${text.slice(0, 200)}`.trim());
    }
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch {
      return { raw: text };
    }
  }

  async function accessToken() {
    if (cache && cache.expiresAt - TOKEN_REFRESH_AHEAD_MS > now()) return cache.token;
    const { appId: id, appSecret: secret } = creds();
    if (!id || !secret) throw new Error('QQ 凭据缺失：appId / appSecret 都没拿到');
    const body = await requestJson(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appId: id, clientSecret: secret }),
    });
    const token = body?.access_token;
    if (!token) throw new Error(`取 token 失败：${JSON.stringify(body).slice(0, 200)}`);
    const ttlMs = Math.max(60, Number(body.expires_in) || 7200) * 1000;
    cache = { token, expiresAt: now() + ttlMs };
    return token;
  }

  /**
   * 发一条纯文本。
   * @param {string} target `c2c:openid` 或 `group:openid`
   * @param {string} text
   */
  async function send(target, text) {
    const match = /^(c2c|group):(.+)$/.exec(String(target ?? '').trim());
    if (!match) throw new Error(`target 格式不对：${String(target)}（要 c2c:openid 或 group:openid）`);
    const [, scope, openid] = match;
    const { appId: id } = creds();
    const token = await accessToken();
    const url = `${apiBase}/v2/${scope === 'c2c' ? 'users' : 'groups'}/${encodeURIComponent(openid)}/messages`;
    return requestJson(url, {
      method: 'POST',
      headers: {
        Authorization: `QQBot ${token}`,
        'Content-Type': 'application/json',
        'X-Union-Appid': id,
      },
      body: JSON.stringify({ content: String(text), msg_type: 0 }),
    });
  }

  return { send };
}
