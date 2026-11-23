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
 *
 * 凭据形态与 dsh-qqbot 的 resolveEnv（lib/shared/utils.js:162-167）同一口径：
 * 明文才直接用；空 / '__FROM_ENV__' / 'process.env.*' 模板一律回退 process.env。
 * 为什么不能只靠正则抠字面量：profile 里写的是 `appSecret: '__FROM_ENV__' # 注释`，
 * 值本身是占位符，真值在 ~/.dsh/.env.secrets，由宿主注入进程环境变量。
 */
import fs from 'node:fs';

export const TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken';
export const API_BASE = 'https://api.sgroup.qq.com';
export const DEFAULT_CREDENTIAL_PATH = '~/.dsh/profiles/qqbot/cordis.patch.yml';
/** 配置里的占位符：真值在宿主进程环境变量里（与 dsh-qqbot 同一个字面量）。 */
export const ENV_PLACEHOLDER = '__FROM_ENV__';
/** 与 dsh-qqbot 同一套环境变量名（lib/index.js 调 resolveEnv 用的就是这两个）。 */
export const APPID_ENV = 'QQBOT_APPID';
export const SECRET_ENV = 'QQBOT_SECRET';
const TOKEN_REFRESH_AHEAD_MS = 60_000;

/**
 * 剥掉 YAML 行尾注释。
 *
 * `#` 只有在引号外、且前面是空白（或行首）时才是注释起点；`a#b`、`'a # b'`
 * 里的 `#` 都是值的一部分，原样保留。双引号内的反斜杠转义跟着跳过。
 *
 * 引号只在标量开头才生效：前面的非空白字符是行首 / `:` / `,` / `[` / `{` 才算开引号，
 * 否则 `it's # 注释` 这种不带引号的值会因为撇号被误认成未闭合的引号、注释剥不掉。
 */
export function stripYamlComment(line) {
  const text = String(line ?? '');
  let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (quote === '"' && ch === '\\') {
        i += 1; // 跳过被转义的字符（只看结构，不解释转义序列）
      } else if (ch === quote) {
        quote = '';
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      const prev = text.slice(0, i).trimEnd().slice(-1);
      if (prev === '' || ':, [{'.includes(prev)) quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || text[i - 1] === ' ' || text[i - 1] === '\t')) {
      return text.slice(0, i);
    }
  }
  return text;
}

/** 去掉首尾空白并剥掉成对的单/双引号（YAML 原文里的 'value'）。 */
function unquote(raw) {
  const text = String(raw ?? '').trim();
  const quoted = /^(['"])([\s\S]*)\1$/.exec(text);
  return quoted ? quoted[2].trim() : text;
}

/** 把一行 `key: value` 的 value 部分变成干净的标量：剥注释 → trim → 剥引号。 */
export function parseYamlScalar(raw) {
  return unquote(stripYamlComment(raw));
}

/** 从 YAML 原文里取某个顶层键的标量值；取不到就空串。 */
function readYamlValue(text, key) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`^[ \\t]*${escaped}[ \\t]*:[ \\t]*(.*)$`, 'm').exec(text);
  return match ? parseYamlScalar(match[1]) : '';
}

/**
 * 解析一个配置值：明文原样返回，空 / 占位符 / process.env 模板取环境变量。
 * 语义与 dsh-qqbot 的 resolveEnv 一致，env 可注入只为测试不污染进程环境。
 */
export function resolveEnv(configValue, envKey, env = process.env) {
  const value = unquote(configValue);
  if (value && value !== ENV_PLACEHOLDER && !value.startsWith('process.env')) return value;
  return env?.[envKey] ?? '';
}

/**
 * 从 qqbot 的 profile 补丁里读 appId / appSecret。
 *
 * 先剥行尾注释再取值，所以 `appSecret: 'xxx' # 说明` 和 `appSecret: 'xxx'` 等价；
 * 读到的是空 / 占位符时回退环境变量（文件读不到也照样回退，env 就是兜底）。
 */
export function readCredentialsFromProfile(filePath = DEFAULT_CREDENTIAL_PATH, env = process.env) {
  let text = '';
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch {
    text = '';
  }
  return {
    appId: resolveEnv(readYamlValue(text, 'appId'), APPID_ENV, env),
    appSecret: resolveEnv(readYamlValue(text, 'appSecret'), SECRET_ENV, env),
  };
}

/**
 * 造一个文本发送器。
 *
 * @param {object} options
 * @param {string} [options.appId]
 * @param {string} [options.appSecret]
 * @param {string} [options.credentialPath] appId/secret 没配时去哪读
 * @param {Record<string, string|undefined>} [options.env] 环境变量来源，默认 process.env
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
  env = process.env,
  fetchImpl = globalThis.fetch,
  apiBase = API_BASE,
  tokenUrl = TOKEN_URL,
  now = () => Date.now(),
  logger = console,
  timeoutMs = 15_000,
} = {}) {
  // 显式配置也走 resolveEnv：配成 '__FROM_ENV__' 时要取环境变量，不能把占位符发出去
  let credentials = {
    appId: resolveEnv(appId, APPID_ENV, env),
    appSecret: resolveEnv(appSecret, SECRET_ENV, env),
  };
  let warnedFallback = false;
  let cache = null; // { token, expiresAt }

  function creds() {
    if (credentials.appId && credentials.appSecret) return credentials;
    if (!warnedFallback) {
      warnedFallback = true;
      const fromProfile = readCredentialsFromProfile(credentialPath, env);
      if (fromProfile.appId && fromProfile.appSecret) {
        credentials = fromProfile;
        logger.warn?.(
          `dsh-timer: 配置里没有 appId/appSecret，用的是 ${credentialPath} 里的（或其指向的环境变量）；建议写进 dsh-timer 配置`,
        );
      } else {
        logger.error?.(
          `dsh-timer: 没有可用的 QQ 凭据（配置、${credentialPath} 和 ${APPID_ENV}/${SECRET_ENV} 都没读到），提醒发不出去`,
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
