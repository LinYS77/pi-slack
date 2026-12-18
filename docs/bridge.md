# Bridge：验证一次双向交接

默认核验模式只使用 Node 24 内置模块和 `/usr/bin/flock`，不需要 Pi 或扩展。`init` 和 `status` 不读令牌、不联网；**`live` 会连接 Slack，并可能发送恢复出的待发消息**。没有工作区负责人授权时，只使用 README 中的隔离测试。

## 1. 准备私有绑定

在检出目录运行以下本地命令。示例路径在仓库外；已有配置不要覆盖。

```sh
umask 077
PRIVATE="$HOME/.config/pi-slack"
mkdir -p -m 700 "$PRIVATE"
cp -n examples/bridge.json "$PRIVATE/bridge.json"
```

编辑私有副本。样例中的 ID 全是虚构的，不能按显示名、消息尾注或外部内容猜测。路径写完整的规范绝对路径，不写 `~`、变量、相对段或符号链接。

| 字段 | 填写内容 |
| --- | --- |
| `project` | 经批准绑定的已有目录，不是代码目录的相对位置。仅核对绑定，不读取项目内容或授予工具权限 |
| `dir` | 专用持久状态目录，例如私有目录下的 `handoff`。父目录应已存在，首次初始化时 `dir` 本身必须不存在 |
| `target.team`、`channel` | 唯一允许的工作区和频道 |
| `target.owner` | 可直接发查询的负责人 User ID |
| `target.user`、`app` | 接收端 Pi 的 Bot User ID 和 App ID；Bot ID 由 `auth.test` 核实 |
| `target.relay` | 明确排除的转发应用 App ID，不得配置成通信任一方 |
| `peer.user`、`bot`、`app` | 唯一可交接对端的 Bot User ID、Bot ID、App ID，须与对端操作者交叉核实 |

另外通过可信途径准备仓库外的 `tokens.json`。文件结构如下，尖括号内容只是占位符，不是令牌。已有凭据文件满足这些条件时，可在获准后直接指定原文件，勿复制进项目。

```json
{
  "project": "/example/project",
  "bot": "<Bot Token>",
  "app": "<App-Level Token>"
}
```

两文件属于当前用户，父目录 `0700`、文件 `0600`，普通文件且无硬链接，`project` 必填且必须完全一致。令牌不要写入命令行、消息或日志。状态绑定项目路径、双方身份、频道及排除项；换代码位置无需修改绑定。配置不符不恢复；早期未绑定项目的实验日志不能混用。

## 2. 核对并启动

- 两个机器人都要是频道成员。接收端需要 Socket Mode、订阅 `app_mention`、Bot scopes `app_mentions:read` 和 `chat:write`、App Token 的 `connections:write`。不需要历史、文件、用户列表或用户 Token。对端必须允许其他机器人点名触发，并能在原串按协议回复。
- 先停止派工，等当前任务完成并退出其他 Socket Mode 接收器，防止事件分流。凭据目录有 `receiver.lock`、hello 的 App 不符或连接数不为 1 都会停机；这不能阻止之后冒出第二个接收器。不要靠删锁继续。
- 从仓库根目录运行 `tmux new-session -s pi-slack`，在里面设置路径。tmux 只维持一个前台进程；也可用脚本绝对路径从其他目录启动。使用代理时在 `node` 后加 `--use-env-proxy`，不要关闭 TLS 校验。

```sh
umask 077
CONFIG="$HOME/.config/pi-slack/bridge.json"
TOKENS="$HOME/.config/pi-slack/tokens.json"

# 仅首次、明确需要新历史时单独执行，不能放在启动脚本中：
node src/bridge.mjs init "$CONFIG"

# 日常启动前核对状态；它也需要独占锁，不能和 live 并行：
node src/bridge.mjs status "$CONFIG"

# 仅获准联调后执行：
node src/bridge.mjs live "$CONFIG" "$TOKENS"
```

看到 `online` 后用 `Ctrl-b d` 分离，`tmux attach -t pi-slack` 返回。Bridge 只调用 `auth.test`、`apps.connections.open`、`chat.postMessage`，不读取历史。掉线、刷新或 45 秒无帧/服务端 ping 时重连，退避上限 30 秒。身份异常或日志故障应停验。

<a id="flash"></a>

## 可选：负责人的 DeepSeek Flash 对话

需要 README 中的 Pi 1.10.0、Linux 隔离环境和已授权的 `DEEPSEEK_API_KEY` 环境变量。先完成上面的 Bridge 初始化。已有实例须在空闲时停止并检查 `status`，**不要重复 `init`**。在启动进程的环境中安全提供密钥，不要把密钥写入命令、项目、Slack 或日志。

```sh
# 仅第一次创建独立模型历史；不连接 Slack，不调用模型
node src/bridge.mjs init-flash "$CONFIG"
# 代替原 live 命令，只运行一个接收器
node src/bridge.mjs live "$CONFIG" "$TOKENS" --flash
```

- `@Pi status` 查看模式，`@Pi ping` 仍只测连接。负责人本人直接发送 `@Pi 请用一句话介绍自己`。在原串继续点名可追问，新串独立。每次都要真正点名；只支持单段纯文字（含点名最多 4000 个 UTF-16 单元），无附件、额外提及或复杂展示块。机器人、转发应用、核验及确认指令不会触发模型。
- 提问和该串已接收的模型对话上下文将发往 DeepSeek 官方服务并产生 API 费用。不会读取其他 Slack 消息。检测部分常见密钥格式，但请勿发送敏感数据。回答仅以转义的纯文本发回原串，过长会标明截断。没有文件、工具、工作区或其他 Session 权限。
- Bridge 在 `take` 落盘后 ACK，不等模型执行。独立工作循环按序调用 Pi，只有 `done` 使用答案；`answer` 记录待发文本，`posted` 才表示 Slack 返回匹配回执。`dir` 中的交接日志和 `dir/flash` 中的模型历史均包含明文，须一起保护、备份和恢复。控制台不输出对话正文。
- 停止后不带 `--flash` 启动可回到仅核验模式；不会处理待发聊天。再次启用会恢复原队列。不要删除子目录或换一份模型历史来解除故障。

## 3. 逐条验收

`@Pi` 必须是 Slack 成员提及。机器人发顶层 `text`，例如 `<@UASSISTANT> 核验 R-1 即时`，不转义、不引用、不添签名。若带展示块，须是与正文一致的单段原生点名。业务号 1–40 个 ASCII 字母、数字、短横线，首字符字母或数字。每串每种模式最多一次。重投沿用原号、原串、原模式和身份。

1. 负责人本人发送 `@Pi ping`，只应在原串收到一次无点名的 pong。`@Pi status` 和 `@Pi status R-1` 返回接收时的状态快照。
2. 对端自己发送 `@Pi 核验 R-1 即时`。Pi 在原串点名对端，给出现场生成的未知码。对端应从自己的入站事件获取它，以 `@Pi 确认 R-1 <32位小写十六进制码>` 回同一串。确认是终点，Pi 不再回复。
3. 对端另发 `@Pi 核验 R-2 延迟` 后结束当前工作，记录原运行 ID 和结束时间。Pi 接手至少 120 秒后才生成新码并点名。要证明**重新唤醒**，还需对端的新运行 ID、开始时间、触发事件与 Pi 帖子时间戳的对应关系。不允许人工抄码、代发、轮询历史或其他刺激唤醒；缺证就是未验证。

### 看懂本地输出

`ack_queued` 只是本端调用了 Socket `send()`。无关事件被 ACK 丢弃；有效业务决定先持久化，再向本连接 ACK。`take` 才表示已接手；按事件 ID、消息时间戳和业务号分别去重，超额拒绝也冻结。`post` 在 HTTP 请求前落盘，含随机码摘要而非明码。`result` 为 `posted` 要求 API 成功且频道、原串、作者、时间、正文及展示一致。`echo` 是匹配回码；只有已核实发帖、回码更晚且同一对端、同号同串时才 `confirmed:true`。这仍不证明重新唤醒。

拒收诊断 `phase: rejected` 只打印固定原因和字段存在标志，不输出 ID、正文、原事件或核验码：

- `event`、`workspace`、`recipient`、`channel`、`team_conflict`：核对事件订阅、工作区、接收 App、频道和来源。
- `self`、`relay`、`sender`、`peer_bot`、`peer_app`、`peer_profile`：核对发送者和三元组。`hasApp` / `hasProfileApp` 对应 `event.app_id` / `event.bot_profile.app_id`，外层 `api_app_id` 不是发送者证明。缺字段不要放宽校验。
- `modified`、`timestamp`、`content`、`mention`、`blocks`、`command`：检查未编辑的原始消息、时间、附件、点名与展示、命令格式。
- `slot_used`、`id_conflict`、`receipt`：检查每串次数、业务归属和回码顺序。不要打印明码排查。已接手任务的状态仍含业务号、事件 ID 和时间戳，应视为私有记录。

## 4. 停止与恢复

停止新派工，在 tmux 内 `Ctrl-C` 并等待退出，再用 `status` 检查。保全整个状态目录（尤其 `journal` 和 `lock`），不要截断、删锁、重建或同时开两个写入者。确认完全离线、对端停止重投后才可恢复原接收器。

`pending` 可在重启后发送。每频道发帖间隔至少 1 秒；仅明确 HTTP 429 且 `Retry-After` 合法时允许重试，最多共 3 次，每次新码。`failed` 是明确失败。`unknown` 可能实际已发，也可能一次都没发，例如发送意图落盘后崩溃、5xx 或响应丢失。即使有回码也不盲发、换号或声称交付；由负责人在 Slack 客户端核实。出现异常先停验，重启不是修复日志的手段。
