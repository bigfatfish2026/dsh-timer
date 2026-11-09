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

每条任务：

```yaml
- at: '12:00'        # HH:MM，本地时间
  prompt: '到点了，开工做某件事'   # 塞进会话的原话
  days: [1, 2, 3, 4, 5]          # 可选，1=周一 … 7=周日；不写就是每天
  once: true                     # 可选，响过一次就不再响
```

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
- 插件默认不写日志到文件，只有 `info` / `warn`，排查要去 host 的日志里翻。

## 装法

```bash
ln -sfn ../../../../fatfish/plugins/dsh-timer \
  ~/.dsh/profiles/qqbot/node_modules/dsh-timer
```

再在 `~/.dsh/profiles/qqbot/cordis.patch.yml` 里 insert 一段（带 `dsh.bundle.patch` 的插件会被
loader 认到），HMR 会自己重读。
