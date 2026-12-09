# dsh-timer

到点自己动手。两条路，互不引用，状态都落在 timer 自己的 sqlite（`stateDbPath`），
和 `tickets.db` 无关。

**周期规则**：cron / every 规则由代码注册进 `dsh_timer_rule`，到点往 `dsh-events`
投一个 topic 事件（`dsh_timer_state` 记 `periodKey` 去重），不碰 agent、不开轮次。

**一次性提醒**：`timer_remind` 排一条，到点直接发一条 QQ 消息，发完即删。

## 配置

| 项 | 说明 |
|---|---|
| enabled | 关掉就整个不跑 |
| sessionId | 直接指定会话；留空就问 `qqbot/prefs` 拿用户的私聊 |
| qqPrefsPath | 只在拿不到 `qqbot/prefs` 时兜底用的文件，默认 `~/.dsh-qqbot/model-prefs.json` |
| ownerOpenId | 用户的私聊 openid，靠它从偏好快照里挑对会话 |
| tickSeconds | 多久看一次表，默认 2 秒（下界 1 秒） |
| stateDbPath | timer 自己的 sqlite，默认 `~/fatfish/timer/timer.db`（`dsh_timer_state` / `dsh_timer_rule` / `dsh_timer_reminder` 三张表都在这里） |
| scheduleEnabled | 周期规则总开关，默认开 |
| remindEnabled | 一次性提醒总开关，默认开 |
| remindCatchUp | 错过时点（停机/重启）后是否补发，默认 true；false 就丢弃并 warn |
| remindMaxAttempts | 一条提醒最多试几次（首发 + 重试），默认 4 |
| appId / appSecret | 发 QQ 主动消息的凭据；留空就从 `credentialPath` 读 |
| credentialPath | 凭据兜底来源，默认 `~/.dsh/profiles/qqbot/cordis.patch.yml` |

## 周期规则

规则不进配置，由代码在 `apply` 里注册：`service.register({ id, cron | every, topic, catchUp })`。
到点只 `publish` 一个 volatile 的 tick 事件，`periodKey`（`<id>.<粒度>.<周期标识>`）写进
`dsh_timer_state` 才算发过，重启、时钟回拨、连扫多次都不会重发。

`dsh_timer_rule` 只装周期规则，提醒不进那张表；开库即清表，按代码重新注册，没注册的旧规则不残留。

events 服务不在时不 publish、periodKey 不推进，等它回来自会重扫当前这一拍。
`events` 故意不进 `export const inject`：硬 inject 缺服务会让整个插件不 apply。

## 一次性提醒（timer_remind）

三个工具：

- `timer_remind`：`{ when, text, target? }` → `{ id, dueAt, target, text }`
- `timer_remind_list`：`{}` → `{ items: [{ id, dueAt, text, target, state, attempts, lastError? }] }`
- `timer_remind_cancel`：`{ id }` → `{ id, cancelled }`

到点直接发一条 QQ 消息，不开轮次、不叫醒会话，模型那侧完全不知情。

`target` 不写就用默认私聊（`c2c:<ownerOpenId>`，没配 ownerOpenId 时从 `qqbot/prefs` 里找最后一个 c2c 会话的 openid）；
显式写 `c2c:<openid>` 或 `group:<openid>`。群里主动消息要平台权限，没有权限会一路走到 failed，别指望它一定能发。

`when` 认三种写法：

1. `2026-11-10 18:00`——本地时区；也收 `2026-11-10 18:00:30` 和 `2026-11-10T18:00`。
2. `2026-11-10T10:00:00Z`、`2026-11-10T18:00+08:00`——带时区的 ISO8601，按绝对时刻。
3. `18:00`——今天这个钟点；今天已经过（含同一分钟）就取明天同一时刻。

绝对时刻落在过去、日期不存在（`2026-02-30`）、钟点越界（`25:00`）、认不出的写法，一律抛 `BAD_WHEN`，不会静默改时间。

补发：进程停机/重启错过了时点，起来后第一次扫描就把过期条目发出去，正文前加
`（补发，原定 HH:MM）`；`remindCatchUp: false` 时改为丢弃并打一条 warn，不静默。
「错过」的判定是晚于到点时间超过一个 tick 的容差（3 秒）。

发送失败：退避重试（1s、2s、4s…），一共最多试 `remindMaxAttempts` 次（默认 4 = 首发 + 3 次重试）；
用尽还没成功就把行留在表里、`state=failed`、带上 `lastError`，`timer_remind_list` 看得见，可以手动 cancel。
成功发出的行当场删掉（一次性，发完即删）。

去重：每条发送前先 CAS 成 `sending`（`UPDATE ... WHERE state='pending'`），并发的两次扫描只有一次能拿到，
所以同一个 id 只会发一次；进程崩在发送中间留下的 `sending` 行，开库时统一复位成 `pending` 继续发。

模型那侧要能在主会话用这三个工具，得把 `timer_remind` / `timer_remind_list` / `timer_remind_cancel`
加进 dispatcher 的 `extraRouterTools`，改完重启才生效。

## 坑

- 认会话靠 `ownerOpenId`：`qqbot/prefs` 的 `payload()` 里 `qq:...:c2c` 那几个键，找不到就一条都不会发，
  日志里只留一行 `没找到会话`。
- 偏好只走 `qqbot/prefs`，不自己读文件。服务不在（没装 qqbot / 还没绑定）或 `payload()` 抛错时
  warn 一次，回退直读 `qqPrefsPath`；这段回退是过渡用的，等接口全覆盖再删。
- 启动日志只有一条总账：周期规则几条、待发提醒几条、提醒工具挂了几个、默认发往谁。
  不列各条规则的时刻表——那张表随注册变，日志里读不出有用信息。
- 同进程只挂一个实例：第二次 `apply` 会先 `logger.error` 再抛
  「dsh-timer 已在当前进程注册过，请检查是否重复加载或热重载残留」，绝不静默挂上第二个。
  正常卸载/热重载时靠 `ctx.effect` 的 disposer 把单例位让出来；如果是硬杀进程留下的残留，
  只能重启宿主。
- 两处循环定时器（规则扫描 + 提醒扫描）都 `unref` 过，不会单独把宿主钉住。
- 插件默认不写日志到文件，只有 `info` / `warn`，排查要去 host 的日志里翻。

## 装法

```bash
ln -sfn ../../../../fatfish/plugins/dsh-timer \
  ~/.dsh/profiles/qqbot/node_modules/dsh-timer
```

再在 `~/.dsh/profiles/qqbot/cordis.patch.yml` 里 insert 一段（带 `dsh.bundle.patch` 的插件会被
loader 认到），HMR 会自己重读代码；配置段的改动要重启才生效。
