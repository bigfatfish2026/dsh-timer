/**
 * 提醒的出站发送器：直接调 QQ 开放平台 API 发一条文本消息。
 *
 * 为什么不用会话：任务要的是「到点直接发一条 QQ 消息」，走 agent.followup 会塞一条
 * user 消息、让用户开一轮，完全不是一回事。qqbot 插件也没有对外暴露发送服务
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
 * 凭据形态与 dsh-qqbot 的 resolveEnv（lib/shared/utils.js:162-166）同一口径：
 * 明文才直接用；空 / '__FROM_ENV__' / 'process.env.*' 模板一律回退 process.env。
 * 为什么不能只靠正则抠字面量：profile 里写的是 `appSecret: '__FROM_ENV__' # 注释`，
 * 值本身是占位符，真值在 ~/.dsh/.env.secrets，由宿主注入进程环境变量。
 *
 * 读 profile 不是「全文找 appId:」：先按缩进扫出映射结构，再在同一个映射里按同级缩进取
 * appId 与 appSecret，两项必须同源；只找到其中一个就整体当缺失、回退环境变量。
 * 这样别的插件段、说明字段的块正文里形似键的行都盖不过真键，也不会把 A 账号的 appId
 * 和 B 账号的 appSecret 拼成一对去鉴权。
 */
import fs from 'node:fs';
import os from 'node:os';

export const TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken';
export const API_BASE = 'https://api.sgroup.qq.com';
export const DEFAULT_CREDENTIAL_PATH = `${os.homedir()}/.dsh/profiles/qqbot/cordis.patch.yml`;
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

/* ── 按结构取值：只认同一个映射里的同级键 ─────────────────────────── */

/** 要一起取的键：必须同源，缺一个就当整组缺失。 */
const CREDENTIAL_KEYS = ['appId', 'appSecret'];

/** 行首只数空格；行首是制表符的行按非法缩进处理（YAML 不许用 tab 缩进），返回 -1。 */
function indentOf(line) {
  const spaces = /^[ ]*/.exec(line)[0].length;
  return spaces < line.length && line[spaces] === '\t' ? -1 : spaces;
}

/** 块标量头：|、>、|-、>-、|+、>+、|2、>2- 之类。 */
const BLOCK_INDICATOR = /^[|>][-+0-9]*$/;

/**
 * 把原文扫成「行节点」：缩进、键名、冒号后的原文、父节点下标、块体行。
 *
 * 只为取凭据服务，不是通用 YAML 解析器：锚点、标签、流式集合一律当普通标量。
 * 认键比正则松扫严两处：键名后必须紧跟 `:` 且冒号后是空白或行尾（`appId:word` 不算键），
 * 块标量（`|` / `>`）的正文整段跳过，不参与结构。
 */
function scanYamlNodes(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const nodes = [];
  const stack = [{ indent: -1, index: -1 }]; // 容器栈：栈顶是当前父节点
  let block = null; // 正在收集的块标量：{ indent, node }
  for (const raw of lines) {
    const indent = indentOf(raw);
    if (indent < 0) {
      block = null;
      continue;
    }
    const body = raw.slice(indent);
    if (block) {
      if (body === '') {
        block.node.body.push({ indent, text: '' });
        continue;
      }
      if (indent > block.indent) {
        block.node.body.push({ indent, text: body });
        continue;
      }
      block = null; // 缩进退回，块体结束
    }
    if (body === '' || body.startsWith('#')) continue;

    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) stack.pop();
    const parent = stack[stack.length - 1].index;
    const isItem = body === '-' || body.startsWith('- ');
    const content = body === '-' ? '' : isItem ? body.slice(2) : body;
    // 键名不含冒号；冒号后必须紧跟空白或行尾，行尾的 `appId:word` 不算键
    const keyMatch = /^([^#'"\s][^:]*?)[ ]*:(?:[ \t]+(.*))?$/.exec(content);
    if (!keyMatch && !isItem) continue; // 续行标量：不参与结构
    const node = {
      index: nodes.length,
      indent,
      isItem,
      key: keyMatch ? keyMatch[1].trim() : '',
      valueText: keyMatch ? (keyMatch[2] ?? '') : '',
      isBlock: false,
      body: [],
      parent,
    };
    nodes.push(node);
    let opensContainer = isItem;
    if (keyMatch) {
      const value = stripYamlComment(node.valueText).trim();
      if (value && BLOCK_INDICATOR.test(value)) {
        node.isBlock = true;
        block = { indent, node };
      } else if (!value) {
        opensContainer = true;
      }
    }
    if (opensContainer) stack.push({ indent, index: node.index });
  }
  return nodes;
}

/** 按父节点分组：同一个父节点下的键就是「同级键」。 */
function yamlMappings(nodes) {
  const groups = new Map();
  for (const node of nodes) {
    if (!node.key) continue;
    let group = groups.get(node.parent);
    if (!group) {
      group = { parent: node.parent, nodes: [] };
      groups.set(node.parent, group);
    }
    group.nodes.push(node);
  }
  return [...groups.values()];
}

/** 是不是插件配置映射：`config:` 底下的同级键（profile 里插件条目都这么写）。 */
function isPluginConfigMapping(mapping, nodes) {
  if (mapping.parent < 0) return false;
  return nodes[mapping.parent]?.key === 'config';
}

/** 块标量的值：按块体行的最小缩进剥掉公共前缀，`|` 按行拼、`>` 折成一行。 */
function blockScalarValue(node) {
  const nonBlank = node.body.filter((row) => row.text !== '');
  if (!nonBlank.length) return '';
  const base = Math.min(...nonBlank.map((row) => row.indent));
  const rows = node.body.map((row) =>
    row.text === '' ? '' : ' '.repeat(Math.max(0, row.indent - base)) + row.text,
  );
  const joined = node.valueText.trim().startsWith('>') ? rows.filter((row) => row !== '').join(' ') : rows.join('\n');
  return joined.replace(/[ \t]+$/gm, '').replace(/\n+$/, '');
}

/** 一个节点真正代表的值：普通标量剥注释去引号，块标量按块体算。 */
function nodeValue(node) {
  return node.isBlock ? blockScalarValue(node) : parseYamlScalar(node.valueText);
}

/**
 * 取一个键的值并按凭据要求过滤：普通标量剥注释去引号，块标量按块体算。
 * 多行块标量（值里带换行）当凭据不可用：密钥不可能跨行，宁可不发也不把符号/半截值发出去。
 */
function credentialValue(node, key, warnOnce) {
  const value = nodeValue(node);
  if (node.isBlock && value.includes('\n')) {
    warnOnce(`dsh-timer: profile 里 ${key} 是多行块标量，凭据不可用，回退环境变量`);
    return '';
  }
  return value;
}

/**
 * 在同一个映射里取 appId / appSecret。
 *
 * 规则：
 * - 两项优先从同一个映射的同级缩进上取（插件条目下的 config 映射最优先），
 *   绝不把 A 映射的 appId 和 B 映射的 appSecret 拼成一对。
 * - 只有一项存在、且全文只出现一次时按原文取：不涉及拼对，老行为保留。
 * - 两项出现在不同映射、或多处映射各自给出完整一对又判断不出目标时，判缺失（回退 env），不猜身份。
 * - 重复键取最后一次出现并 warn 一次；只有大小写不同的键名不采用（YAML 键名区分大小写），也 warn。
 * - 多行块标量一律判不可用，回退 env，绝不把 `|` 当值发出去。
 */
function readCredentialMapping(text, logger) {
  const warned = new Set();
  const warnOnce = (message) => {
    if (warned.has(message)) return;
    warned.add(message);
    logger?.warn?.(message);
  };
  const nodes = scanYamlNodes(text);
  for (const node of nodes) {
    if (!node.key) continue;
    const variant = CREDENTIAL_KEYS.find(
      (key) => node.key !== key && node.key.toLowerCase() === key.toLowerCase(),
    );
    if (variant) {
      warnOnce(`dsh-timer: profile 里的键名 ${node.key} 与 ${variant} 只有大小写不同，YAML 键名区分大小写，已忽略`);
    }
  }

  const candidates = [];
  for (const mapping of yamlMappings(nodes)) {
    let hits = {};
    for (const key of CREDENTIAL_KEYS) {
      const found = mapping.nodes.filter((node) => node.key === key);
      if (!found.length) {
        hits = null;
        break;
      }
      hits[key] = found;
    }
    if (hits) candidates.push({ mapping, hits });
  }

  if (!candidates.length) {
    const values = {};
    for (const key of CREDENTIAL_KEYS) {
      const found = nodes.filter((node) => node.key === key);
      if (!found.length) continue;
      if (found.length > 1) {
        warnOnce(`dsh-timer: profile 里 ${key} 出现 ${found.length} 次又不在同一个映射，无法判断哪个是目标的，回退环境变量`);
        continue;
      }
      const value = credentialValue(found[0], key, warnOnce);
      if (value) values[key] = value;
    }
    const other = CREDENTIAL_KEYS.filter((key) => nodes.some((node) => node.key === key));
    if (other.length === CREDENTIAL_KEYS.length) {
      warnOnce('dsh-timer: profile 里 appId 与 appSecret 不在同一个映射，不跨映射拼凭据，回退环境变量');
      return {};
    }
    return values;
  }

  const preferred = candidates.filter((item) => isPluginConfigMapping(item.mapping, nodes));
  if (preferred.length > 1) {
    warnOnce(`dsh-timer: profile 里有 ${preferred.length} 个插件条目都配了 appId/appSecret，取第一个`);
  }
  let chosen = preferred[0];
  if (!chosen) {
    if (candidates.length > 1) {
      warnOnce(`dsh-timer: profile 里有 ${candidates.length} 处映射同时给出 appId/appSecret，无法判断哪个是目标，回退环境变量`);
      return {};
    }
    chosen = candidates[0];
  }

  const values = {};
  for (const key of CREDENTIAL_KEYS) {
    const found = chosen.hits[key];
    if (found.length > 1) {
      warnOnce(`dsh-timer: profile 里 ${key} 出现 ${found.length} 次，取最后一次`);
    }
    const value = credentialValue(found[found.length - 1], key, warnOnce);
    if (value) values[key] = value;
  }
  return values;
}

/**
 * 解析一个配置值并记住来源：明文来自配置，空 / 占位符 / process.env 模板取环境变量。
 *
 * 与 dsh-qqbot 的 resolveEnv（lib/shared/utils.js:162-166）的差异：
 * - 我们多一步去引号：这里吃的是 YAML 原文，引号还在字符串里；qqbot 那边吃的是
 *   已经解析过的配置对象，引号早被它自己的 YAML 解析器剥掉了。
 * - 我们两端 trim、纯空白算缺失，env 回退也 trim；qqbot 版原样返回、不回退前判空。
 *   收严是为了不让一个空格的配置值被当成密钥发出去（本插件和 qqbot 各自解析自己的值）。
 */
function resolveCredentialSource(configValue, envKey, env) {
  const value = unquote(configValue);
  if (value && value !== ENV_PLACEHOLDER && !value.startsWith('process.env')) {
    return { value, source: 'config' };
  }
  const fromEnv = String(env?.[envKey] ?? '').trim();
  return fromEnv ? { value: fromEnv, source: 'env' } : { value: '', source: 'none' };
}

/** 解析一个配置值：明文原样返回，空 / 占位符 / process.env 模板取环境变量。 */
export function resolveEnv(configValue, envKey, env = process.env) {
  return resolveCredentialSource(configValue, envKey, env).value;
}

/**
 * 从 qqbot 的 profile 补丁里读 appId / appSecret。
 *
 * 按 YAML 的映射结构取值（见 readCredentialMapping），两项必须同源；读到的是空 /
 * 占位符 / 多行块标量时回退环境变量（文件读不到也照样回退，env 就是兜底）。
 * logger 只用来 warn「重复键、大小写变体、跨映射不拼、块标量不可用」这类结构问题。
 */
export function readCredentialsFromProfile(
  filePath = DEFAULT_CREDENTIAL_PATH,
  env = process.env,
  logger = undefined,
) {
  let text = '';
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch {
    text = '';
  }
  const values = readCredentialMapping(text, logger);
  return {
    appId: resolveEnv(values.appId, APPID_ENV, env),
    appSecret: resolveEnv(values.appSecret, SECRET_ENV, env),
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
  const explicit = {
    appId: resolveCredentialSource(appId, APPID_ENV, env),
    appSecret: resolveCredentialSource(appSecret, SECRET_ENV, env),
  };
  let credentials = { appId: explicit.appId.value, appSecret: explicit.appSecret.value };
  let warnedFallback = false;
  let cache = null; // { token, expiresAt }

  function creds() {
    if (credentials.appId && credentials.appSecret) return credentials;
    if (!warnedFallback) {
      warnedFallback = true;
      const fromProfile = readCredentialsFromProfile(credentialPath, env, logger);
      // 逐字段合并：显式配置优先，缺哪项补哪项。以前是「profile 读到一对就整对覆盖」，
      // 只配了 appId 时会连 appId 一起被 profile 的另一个应用换掉（静默换身份）。
      const merged = {
        appId: explicit.appId.value || fromProfile.appId,
        appSecret: explicit.appSecret.value || fromProfile.appSecret,
      };
      if (merged.appId && merged.appSecret) {
        credentials = merged;
        const configured = [explicit.appId.value && 'appId', explicit.appSecret.value && 'appSecret'].filter(Boolean);
        if (!configured.length) {
          logger.warn?.(
            `dsh-timer: 配置里没有 appId/appSecret，用的是 ${credentialPath} 里的（或其指向的环境变量）；建议写进 dsh-timer 配置`,
          );
        } else {
          logger.warn?.(
            `dsh-timer: 配置里只配了 ${configured[0]}，另一项是从 ${credentialPath} 或 ${APPID_ENV}/${SECRET_ENV} 补的，可能不是同一个应用；建议把两项都写进 dsh-timer 配置`,
          );
        }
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
