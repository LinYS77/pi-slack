# 独立的 Pi 执行核心

这是库接口，不是 Slack 指令。[Bridge 启用 Flash](bridge.md#flash) 时调用同一核心。可运行的最小示例是 [test/demo.mjs](../test/demo.mjs)，通过 `node test/run.mjs --demo` 启动。模拟模型与临时配置见 [test/lab.mjs](../test/lab.mjs)。

## 创建、调用与关闭

`src/core.mjs` 导出 `initialize(config)` 和 `open(config)`。前者仅用于**明确创建新历史**，已有空目录也拒绝；后者只恢复。配置中 `dir` 是私有状态目录的绝对路径，父目录必须已存在；`agentDir` 是独立配置目录，提供 `models.json` 和 `settings.json`。模型 `model` 为 `provider/id`，必须与 Pi 实际启动结果一致。模型名、两份文件和可选的可信 `adapter` 内容绑定历史，不能由请求指定。

内置 Flash 模式例外：`model` 固定 `deepseek/deepseek-flash`，传入 `flashKey`，禁止同时配置 `agentDir` 或 `adapter`。子进程使用 Pi 自带的官方端点、只读 DNS 配置和专用密钥环境变量；不继承 Slack 凭据或用户 Pi 配置。密钥不参与历史指纹，可轮换。

```js
import { open } from './src/core.mjs';
// config 由操作者提供。这里假设已初始化，尚无 demo Session。
const c = await open(config);
try {
  await c.submit({ id: 'r1', session: 'demo', create: true, text: '第一问' });
  // 其他回调可 c.status('r1')、c.cancel('r1')，仅 running 时可插话：
  // await c.input({ job: 'r1', id: 'i1', kind: 'steer', text: '补充约束' });
  const r = await c.wait('r1');
  if (r.status === 'done') console.log(r.answer);
} finally {
  await c.close().catch(e => { console.error('close:', e.message); process.exitCode = 1; });
}
```

- 根请求全局 FIFO，控制操作不排在根任务后面。一个根任务独占一个按需启动的 RPC 子进程。`create` 仅预留逻辑 Session；续聊用新请求 ID、原 Session，省略 `create`。进程退出不删除历史。
- ID 为 1–64 个 ASCII 字母、数字、`_` 或 `-`，首位为字母或数字，Session 末位也一样。根 ID 在该目录唯一；附加输入 ID 在根任务内唯一且不同于根 ID。同号同参复用，冲突拒绝。
- `text` 非空，最多 1 MiB；可附 `images: [{type:'image', mimeType:'image/png', data:base64}]`，支持 PNG、JPEG、WebP、GIF，最多 8 张，Base64 总计不超过 16 MiB。输入标记 `[input:ID]` 只用于归属，不能授权。
- `submit` 表示接收，不代表执行完成。`input` 支持 `steer` 和 `follow_up`，`queued` 不等于 `consumed`。以 `wait` 的 `inputs` 为准；迟到的输入可能 `missed`，不跨进程重放。`onEvent` 可能含初稿、图片和上下文，不能用来发布答案。
- `cancel` 封闭输入，等待已发送的 prompt 确认启动后清队列、abort。默认 3 秒取消宽限，强退不宣称已取消。`close` 停止当前任务，保留未开始的队列供恢复。取消不能回滚外部副作用。

## 接收不确定时

写入或同步失败可能抛 `ACCEPT_UNKNOWN`，带 `id`、`cause`。不应 ACK、换号或推断未执行。停收、保全现场、关闭故障实例；核查后只用原目录 `open`。**恢复本身就可能启动待执行任务。**

| 成功恢复后看到的状态 | 处理 |
| --- | --- |
| 有 `accept` 无 `start` | 自动排队；不要再创建一份 |
| 有 `start` 无终态 | `interrupted`，隔离该 Session；后续 `blocked`，不自动重跑 |
| 已有终态 | 复用。只有 `done` 可交付；`cancelled`、`failed` 都没有答案 |
| 确定没有这个 ID | 若仍需提交，只能用首次的完整原请求，包括 ID、Session、`create`、正文和图片顺序 |

恢复失败不等于查无此号。`unknown` 不等于 `rejected`：后者仅用于已验证未发送的纯文本模型图片输入，须正常退出且原生历史未变。修正时用新根 ID、原 Session、`create:false`，即使首次输入被拒也一样。

## 为什么不直接用最后一条消息

`rpc.mjs` 以 LF 分帧，仅发送状态、增量、输入、清队列和取消命令。默认禁用工具，不暴露原始 RPC。子沙箱共享调用方网络，`--offline` 本身不隔离网络。`attempt.mjs` 等待 `agent_settled`，再核对父链、输入、图片字节、上下文编辑和最终 assistant；原生自动重试或压缩可能产生多个 `agent_end`。`session.mjs` 在恢复前检查完整摘要，退出后比对 JSONL 与 RPC 增量。不打开外部 Session，不自行迁移或修补。

`journal.mjs` 的 `flock` 只支持可信的单节点单写入者。每条先同步 SHA-256 链，再同步 `lock` 内的尾摘要；恢复只接受链尾或紧前一条。路径、长度和严格编码检查不能防同 UID 恶意改写、运行中同长度替换、整套自洽旧备份回滚或存储分区。日志含明文，索引在内存中，未轮转。请求去重不等于工具副作用只发生一次。
