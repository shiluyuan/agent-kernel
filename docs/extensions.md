# 用户扩展的注册与启停

应用后端根据登录身份和 Bot 选择 policyRef、workspaceRef。可管理的策略在部署配置中设置 extensionRegistry，值为服务账号可写的绝对 JSON 文件路径。父目录须预先创建，位于受信任的本地文件系统。相同文件中的每个策略和工作区分别计版本。不同 Bot 需要不同授权时使用不同策略。

使用 Host SDK 的产品可按[能力检查与扩展接入](capability-center.md)调用 `extensionCapabilities`，将 `listExtensions` 的摘要映射为公开选项。启动前重新检查依赖，并将数值型 `extensionRevision` 交给 Kernel 复核。

扩展管理 RPC 只向可信宿主开放。应用负责核实当前用户有权管理该工作区，也须批准实际的 MCP 可执行程序、参数、网络目标、凭据和 Skill 文件。浏览器只读取目录摘要和提交选择。管理 RPC 不应直接代理到浏览器。工具的业务授权、计费和副作用去重在宿主执行。

| 操作 | 契约 |
| --- | --- |
| 查询 | extensions.list 接受作用域、backend 和可选 agentRef，返回 revision 和当前引擎下各扩展的 enabled、available、route 或 reason |
| 注册与编辑 | extensions.apply 的 put 接受受信任的定义。新增及内容变更后为停用状态，相同内容保留原状态 |
| 获取定义 | extensions.get 只供已授权的宿主管理服务读取完整定义以便编辑，可能含 MCP 凭据。面向用户的响应需由宿主脱敏 |
| 启用与停用 | setEnabled 修改持久配置。启用使其可供新运行显式选择；MCP 随选用它的运行启动或连接 |
| 删除 | remove 取消注册。并发修改必须提供 expectedRevision，过期修改返回 revision_conflict，应重新查询 |
| 在运行中使用 | run.start.extensions 是本轮选择的 ID 数组。Kernel 在启动时重新检查作用域、状态、依赖和后端能力。可带 extensionRevision，要求使用刚查询到的目录版本 |

停用确认后，随后选择该项的新运行会在启动 Agent 前失败。默认允许已接单的执行使用原快照完成。如果需要同时停止正在使用该扩展的执行，提交 setEnabled(false) 并带 stopActive: true。worker 会观察共享注册表里持久化的停用版本并取消整次运行。即使迅速重新启用，旧运行仍会结束。宿主通过 run.closed 的 cancelled、extension_stopped 和 cleanup 确认结果。同一工作区未选用此项的运行继续。业务服务需要实时撤销写权限时在每次调用处鉴权。已返回的工具结果和已进入会话历史的说明仍是会话的一部分。远程 MCP 服务由部署它的一方管理，关闭运行只结束本方连接。

业务工具只注册名称、描述及 JSON Schema，执行函数由宿主统一绑定 invokeTool。MCP 定义包含服务描述和经宿主核实的工具清单。Skill 可以声明 requiredTools 和是否可仅以说明文本使用。原生 Skill 交给后端加载；只有宿主显式标记 instructionsOnly 的单文件技能可在支持文本的其他后端作为本轮用户上下文使用。脚本、资源和依赖须分别验证。

## 一个 Bot 如何注册并使用扩展

为 Bot 配置的 policy 需允许目标 backend、工作区和相应 capabilities。下面的字段加入现有策略。注册表文件由首次写入创建。

```json
{"extensionRegistry":"/srv/agent/state/extensions.json","capabilities":["stream","mcp","approval","callback-tools","skills"]}
```

```js
const scope = {policyRef: "assistant", workspaceRef: "project"};
const query = {...scope, backend: "dsh"};
const {revision} = await client.listExtensions(query);
const {revision: saved} = await client.applyExtension(scope, revision, {
  op: "put",
  definition: {
    kind: "tool", id: "create_task", description: "Create a task for the current user",
    inputSchema: {type:"object",properties:{title:{type:"string"}},required:["title"],additionalProperties:false}
  }
});
const {revision: enabled} = await client.applyExtension(scope, saved, {
  op:"setEnabled", id:"create_task", enabled:true
});
await client.start({...runIdentity, ...query, input:"Create a review task",
  requiredCapabilities:[], extensions:["create_task"], extensionRevision:enabled});
await client.completion;
// 可以在另一个 worker 中停用。刷新后取最新版本，避免覆盖他人修改。
const current = await client.listExtensions(query);
await client.applyExtension(scope, current.revision, {op:"setEnabled", id:"create_task", enabled:false});
```

宿主在 createKernelClient 的 invokeTool 回调中按 req.tool 分派，校验租户、用户和参数，按 req.operationId 在业务事务内去重并返回 succeeded、failed、denied、cancelled 或 unknown。仅在业务系统确认取消时使用 cancelled。该回调与扩展定义分开，后端切换后仍使用同一个业务函数。管理注册表使用 Linux 本地文件锁、同目录原子替换和 fsync。registry_busy 可以短暂退避重试，revision_conflict 则应刷新。响应丢失后先查询当前状态。多台主机各用本地文件会得到独立目录。

MCP 和 Skill 使用相同的 put、setEnabled 与 remove 操作。以下为两种定义示例。MCP 清单须与授权的服务器导出一致，尤其是 ACP 将整个服务器交给对端时。MCP 目前管理工具调用。

```json
[
  {"kind":"mcp","id":"notes","description":"Read notes","server":{"type":"http","url":"https://mcp.example.org/notes"},"tools":[{"name":"find_note","description":"Find a note","inputSchema":{"type":"object","properties":{"query":{"type":"string"}},"required":["query"]}}]},
  {"kind":"skill","id":"review","description":"Review selected notes","path":"/srv/agent/skills/review/SKILL.md","instructionsOnly":true,"requiredTools":["find_note"]}
]
```

### 注册远程 MCP 服务时如何处理凭据

HTTP 和 SSE 的注册定义可携带普通请求头，例如 `X-Service`。Kernel 拒绝常见凭据头（含 `Authorization`、`Proxy-Authorization`、`Cookie`、`X-API-Key`、以 Token 或 Secret 结尾的名称）和常见认证方案的值。头名称忽略大小写，重复名称、无效名称和含换行的值也会拒绝。校验在保存前执行，失败时保留原定义、启用状态及版本号。

需要认证时，由宿主为授权目标配置固定的 `policy.mcpServers` 和对应的 `policy.tools`，并限制部署配置的读取权限。管理界面不应接受自定义凭据头、带密钥的 URL、命令参数或环境变量。注册表仍会按原值保存允许的字段，头检查无法识别任意业务字段中的秘密。已有定义不会自动改写，升级前请将含凭据的定义迁出注册表并轮换旧凭据。启动时会重新校验已注册项。

### 宿主工具结果

通过本轮 MCP 中继调用 `invokeTool` 时，成功返回的 JSON 对象在 MCP 2025-06-18 和 2025-11-25 上同时提供 `structuredContent` 和序列化文本。旧协议以及字符串、数组、数值等其他输出沿用文本形式。客户端提出未支持的协议版本时，中继返回自己支持的 2025-11-25 版本供客户端确认。

如果双份内容超过单帧 2 MiB，中继优先保留完整文本。文本仍超限时返回 JSON-RPC 错误 `-32603`，工具可能已执行，宿主应按业务幂等键核查结果。调用失败只传递固定的状态提示，宿主须在自己的受控日志中保留必要的诊断信息。成功输出仍会传给 Agent，由宿主在返回前完成授权与脱敏。

### 取消本轮中继中的工具调用

Claude 和 ACP v1 可通过本轮专用的 `mcp-host` 调用宿主工具。每条连接串行分发调用，等待宿主回复时仍可处理 `ping` 和取消通知。直接由引擎管理的外部 MCP 连接使用各自的生命周期和取消机制。

- 客户端用 `notifications/cancelled` 指定同一连接内的 `params.requestId`。排队中的请求会被移除。已发出的请求会停止等待，迟到的结果不会再转给客户端。其他连接即使使用相同 ID 也不受影响。断开连接会释放这条连接的待处理请求。
- 请求 ID 可用整数或不超过 512 字节的字符串，数字 `1` 与字符串 `"1"` 分别匹配。每条连接最多记录 8192 个工具请求 ID，取消后仍不可重复使用。每条连接同时执行 1 个回调，最多另有 8 个排队调用，排队参数合计最多 2 MiB。超出队列容量会收到 `-32000`，该请求不会交给宿主。
- 宿主协商 `tool-cancel` 后，中继对已经发出的回调尽力发送 `host.tool.cancelled`。Node SDK 将取消传递给对应 `invokeTool(request, signal)` 的 `AbortSignal`。宿主应把信号继续传给支持取消的下游。回调可能已经写入外部系统，结果未确认时按 `unknown` 处理，使用 `operationId` 或业务幂等键核对，禁止直接重试。详见[回调超时与迟到结果](tool-descriptors.md#回调超时与迟到结果)。

可用 `KERNEL_BIN="$PWD/target/release/agent-kernel" node --test target/ts-runtime/test/relay-cancellation.test.mjs` 验证。该测试使用本地 ACP 测试对端、真实 MCP 客户端、Rust 中继和 Node 回调，覆盖主动取消与连接中断，不调用模型。

### 选择 MCP 和 Skill

若选择 review，同时选中提供 find_note 的 notes。requiredTools 描述业务工具名称，目录返回的 tools 字段可用来查找对应扩展。目录只返回通过管理接口注册的条目。部署配置原有的固定 tools、mcpServers、skills 仍走原接口，名称受保护。

| 引擎 | 宿主函数 | 已注册 MCP 服务 | 选中的 Skill |
| --- | --- | --- | --- |
| Codex | 原生动态工具 | stdio、HTTP | 原生 Skill |
| DSH | 宿主回调 | bridge 的 MCP 客户端只向 DSH 暴露选中的工具 | 显式声明的单文件说明 |
| Claude Code | 本轮专用 MCP 转到 invokeTool，需要 approval、mcp 和 callback-tools 策略 | 受审批控制的 MCP | 显式声明的单文件说明 |
| ACP v1 | 本轮专用 stdio MCP 转到 invokeTool，需要 mcp 和 callback-tools 策略 | stdio；HTTP、SSE 还需对端握手支持 | 显式声明的单文件说明 |

### Skill 索引与按需读取

`extensions.list` 对 Skill 返回有限的 `skillIndex`，包含版本、字节数、可用 reference 和单次读取上限。它不会返回 Skill 路径和正文，适合先做能力预览和上下文预算。宿主确认用户已选择某个 Skill 后，再调用 `client.getSkill` 读取 `SKILL.md` 或 `references/` 下的单个文档。

```js
const catalog = await client.listExtensions({
  policyRef: "assistant",
  workspaceRef: "project",
  backend: "dsh",
});
const skill = catalog.items.find((item) => item.id === "review");
if (skill?.available && skill.skillIndex?.references.includes("references/preprocessing.md")) {
  const document = await client.getSkill({
    policyRef: "assistant",
    workspaceRef: "project",
    backend: "dsh",
    id: "review",
    reference: "references/preprocessing.md",
    revision: catalog.revision,
  });
  // document.content 是受大小限制的正文，响应不包含宿主路径。
}
```

读取会重新检查扩展启用状态、后端路由和 registry revision。只允许 `SKILL.md` 与 `references/` 下的规范文件，拒绝路径穿越、符号链接越界、空文件和超过 64 KiB 的正文。Skill 仍然只是 instructions，权限继续由 policy 和已选工具决定。

具名 bridge 按其声明能力参与选择。ACP v2 为实验性文本适配器。目录里的 available 表示按部署策略和本地定义可选择，远程服务健康、ACP 对端和模型是否会调用工具由实际运行确定。每个宿主工具中继只监听回环地址，使用本轮随机凭据。部署时为不同信任级别的程序隔离系统账号与凭据。注册表、Skill 和 MCP 运行环境应放在模型不可写的宿主管理目录中。

Codex 在新建原生 thread 时注册动态工具。使用原生 resume 时沿用该 thread 的动态工具集，变更工具集合时应新建 thread。Kernel 对实际宿主调用持续检查本轮选择。跨 worker 的 stopActive 依赖同一个注册表，默认每 400 毫秒检查文件变化。管理接口返回 revision 表示停用已持久化，各运行实际结束以 run.closed 为准。


宿主在用户明确选择“同时停止正在使用的任务”时可以提交以下变更。进行中的外部业务写入保留其真实结果，回滚由业务服务管理。

```js
await client.applyExtension(scope, revision, {
  op: "setEnabled", id: "create_task", enabled: false, stopActive: true
});
```

## 验证记录

注册、隔离、版本冲突、重启、停用及快速重新启用、按次选择、审批、Skill 依赖和真实 stdio MCP 服务由 test/extensions.test.mts 覆盖。Codex 和 DSH 还通过 gpt-5.6-luna 实测，同一次运行读回 Skill 和工具各自独立生成的标识。两个引擎都通过了外部 stdio MCP 验证。Claude 使用真实 SDK 和 CLI 搭配回环模型端点，ACP 测试对端使用独立 MCP 客户端。复测真实提供商时，给测试配置目标引擎和模型路由后运行以下命令。测试脚本只调整临时配置副本。

```sh
export KERNEL_LIVE_CONFIG=/srv/agent/test-config.json KERNEL_MODEL=gpt-5.6-luna
export KERNEL_BIN="$PWD/target/release/agent-kernel"
node target/ts-runtime/test/live-extensions.mjs codex mcp
node target/ts-runtime/test/live-extensions.mjs dsh mcp
```

这两条命令会调用真实模型。将最后一个参数换成 `tool` 可验收宿主回调。Codex 的 MCP 用例仅为临时注册的 `receipts.lookup` 申请一次审批。脚本校验审批次数、实际调用参数、独立随机回执和停用后的拒绝结果。正式宿主应按业务权限处理 `approval.requested`，不得照搬测试脚本中的自动确认。

operationId 标识这次回调。外部调用方断开后重新发起一项业务请求时可能生成新的调用 ID。创建任务、付款等业务需要跨次去重时，工具输入还应携带业务幂等键。活跃 worker 若无法读取注册表以确认停用状态，会以 interrupted 和 extension_registry_unavailable 收尾。

## 可选提示词模板

模板存放在工作区的扩展目录中。使用同一套 put、setEnabled、remove、expectedRevision 和 stopActive 操作。支持模板的宿主查询 `extensions.list` 时传 `includePrompts: true`。旧调用仍返回工具、MCP 和技能。浏览器收到参数名、描述、启用状态和版本，模板正文留在受信任的宿主。

```js
const definition = { kind: "prompt", id: "review_format", description: "设置评审输出语言",
  parts: ["请用", { parameter: "language" }, "输出评审结果。保留原文中的代码。"] };
const { revision } = await client.listExtensions({ ...query, includePrompts: true });
const saved = await client.applyExtension(scope, revision, { op: "put", definition });
const enabled = await client.applyExtension(scope, saved.revision, {
  op: "setEnabled", id: definition.id, enabled: true,
});
await client.start({ ...runIdentity, ...query, input: "评审选中的变更", requiredCapabilities: [],
  extensions: ["review_format"], extensionRevision: enabled.revision,
  promptValues: { review_format: { language: "中文" } } });
```

普通字符串逐字保留，参数段只替换一次。参数按模板 ID 隔离，所有声明的参数都需填写，未知参数会在启动前返回错误。多个模板按本次选择顺序添加到用户输入，原始问题随后发送。系统级说明沿用宿主的 systemPrompt，受后端 system-prompt 能力控制。应用可以用同一方式将界面选择的模板与工具、MCP 和技能一起交给 Kernel。

## 为每个 Bot 保存默认扩展（0.6.0）

宿主从已授权的 Bot 记录解析 `botRef`、策略和工作区。每个 Bot 可以引用同一目录中不同的有序 ID 组合。下面的设置跨 worker 和重启保存，空列表会移除该 Bot 的默认配置。注册表保留其余 Bot 的配置。

```js
const bot = { ...query, botRef: "reviewer" };
const catalog = await client.listExtensions({ ...bot, includePrompts: true });
await client.applyExtension(scope, catalog.revision, {
  op: "setBotDefaults", botRef: bot.botRef, extensions: ["notes", "review"]
});
const fresh = await client.listExtensions({ ...bot, includePrompts: true });
await client.start({ ...runIdentity, ...bot, input: "评审这次变更",
  requiredCapabilities: [], extensionRevision: fresh.revision });
```

带 botRef 查询返回 botDefaults。运行时省略 extensions 会从当前注册表快照继承默认值，显式数组整组替换，空数组仅清空本轮可选扩展。默认值只引用已注册且启用的 ID，具体引擎、工具依赖和模板参数在每次启动时校验。Bot 默认列表不保存模板参数、凭据或执行授权。已删除或停用的引用仍可在设置页发现并移除。重新注册并启用同名 ID 会再次使该引用生效，请为不同能力分配不同 ID。改变默认值仅影响后续运行。宿主在删除 Bot 时用空列表清理绑定，并在投递群聊或后台任务时解析对应 Bot 的身份。

## 在 Node 宿主中按授权调用本地只读 MCP

宿主已有工具注册表、按用户或 Bot 维护授权时，可以通过 Node 客户端将一个已批准的本地 MCP 导出包装成宿主工具。使用已安装依赖的 Kernel `bridges/sdk-node` 目录解析协议客户端。下面的程序路径、参数、工具名和字段来自部署者控制的清单，模型仅提供查询值。

```js
import { localMcpInputSchema, runReadOnlyMcp } from "@shiluyuan/agent-kernel-client";

const entry = {
  command: "/opt/example/bin/status-server",
  args: [],
  tool: "lookup",
  fields: { key: "string" },
  readOnly: true,
};
const sdkDirectory = "/opt/agent-kernel/bridges/sdk-node";
const inputSchema = localMcpInputSchema(entry.fields);
const probe = await runReadOnlyMcp(entry, { sdkDirectory });
const result = await runReadOnlyMcp(entry, {
  sdkDirectory,
  input: { key: "status" },
  signal: abortController.signal,
  authorize: async () => currentGrantStillValid(),
});
```

- 省略 `input` 时初始化并检查导出，返回 `{status:"ready"}`，不发出工具调用。无参数的实际调用需传 `input: {}`。每次新建 stdio 连接，检查导出与字段声明、显式只读标记并拒绝破坏性标记。工具列表最多 16 页，拒绝重复游标和同名导出。默认超时 10 秒，可用 `timeoutMs` 设置为 1 至 60000 毫秒。时限覆盖初始化、枚举、等待授权和工具调用。超时或取消后将关闭连接并清理临时目录，清理可能额外耗时。宿主授权回调本身仍需自行停止后台操作，迟到的许可不会触发调用。
- 最多声明 16 个必填标量，支持 `string`、`number`、`integer`、`boolean`，拒绝额外参数和隐式类型转换。字符串最多 2048 个 UTF-16 单元。成功返回 `{status:"succeeded", output}`。优先使用结构化结果，否则接受纯文本，JSON 编码后上限 64 KiB。拒绝含空字符、孤立代理码或非有限数值的结果。
- 宿主在启动子进程前验证授权，使用 `authorize` 在分发前复核授权版本，收到响应后再次检查。撤销时取消进行中的调用，丢弃迟到结果。输出应作为不可信数据处理，避免将命令、密钥或错误细节发送给模型。
- 只读声明是协议约定。程序拥有宿主操作系统账号的实际权限，临时工作目录和精简环境无法提供系统级隔离。仅使用经过审核、部署者拥有且模型无权改写的程序、依赖和配置。由部署方限制文件、网络和资源访问，并在工具实现中校验每次查询的业务权限。

### 常驻只读服务

Node 客户端 0.6.3 提供 `openReadOnlyMcp`，可复用一个已验证的 stdio 连接。宿主应按用户、会话和授权版本隔离连接，撤权或停用时立即关闭，并在返回数据之前再次复核授权。以下示例沿用上文的清单和 SDK 路径。

```js
import { openReadOnlyMcp } from "@shiluyuan/agent-kernel-client";

const local = await openReadOnlyMcp(entry, { sdkDirectory });
try {
  const names = await local.listTools();
  const response = await local.call(
    { key: "status" },
    { authorize: async () => currentGrantStillValid() },
  );
} finally {
  await local.close();
}
```

启动时验证协议、导出、字段与只读标记。`listTools()` 重新查询并只返回获准的导出名，`call()` 每次分发前重新检查工具声明和授权。设置 `timeoutMs` 可分别限制启动及之后的每次操作。启动参数中的 `signal` 仅控制启动，如需取消单次调用，向 `call` 或 `listTools` 传入该次操作的信号。子进程退出后 `connected` 变为 `false`，不会自动重连或重试。
