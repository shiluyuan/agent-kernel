# 同一套后端，搭建主对话和嵌入式侧栏

**多会话应用**　[Host SDK 接入](host-sdk.md)提供可选的服务端模块，支持历史、SSE、单独取消、审批与追问。已有业务后端可只选择 [SQLite 或 PostgreSQL 存储](host-store.md)。候选包需从当前源码构建。

如果你要在已有页面右侧加一个助手，先跑下面的双入口示例。如果你要搭建 Ark 一类多 Bot 工作台，跑通同一个示例后，继续看[多会话与后台任务](#多会话与后台任务)。只需要 Node 服务时，直接使用[独立宿主与 SQLite 示例](first-run.md#安装-node-客户端)。

## 启动两个界面

准备 Linux x86_64、Node.js 24、npm、GitHub CLI，以及 Agent UI Kit 源码读取权限。首次运行用真实 worker 启动本地回显进程，无需模型账号。UI Kit 的 v0.13.2 发布包只有原版示例，下面使用包含侧栏入口的 **UI Kit main 源码**。

在空目录执行以下命令。已按[首次运行](first-run.md)准备好 `KERNEL_DIR` 和 `KERNEL_BIN` 时，直接跳到第二段，保留这两个变量。

```sh
set -e
mkdir -p kernel
gh release download v0.6.4 --repo shiluyuan/agent-kernel --dir kernel
(cd kernel && sha256sum -c SHA256SUMS)
tar -xzf kernel/agent-kernel-0.6.4-linux-x86_64.tar.gz -C kernel
export KERNEL_BIN="$PWD/kernel/agent-kernel-0.6.4-linux-x86_64/bin/agent-kernel"
git clone --depth 1 --branch main https://github.com/shiluyuan/agent-kernel.git
export KERNEL_DIR="$PWD/agent-kernel"
"$KERNEL_BIN" --version
node -p 'require(process.env.KERNEL_DIR + "/bindings/node/package.json").version'
node "$KERNEL_DIR/examples/quickstart.mjs"
```

预期看到 worker `0.6.4`、Node 客户端 `0.7.0-rc.1`、`Hello from Agent Kernel` 和成功清理的终态。此处只从 Linux 归档取 worker，示例和 Node 客户端来自源码目录。若改用整套 v0.6.4 发行归档，客户端也会是 0.6.4。

```sh
gh repo clone shiluyuan/agent-ui-kit -- --branch main --depth 1
cd agent-ui-kit
npm ci
unset KERNEL_BACKEND KERNEL_CONFIG KERNEL_MODEL
npm run starter
```

已下载 UI Kit 源码时，跳过克隆并在其根目录继续。可先检查是否有 `examples/starter/workspace.jsx`，避免误用只有主对话的旧包。保持服务器运行，在桌面浏览器的同一个标签页中按下表顺序操作。若端口被占用，用 `PORT=4181 npm run starter` 并相应修改链接。

| 入口 | 操作 | 成功标志 |
| --- | --- | --- |
| [主对话](http://127.0.0.1:4180/) | 发送“测试 A”并等回复完成 | 出现用户消息和一条原文回显 |
| [文档与侧栏](http://127.0.0.1:4180/?mode=side) | 打开左侧文档、右侧对话，发送“测试 B” | 仍看得到 A，B 也能收到回复 |
| 回到主对话 | 等 B 完成后刷新 | 两轮历史各一份，无重复回复 |

再试一次「移至侧栏」和「切换到主对话」，未发送的草稿会保留。选择文档中的一段文字后，点击「引用选区」只会把选区放进草稿，点发送后才提交。窄屏下可以先收起对话再选择文档内容。

示例供本机单人使用。当前会话保存在服务器进程的内存 SQLite 中。刷新页面可以恢复，停止进程会清空。页面显示的文档与模型被允许读取的内容应分开授权。详见 [UI Kit 示例与源码入口](https://github.com/shiluyuan/agent-ui-kit/blob/main/docs/starter.md)。

## 切换真实引擎

1. 若前面仅跑了网页，先完成[本地检查](first-run.md#2-运行并检查本地结果)和[独立宿主](first-run.md#安装-node-客户端)来创建 `DEMO_DIR`。再按[配置真实引擎](first-run.md#配置真实引擎)生成 `kernel.json`，给服务账号设置独立工作区、允许的模型路由和凭据。只安装所选引擎需要的桥接依赖。
2. 运行 `"$KERNEL_BIN" doctor --json --config "$DEMO_DIR/host/kernel.json"`。检查程序可执行后，用已批准的测试账号跑一次命令行对话。真实模型请求可能计费。
3. 停止回显示例，在 **UI Kit 源码根目录**重新启动。以下命令沿用配置步骤设置的 `ENGINE`。先把 `KERNEL_MODEL` 设为目标路由可用的模型名。密钥仅注入服务进程。

```sh
: "${KERNEL_MODEL:?请设置目标引擎可用的模型名}"
export KERNEL_BACKEND="${ENGINE:?请先设置 codex、claude 或 dsh}"
export KERNEL_CONFIG="$DEMO_DIR/host/kernel.json"
npm run starter
```

示例使用 `workspaceRef=project`、`policyRef=default`。模型模式要求 `stream`、`native-resume`。先发送一个合成问题，完成后再追问，确认同一会话能找到前文。回到本地回显时，停止服务器并重新执行 `unset KERNEL_BACKEND KERNEL_CONFIG KERNEL_MODEL`，然后启动。示例不提供人工审批，收到审批或问答请求会取消执行。

## 多会话与后台任务

把登录和数据访问放在产品服务中，按一次执行创建一个 `createKernelClient`。可以复用服务、会话记录和模型路由配置。不要把同一个 worker 分给并行回复。下表中的产品标识由宿主维护，传给 Kernel 的字段见 [Execution 类型](../bindings/node/index.d.ts)。

| 场景 | 宿主保存什么 | 如何避免串话 |
| --- | --- | --- |
| 文档侧栏 | 账号、项目、文档 ID 与版本、会话、选择范围 | 发送时重查权限，只注入已授权选区。切换文档时按会话切换订阅，旧请求回写原会话 |
| 单聊与多 Bot 群聊 | 会话、输入消息、Bot、各自的 `runId` 和执行代次 | 同一输入交给三位伙伴时分别建立三个执行。按 `runId` 停止一位，其余两位继续 |
| 后台任务 | 任务 ID、来源消息、步骤、操作回执、交付引用 | 接单后在原会话留任务卡。任务由独立队列领取，关闭聊天页面只解除订阅 |
| 继续对话 | 逻辑 `sessionId` 以及每个引擎返回的 `nativeSessionId` | 仅在同一账号、引擎、工作区和授权范围内恢复已确认的原生会话。跨引擎改用[已授权的历史摘要](context.md) |

接单时先校验 `clientRequestId` 和内容，持久化输入与执行归属，再启动 worker。每次执行绑定 `executionId` 和 `epoch`，从 `commitEvent` 按序写入事实及允许展示的事件。对重复的 `(executionId, epoch, runtimeSequence)` 比较内容，一致时复用记录，冲突时停止并排查。数据库提交完成后才能返回，Node 客户端随后发送 ACK。不要在回调内等待浏览器或用户决定。

从[能运行的宿主](../examples/run.mjs)开始替换存储与授权。需要多步任务时，先看[固定工作流](workflows.md)的依赖和恢复，再看[动态追加步骤](dynamic-workflows.md)的预算、版本检查与 `extendFrom`。模型请求执行工具前由宿主复核授权，按 `operationId` 记录副作用，避免重试重复写入。

## 选择展示内容

网页示例默认展示正文和运行状态。要增加过程面板，后端可以使用 UI Kit 的 `@shiluyuan/agent-ui-kit/adapters/kernel` 中的 `projectKernelEvent`，也可以自行映射。先筛选和脱敏，再把允许的事件写入会话发送队列。给每条展示事件分配稳定 ID 和会话内递增序号。浏览器断线后从这个序号恢复。worker 的 `runtimeSequence` 仅在单次执行内有效。

| 收到的事实 | 展示办法 |
| --- | --- |
| `message.delta`、`message.completed` | 用执行与消息标识合并，终稿覆盖草稿。按 `phase` 区分进度和最终回答 |
| `tool.started`、`tool.progress`、`tool.completed` | 以 `callId` 更新同一行，显示允许的工具名、状态和结果摘要。默认隐藏参数、命令与原始返回 |
| `approval.requested`、`interaction.requested` | 始终保留入口。服务端重新核对用户、执行和待处理请求，再调用 `resolveApproval` 或 `answer` |
| `reasoning.delta`、`reasoning.completed` | 仅处理明确标记为 `public-summary` 的摘要。当前 Codex 可提供。DSH 和 Claude 使用真实工具与运行进度 |
| `run.closed` | 分别检查 `outcome`、`cleanup` 和产品侧交付记录。任务状态单独更新 |

使用 0.7.0-rc.1 的 `createPublicSummaryReader(execution)` 时，每个执行单独创建读取器，从序号 1 开始喂入**全部已提交事件**。只传摘要会导致序号断档。读取器返回的 `{index, text, complete}` 是本段累计快照，应按执行和段号替换，空终稿撤回预览。若已选用 UI Kit 的增量投影，请勿再次追加这份快照。可按产品需要隐藏摘要。不要发送原生思考、密钥、完整日志和工作区路径。

## 停止与故障处理

| 现象 | 处理 |
| --- | --- |
| 用户要求停止 | 定位到本人获准操作的执行后调用 `await client.cancel("turn", clientRequestId)`。`requested` 只表示请求已送达。继续等待 `client.completion`，在 `finally` 中 `await client.close()` |
| RPC 超时 | Node 的 `requestTimeoutMs` 默认 20 秒，限制单次控制请求。worker 顶层 `timeoutSeconds` 控制整轮，默认 300 秒，范围 1 至 86400 秒 |
| 工具超时 | 分别配置策略与 Node 客户端的 `toolTimeoutMs`，将回调的 `AbortSignal` 传给下游。结果未知时先核对回执 |
| 无法确认关闭 | `closeTimeoutMs` 默认 20 秒。记录 `KernelCloseTimeoutError` 的 `committedThrough` 和 `acknowledgedThrough`，查明最后一次操作是否成功后再重试 |
| 模型返回限流或额度错误 | 0.7.0-rc.1 可用 `classifyProviderFailure` 分类。按模型路由保留 `createProviderCircuit()` 实例，避免每次执行重新创建。未确认原因的 429 不应触发自动切换 |

更多细节见[控制协议](host-protocol.md)、[事件类型](runtime-events.md)和[故障恢复](operations.md)。

## 核对部署版本

在独立应用中按[安装 Node 客户端](first-run.md#安装-node-客户端)完成打包安装后运行下列命令。确认工作目录含该应用的 `node_modules`。此检查只读本地文件。

```sh
"$KERNEL_BIN" --version
npm ls @shiluyuan/agent-kernel-client --depth=0
node --input-type=module <<'JS'
import * as kernel from "@shiluyuan/agent-kernel-client";
for (const name of ["createKernelClient", "createWorkflow", "createPublicSummaryReader", "createProviderCircuit"]) {
  console.log(name, typeof kernel[name]);
}
JS
```

- 官方 v0.6.4 发布包的前两个接口输出 `function`，后两个输出 `undefined`。当前 main 的 0.7.0-rc.1 四项均输出 `function`。独立应用通过安装包导入，UI Kit 示例直接从 `KERNEL_DIR/bindings/node` 加载，应分别核实来源。
- 从当前 main 自行构建的 Linux 归档与 v0.6.4 发布归档可能同名，内置客户端可能不同。使用新版引擎校验器时，保留配套的 `scripts/components.json` 与 `scripts/component-versions.mjs`。分目录保存，分别校验 SHA-256。将使用的源码提交、Linux 归档校验值、Node tgz 校验值和锁文件一同记录。复用 Ark 的版本时，以其锁文件及归档校验值为准。
- 升级时先让旧执行结束，用新组合跑回显、正常回答、取消和刷新恢复。回退时恢复上一套 worker、桥接目录、客户端与锁文件。已有任务先按[恢复流程](operations.md)对账。
