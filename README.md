# dsh-timer

按钟点自己叫醒鱼鱼。QQ 会话里的鱼鱼只有收到一条消息才会动，她说了「12 点你自己开始」，
就得有个东西在 12:00 替她把这句话塞回会话里，而不是等她开口。

做法很简单：每 `tickSeconds` 秒看一次本地时钟，命中 `tasks` 里的 `HH:MM` 就往她的私聊会话
`followup` 一条 user 消息（`source.kind = 'dsh-timer'`）。同一个时间点同一天只触发一次；
会话正忙就等下一个 tick 再试，不丢。

## 配置

| 项 | 说明 |
|---|---|
| enabled | 关掉就整个不跑 |
| sessionId | 直接指定会话；留空就问 `qqbot/prefs` 拿她的私聊 |
| qqPrefsPath | 只在拿不到 `qqbot/prefs` 时兜底用的文件，默认 `~/.dsh-qqbot/model-prefs.json` |
| ownerOpenId | 她的私聊 openid，靠它从偏好快照里挑对会话 |
| statePath | 触发记录，默认 `~/fatfish/timer/timer.state.json` |
| tickSeconds | 多久看一次表，默认 2 秒（下界 1 秒） |
| tasks | 任务数组，见下 |
| stateDbPath | timer 自己的 sqlite，默认 `~/fatfish/timer/timer.db`（`dsh_timer_state` / `dsh_timer_rule` / `dsh_timer_reminder` 三张表都在这里） |
| remindEnabled | 一次性提醒总开关，默认开 |
| remindCatchUp | 错过时点（停机/重启）后是否补发，默认 true；false 就丢弃并 warn |
| remindMaxAttempts | 一条提醒最多试几次（首发 + 重试），默认 4 |
| appId / appSecret | 发 QQ 主动消息的凭据；留空就从 `credentialPath` 读 |
| credentialPath | 凭据兜底来源，默认 `~/.dsh/profiles/qqbot/cordis.patch.yml` |

每条任务：

```yaml
- at: '12:00'        # HH:MM，本地时间
  prompt: '到点了，开工做某件事'   # 塞进会话的原话
  days: [1, 2, 3, 4, 5]          # 可选，1=周一 … 7=周日；不写就是每天
  once: true                     # 可选，响过一次就不再响
```

## 一次性提醒（timer_remind）

`tasks` 和 `timer_remind` 是两条完全不同的路：

| | tasks | timer_remind |
|---|---|---|
| 到点做什么 | 往私聊会话 `followup` 一条 user 消息 | 直接发一条 QQ 消息 |
| 开不开轮次 | 开，鱼鱼要自己跑一轮 | 不开，出站完就结束 |
| 发什么 | 固定 prompt，改一次要重启 | 模型当场写 `text`，立刻生效 |
| 存在哪 | profile 的 tasks 段 / `timer.state.json` | `timer.db` 的 `dsh_timer_reminder` |

三个工具：

- `timer_remind`：`{ when, text, target? }` → `{ id, dueAt, target, text }`
- `timer_remind_list`：`{}` → `{ items: [{ id, dueAt, text, target, state, attempts, lastError? }] }`
- `timer_remind_cancel`：`{ id }` → `{ id, cancelled }`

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

`dsh_timer_rule` 只装周期规则，提醒不进那张表。模型那侧要能在主会话用这三个工具，
得把 `timer_remind` / `timer_remind_list` / `timer_remind_cancel` 加进 dispatcher 的 `extraRouterTools`，
改完重启才生效。

## 坑

- 认会话靠 `ownerOpenId`：`qqbot/prefs` 的 `payload()` 里 `qq:...:c2c` 那几个键，找不到就一条都不会发，
  日志里只留一行 `没找到会话`。
- 偏好只走 `qqbot/prefs`，不自己读文件。服务不在（没装 qqbot / 还没绑定）或 `payload()` 抛错时
  warn 一次，回退直读 `qqPrefsPath`；这段回退是过渡用的，等接口全覆盖再删。
- `once` 的「已响过」记在 `state` 的 `done` 里，键是 `at|prompt` 的 sha1 前 12 位。
  改了 prompt 就变成一个全新任务，等于从没响过。
- `state.fired` 的键是 `天|HH:MM|任务指纹`，写入是合并、不是整体重写，同一个 at 有两条任务也各占一个键；
  每次写顺手裁掉非当天的键，所以文件只留当天的记录，不会无限长大。
- 0.1.1 之前 `fired` 的键只有 `天|HH:MM`。升级到新键后旧记录读不到，**每条任务在升级当天会多触发一次**，
  之后恢复正常。这是有意的取舍，不是 bug。
- tick 有模块级重入锁：上一轮没跑完（多半卡在 `followup` 的 await 上）时，下一个 tick 直接让路。
  没有它，`followup` 慢于 tick 间隔就会在同一个 HH:MM 上重复叫醒。
- 锁不永久卡死：一轮 tick 持锁超过 `LOCK_TIMEOUT_MS`（默认 60 秒，测试用 `DSH_TIMER_LOCK_TIMEOUT_MS` 压短）
  就强制释放，并打一条 warn 带上持有毫秒数和期间让路的 tick 次数。取舍是明确的——
  超时释放后旧那轮如果其实还活着，下一次扫描可能把同一次 `followup` 再发一遍。
  宁可偶尔重发，也不能因为一次卡死让定时器永久停摆。这里没有给 `followup` 套 `Promise.race`
  去假装成功，只在锁这一层兜底。
- 同进程只挂一个实例：第二次 `apply` 会先 `logger.error` 再抛
  「dsh-timer 已在当前进程注册过，请检查是否重复加载或热重载残留」，绝不静默挂上第二个。
  正常卸载/热重载时靠 `ctx.effect` 的 disposer 把单例位让出来；如果是硬杀进程留下的残留，
  只能重启宿主。
- 插件默认不写日志到文件，只有 `info` / `warn`，排查要去 host 的日志里翻。

## 装法

```bash
ln -sfn ../../../../fatfish/plugins/dsh-timer \
  ~/.dsh/profiles/qqbot/node_modules/dsh-timer
```

再在 `~/.dsh/profiles/qqbot/cordis.patch.yml` 里 insert 一段（带 `dsh.bundle.patch` 的插件会被
loader 认到），HMR 会自己重读。
