# 用同一套 Kernel 搭建对话、侧栏与多助手应用

新项目可以直接[生成独立应用](#生成独立应用)。想先体验主对话与侧栏切换，可[启动两个界面](#启动两个界面)。已有产品后端可以单独接入 [Host SDK](host-sdk.md) 或[会话存储](host-store.md)。

当前候选组合为 UI Kit **0.24.0-rc.3**、Node Client **0.7.0-rc.4**、Host SDK **0.5.0-rc.3** 和 Linux worker **0.6.4**。六种模板都支持 `--framework react` 或 `--framework vue`，默认生成 React 主对话。Vue 项目使用 Vue 3。

| `--template` | 使用场景 | 验收动作 |
| --- | --- | --- |
| `chat` | 主对话 | 发送一条消息，切换到侧栏继续聊天 |
| `sidebar` | 文档侧栏 | 选中文字，点「引用选区」，检查草稿后发送 |
| `floating` | 页面浮窗 | 收起再展开，确认消息仍在 |
| `copilot` | 文档改写 | 预览选区的修改，编辑后应用或放弃 |
| `workspace` | 持久化工作台 | 建两个会话，重启服务后核对各自历史 |
| `multi-agent` | 多助手并行讨论 | 同时问三人，再只选评审追问，确认另外两人的历史不变 |

前四种模板默认使用内存会话，重启服务会清空。加 `--durable` 可启用 [SQLite 单 Agent 历史、记忆与分支](single-agent.md)。后两种模板默认持久化。所有模板都能用真实 worker 和本地回显启动，无需模型密钥。首次安装 React、Vue 或 esbuild 等依赖需要可访问的 npm 源或完整缓存。

如果用户可以切换模型、Skill 或 MCP，按[能力检查与扩展接入](capability-center.md)在服务端生成可用列表。切换助手、会话或任务模式时刷新，执行前再次检查。

## 生成独立应用

准备 Linux x86_64、Node.js 24.9+、npm、tar、sha256sum、Bash 和 GitHub CLI。在空目录执行。以下命令使用 [Kernel 候选版](releases/v0.7.0-rc.4.md)与 [UI Kit 候选版](https://github.com/shiluyuan/agent-ui-kit/releases/tag/v0.24.0-rc.3)的 GitHub 附件。若附件尚不可用，改用下方[源码打包](#从源码打包)步骤准备同名文件。

先取得稳定 worker。保留同目录的校验文件，生成器会再次核对。

```bash
set -e
WORKER=agent-kernel-0.6.4-linux-x86_64.tar.gz
gh release download v0.6.4 --repo shiluyuan/agent-kernel \
  --pattern "$WORKER" --pattern "$WORKER.sha256" --dir worker
(cd worker && sha256sum -c "$WORKER.sha256")
WORKER="$PWD/worker/$WORKER"
```

候选附件可见后，在同一目录下分别下载并核验。两个仓库的 `SHA256SUMS` 分目录保存。

```bash
gh release download v0.7.0-rc.4 --repo shiluyuan/agent-kernel \
  --pattern '*.tgz' --pattern SHA256SUMS --dir packages
(cd packages && sha256sum -c SHA256SUMS)
gh release download v0.24.0-rc.3 --repo shiluyuan/agent-ui-kit \
  --pattern '*.tgz' --pattern SHA256SUMS --dir ui
(cd ui && sha256sum -c SHA256SUMS)
```

### 运行生成器

下面默认生成 Vue 多助手应用。在同一 Bash 会话内执行。四个单助手模板要保留历史时将 `DURABLE` 改为 `yes`。重新生成请使用新目录。

```bash
set -e
TEMPLATE=multi-agent
FRAMEWORK=vue
DURABLE=no
APP="$PWD/my-$TEMPLATE-$FRAMEWORK"
KIT="$PWD/ui/shiluyuan-agent-ui-kit-0.24.0-rc.3.tgz"
CLIENT="$PWD/packages/shiluyuan-agent-kernel-client-0.7.0-rc.4.tgz"
HOST="$PWD/packages/shiluyuan-agent-host-0.5.0-rc.3.tgz"
CLI="$(mktemp -d)"
tar -xzf "$KIT" -C "$CLI"
options=()
if [[ "$TEMPLATE" == workspace || "$TEMPLATE" == multi-agent ]]; then
  options+=(--client "$CLIENT" --host "$HOST")
elif [[ "$DURABLE" == yes ]]; then
  options+=(--durable --client "$CLIENT" --host "$HOST")
fi
node "$CLI/package/cli/create-agent.mjs" "$APP" --template "$TEMPLATE" --framework "$FRAMEWORK" \
  --kit "$KIT" --kernel "$WORKER" "${options[@]}"
cd "$APP"
npm install
npm run check:agent
npm start
```

打开[应用首页](http://127.0.0.1:4180/)，侧栏使用[文档入口](http://127.0.0.1:4180/?mode=side)。本地回显会给三位成员返回相同原文。进入真实模型模式后，服务端分别设置角色提示词，选中三人会分别发起三次请求。成员各自的会话与单独重试见[并行接单示例](host-sdk.md#同一房间里并行运行三位助手)。

`check:agent` 核对归档、安装文件和 worker 版本。保留 `vendor/`、`agent.json`、`package.json` 和 `package-lock.json`，后续安装用 `npm ci`。工作台与多助手默认分别保存到 `.agent-data/<后端>.sqlite` 和 `.agent-data/team-<后端>.sqlite`。本机示例固定用户身份，切换账号或工作区时使用单独的 `HOST_DB`。数据库、密钥与工作文件应留在私有运行环境。

停止普通服务后，执行 `npm run dev:inspect` 可在本地回显中检查事件、首字时间和重复投递。重新运行 `npm start` 会关闭调试。各模板入口与自定义方法见 [UI Kit 创建指南](https://github.com/shiluyuan/agent-ui-kit/blob/main/docs/create-agent.md)。

若看到 `SHA256 mismatch`，先停止运行，重新核验对应版本的原始附件。若安装内容与归档不符，在已核对的项目中执行 `npm ci` 后再运行 `npm run check:agent`。端口冲突使用 `PORT=4181 npm start`。

### 从源码打包

若没有候选附件，保留前面的 `WORKER`，跳过两个候选版的下载，在同一父目录使用 Git 取得配套代码基线。以下步骤需要空的 `packages` 和 `ui` 目录。生成的校验清单仅用于核对本地构建。完成后回到[运行生成器](#运行生成器)。

```bash
set -e
git clone https://github.com/shiluyuan/agent-kernel.git agent-kernel
git -C agent-kernel checkout --detach 891254c581bb1f7422d4e96a19eb6891b1498d2a
git clone https://github.com/shiluyuan/agent-ui-kit.git agent-ui-kit
git -C agent-ui-kit checkout --detach 96ca67d01e6d611154f7a44f2da88733448e86b9
mkdir -p packages ui
npm pack --ignore-scripts --pack-destination "$PWD/packages" ./agent-kernel/bindings/node ./agent-kernel/bindings/host
(cd agent-ui-kit && npm ci && npm run build && npm pack --ignore-scripts --pack-destination ../ui)
(cd packages && sha256sum *.tgz > SHA256SUMS)
(cd ui && sha256sum *.tgz > SHA256SUMS)
```

## 启动两个界面

这是直接运行源码的快捷路线，主对话和侧栏共用一个服务。沿用上面的系统要求。

在空目录执行以下命令。已按[首次运行](first-run.md)准备好 `KERNEL_DIR` 和 `KERNEL_BIN` 时，直接跳到第二段，保留这两个变量。

```sh
set -e
mkdir -p kernel
gh release download v0.6.4 --repo shiluyuan/agent-kernel --dir kernel \
  --pattern "agent-kernel-0.6.4-linux-x86_64.tar.gz*"
(cd kernel && sha256sum -c agent-kernel-0.6.4-linux-x86_64.tar.gz.sha256)
tar -xzf kernel/agent-kernel-0.6.4-linux-x86_64.tar.gz -C kernel
export KERNEL_BIN="$PWD/kernel/agent-kernel-0.6.4-linux-x86_64/bin/agent-kernel"
git clone https://github.com/shiluyuan/agent-kernel.git
git -C agent-kernel checkout --detach 891254c581bb1f7422d4e96a19eb6891b1498d2a
export KERNEL_DIR="$PWD/agent-kernel"
"$KERNEL_BIN" --version
node -p 'require(process.env.KERNEL_DIR + "/bindings/node/package.json").version'
node "$KERNEL_DIR/examples/quickstart.mjs"
```

预期看到 worker `0.6.4`、Node 客户端 `0.7.0-rc.4`、`Hello from Agent Kernel` 和成功清理的终态。此处只从 Linux 归档取 worker，示例和 Node 客户端来自源码目录。若改用整套 v0.6.4 发行归档，客户端也会是 0.6.4。

```sh
git clone https://github.com/shiluyuan/agent-ui-kit.git
git -C agent-ui-kit checkout --detach 96ca67d01e6d611154f7a44f2da88733448e86b9
cd agent-ui-kit
npm ci
unset KERNEL_BACKEND KERNEL_CONFIG KERNEL_MODEL AGENT_INSPECT
AGENT_TEMPLATE=chat AGENT_FRAMEWORK=vue npm run starter
```

已下载 UI Kit 源码时，跳过克隆并在其根目录继续。使用 React 时将 `AGENT_FRAMEWORK` 改为 `react`。保持服务器运行，在桌面浏览器的同一个标签页中按下表顺序操作。若端口被占用，用 `PORT=4181 AGENT_FRAMEWORK=vue npm run starter` 并相应修改链接。

| 入口 | 操作 | 成功标志 |
| --- | --- | --- |
| [主对话](http://127.0.0.1:4180/) | 发送“测试 A”并等回复完成 | 出现用户消息和一条原文回显 |
| [文档与侧栏](http://127.0.0.1:4180/?mode=side) | 打开左侧文档、右侧对话，发送“测试 B” | 仍看得到 A，B 也能收到回复 |
| 回到主对话 | 等 B 完成后刷新 | 两轮历史各一份，无重复回复 |

再试一次「移至侧栏」和「切换到主对话」，未发送的草稿会保留。选择文档中的一段文字后，点击「引用选区」只会把选区放进草稿，点发送后才提交。窄屏下可以先收起对话再选择文档内容。

示例供本机单人使用。当前会话保存在服务器进程的内存 SQLite 中。刷新页面可以恢复，停止进程会清空。页面显示的文档与模型被允许读取的内容应分开授权。详见 [UI Kit 示例与源码入口](https://github.com/shiluyuan/agent-ui-kit/blob/main/docs/starter.md)。

## 切换真实引擎

1. 若前面仅跑了网页，先完成[本地检查](first-run.md#2-运行并检查本地结果)和[独立宿主](first-run.md#安装-node-客户端)来创建 `DEMO_DIR`。再按[配置真实引擎](first-run.md#配置真实引擎)生成 `kernel.json`，给服务账号设置独立工作区、允许的模型路由和凭据。只安装所选引擎需要的桥接依赖。
2. 基础配置的 `policies.default.capabilities` 包含 `stream` 和 `native-resume`。**多助手还需允许角色提示**，使用 `["stream", "native-resume", "system-prompt"]`。缺少最后一项时 worker 会拒绝带有 `systemPrompt` 的执行。只为经授权的引擎和工作区开放此能力。
3. 运行 `"$KERNEL_BIN" doctor --json --config "$DEMO_DIR/host/kernel.json"`。检查程序可执行后，用已批准的测试账号跑一次命令行对话。真实模型请求可能计费。
4. 停止回显示例，确认 `KERNEL_DIR` 指向已解压的私有 Kernel 目录，`KERNEL_BIN` 指向对应的 worker。以下命令沿用配置步骤设置的 `ENGINE`。先把 `KERNEL_MODEL` 设为目标路由可用的模型名。密钥仅注入服务进程。

```sh
: "${KERNEL_MODEL:?请设置目标引擎可用的模型名}"
export KERNEL_BACKEND="${ENGINE:?请先设置 codex、claude 或 dsh}"
export KERNEL_CONFIG="$DEMO_DIR/host/kernel.json"
export KERNEL_MODEL
# 在生成的项目目录启动
npm run start:configured
```

独立项目的 `npm start` 只运行回显，`npm run start:configured` 使用外部 Kernel 目录与引擎配置。直接运行 UI Kit 源码时，在源码根目录以 `AGENT_FRAMEWORK=vue npm run starter` 替代最后一条命令。切回源码回显前执行 `unset KERNEL_BACKEND KERNEL_CONFIG KERNEL_MODEL`。

示例使用 `workspaceRef=project`、`policyRef=default`。先发送一个合成问题，完成后再追问，确认同一会话能找到前文。单会话服务收到审批或问答请求会取消执行。工作台和多助手支持将已公开的请求交给用户处理。

## 多会话与后台任务

把登录和数据访问放在产品服务中，按一次执行创建一个 `createKernelClient`。可以复用服务、会话记录和模型路由配置。不要把同一个 worker 分给并行回复。下表中的产品标识由宿主维护，传给 Kernel 的字段见 [Execution 类型](../bindings/node/index.d.ts)。

| 场景 | 宿主保存什么 | 如何避免串话 |
| --- | --- | --- |
| 文档侧栏 | 账号、项目、文档 ID 与版本、会话、选择范围 | 发送时重查权限，只注入已授权选区。切换文档时按会话切换订阅，旧请求回写原会话 |
| 单聊与多 Bot 群聊 | 会话、输入消息、Bot、各自的 `runId` 和执行代次 | Host SDK 按账号和成员会话分开接单，每个会话同时只允许一个执行。停止一位时核对账号、成员会话和 `runId` |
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

使用 0.7.0-rc.4 的 `createPublicSummaryReader(execution)` 时，每个执行单独创建读取器，从序号 1 开始喂入**全部已提交事件**。只传摘要会导致序号断档。读取器返回的 `{index, text, complete}` 是本段累计快照，应按执行和段号替换，空终稿撤回预览。若已选用 UI Kit 的增量投影，请勿再次追加这份快照。可按产品需要隐藏摘要。不要发送原生思考、密钥、完整日志和工作区路径。

## 停止与故障处理

| 现象 | 处理 |
| --- | --- |
| 用户要求停止 | 定位到本人获准操作的执行后调用 `await client.cancel("turn", clientRequestId)`。`requested` 只表示请求已送达。继续等待 `client.completion`，在 `finally` 中 `await client.close()` |
| RPC 超时 | Node 的 `requestTimeoutMs` 默认 20 秒，限制单次控制请求。worker 顶层 `timeoutSeconds` 控制整轮，默认 300 秒，范围 1 至 86400 秒 |
| 工具超时 | 分别配置策略与 Node 客户端的 `toolTimeoutMs`，将回调的 `AbortSignal` 传给下游。结果未知时先核对回执 |
| 无法确认关闭 | `closeTimeoutMs` 默认 20 秒。记录 `KernelCloseTimeoutError` 的 `committedThrough` 和 `acknowledgedThrough`，查明最后一次操作是否成功后再重试 |
| 模型返回限流或额度错误 | 0.7.0-rc.4 可用 `classifyProviderFailure` 分类。按模型路由保留 `createProviderCircuit()` 实例，避免每次执行重新创建。未确认原因的 429 不应触发自动切换 |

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

- 官方 v0.6.4 发布包的前两个接口输出 `function`，后两个输出 `undefined`。候选版 0.7.0-rc.4 四项均输出 `function`。工作台和多助手通过安装包导入。四个单助手模板从 `KERNEL_DIR/bindings/node` 加载执行客户端。启用 `--durable` 时另从已安装的候选包加载会话上下文和模型故障处理功能。`npm run check:agent` 显示独立包版本时，仍需另查 Kernel 目录的内置版本。
- 从当前 main 自行构建的 Linux 归档与 v0.6.4 发布归档可能同名，内置客户端可能不同。使用新版引擎校验器时，保留配套的 `scripts/components.json` 与 `scripts/component-versions.mjs`。分目录保存，分别校验 SHA-256。将使用的源码提交、Linux 归档校验值、Node tgz 校验值和锁文件一同记录。复用 Ark 的版本时，以其锁文件及归档校验值为准。
- 升级时先让旧执行结束，用新组合跑回显、正常回答、取消和刷新恢复。回退时恢复上一套 worker、桥接目录、客户端与锁文件。已有任务先按[恢复流程](operations.md)对账。

[单 Agent 持久会话与记忆](single-agent.md)提供 SQLite 历史、断线恢复、分支和按版本修改偏好的接入示例。
