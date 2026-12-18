# Pi-Slack

Pi-Slack 让 Slack 成为 Pi 的一个工作入口，而不是远程操纵终端。默认只运行固定的机器人交接核验协议。显式启用 [DeepSeek Flash](docs/bridge.md#flash) 后，负责人可以在频道中点名 Pi 进行纯文本对话，每个讨论串使用独立的原生 Pi Session。

两部分共用日志实现，分别持有自己的日志和写入锁：

| 入口 | 已有能力 | 边界 |
| --- | --- | --- |
| [Bridge](docs/bridge.md) · `src/bridge.mjs` + `handoff.mjs` | Socket Mode 接收明确点名，核对身份，在原串用随机码验证即时及延迟交接 | 不读 Slack 历史或文件；仅 `--flash` 模式下将负责人普通文本交给 Pi |
| [执行核心](docs/core.md) · `src/core.mjs` | 按需启动原生 Pi RPC，恢复独立 Session，文本、图片、插话、追问、取消及结算 | 只管理自己创建的历史，不接管本地 TUI；Slack 对话模式不开放工具或图片 |

没有常驻进程池、服务安装、构建步骤或项目级 npm 依赖。没有完整的 Slack Session 界面、文件传输、通用工具授权或作业调度。不要把一次成功回码当成可自主执行工作的证明。

## 从干净检出开始

离线测试环境：Linux，Node.js **24.21.0**，同一 Node 前缀全局安装 `@earendil-works/pi-coding-agent@1.10.0`，`/usr/bin/bwrap`（验证版本 0.4.0）、`/usr/bin/flock`、`mkfifo`。系统需支持嵌套用户、PID 和网络命名空间，以及 `/usr` 合并布局。演练另需 PATH 中的 `tmux`、`which` 和 `/usr/bin/openssl`。若缺 Pi，在独立 Node 环境安装上述固定版本，不要覆盖已有工作环境。

```sh
node --version
node test/run.mjs --demo    # 几秒：真实 Pi 进程；模拟模型，展示插话、重启、续聊
node test/run.mjs           # 完整回归，包括强杀、损坏恢复、真实本地 HTTP/WebSocket
node test/run.mjs --native  # 独立的原生 Pi 行为探针；PASS 包含成功复现反例
node test/run.mjs --drill   # 约两分钟：tmux、CLI、代理、TLS/WSS、独立模拟对端
```

默认临时状态放在 tmpfs。检出目录确实位于 NFS 时，可给上述每条命令追加 `--nfs`，在检出目录创建并清理私有临时目录；这不是跨节点测试。聚焦单项用 `node test/run.mjs --test-name-pattern='manual CLI'`。

**只从 `test/run.mjs` 进入实验。** 它创建独立网络和临时 HOME，只读挂载代码、测试、样例与 Pi 安装；隔离失败不回退到宿主。模型使用回环 HTTP/SSE 替身；Slack 服务端复用 Pi 安装中的 `ws`，客户端用 Node 内置 API。演练用临时证书、假令牌和独立模拟进程，旧进程退出后新进程回码。不要安装 `test/probe.ts` 或直接运行故障子进程。

## 配置和数据放哪里

- 仓库只放 `src/`、`test/`、`docs/` 和 [虚构绑定示例](examples/bridge.json)。无需复制历史实验包、个人配置或正式会话。
- 真实绑定和凭据分别放在仓库外的私有文件；任务状态另用单独持久目录。代码位置、启动目录、绑定项目和状态目录是不同概念。先读 [配置、联调与停机](docs/bridge.md)，`live` 才会联系真实服务。
- `src/journal.mjs` 用单写入锁、追加日志和确认摘要恢复状态。配置不匹配、文件丢失、损坏或同步失败时，**停机并保全整个目录，不要删锁、编辑日志或改用初始化命令**。状态可能含私密明文，不应进入 Git、工单或公开日志。
