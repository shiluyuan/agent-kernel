# 在宿主中统一检查 Bot 能力

使用 `@shiluyuan/agent-host` 0.8.2-rc.1 和 `@shiluyuan/agent-kernel-client` 0.8.2-rc.1。宿主可以在主对话、侧栏和后台任务中复用同一套能力判断。既有 `createAgentHost` 应用可按需接入，默认行为保持不变。

## 先展示，再复核

1. 服务端根据登录身份校验 Bot、会话、工作区和模式，在允许展示的范围内构造能力列表。完全不可见的项目在这一步过滤。
2. 用 `resolveCapabilities` 计算报告。浏览器只接收 `scope`、`revision` 和公开的 `items`，提交时回传作用域、版本与选中的 `{ kind, id }`。
3. 执行前，服务端重新鉴权、读取当前策略与目录、重新计算报告，再调用 `requireCapabilities`。只有通过检查后，才把选项映射到可信的执行配置。后台任务在实际运行时也要复核。

下面的例子可以在安装了 Host SDK 的 Node.js 24.9+ 项目中运行。

```js
import { resolveCapabilities, requireCapabilities } from "@shiluyuan/agent-host";

const scope = { botId: "助理:1", conversationId: "项目/周报", mode: "chat" };
const runtime = { kind: "runtime", id: "local" };
const model = { kind: "model", id: "writer:中文/v2" };
const items = [
  { ...runtime, label: "本地服务" },
  { ...model, label: "Writer 中文", requires: [runtime], active: true },
];

const shown = resolveCapabilities({ scope, version: "policy-17", items });
const request = { scope, revision: shown.revision, selected: [model] };

// 在实际请求里，下面的权限与列表来自服务端的最新快照。
const fresh = resolveCapabilities({ scope, version: "policy-17", items });
requireCapabilities(fresh, request);
console.log(fresh.items.map(({ label, state }) => [label, state]));
```

如果运行环境停用，将第一项的 `issues` 设为 `[{ state: "disabled", code: "RUNTIME_OFF", message: "请先启用运行环境" }]` 再计算报告。运行环境变为 `disabled`，模型变为 `blocked`。旧请求会收到 `CAPABILITY_REVISION_MISMATCH`，刷新后仍选择该模型会收到 `CAPABILITY_NOT_READY`。

## 输入与结果

单条 `CapabilityInput` 的身份由 `kind` 和 `id` 共同确定。类别允许 `runtime`、`model`、`skill`、`tool`、`mcp`。ID 可以包含中文、冒号和斜杠，比较时区分大小写。底层服务可能另有命名限制，宿主负责映射。

| 字段 | 使用方式 |
| --- | --- |
| `scope` | `botId`、`conversationId` 为非空字符串，`mode` 为 `chat` 或 `task`。用户和租户权限由服务端单独校验 |
| `version` | 服务端传入非空字符串，例如策略版本、目录版本、账号权限版本的组合。更换同名资源或策略时更新 |
| `label`、`description` | 必填名称与可选说明，使用允许用户查看的文案 |
| `active` | 可选的当前选择或默认选择提示。即使为真仍需检查状态 |
| `issues` | 每项包含 `state`、`code` 和面向用户的 `message`。按 `blocked`、`disabled`、`unavailable` 的顺序确定优先级。没有问题时为 `ready` |
| `requires` | 所有依赖都必须可用。缺失、非就绪、循环分别产生 `DEPENDENCY_MISSING`、`DEPENDENCY_NOT_READY`、`DEPENDENCY_CYCLE`。依赖循环的下游也会被阻止 |

报告沿用输入的展示顺序。计算 `revision` 时按确定顺序排列能力、依赖与问题，重复引用和完全相同的问题会合并。作用域、服务端版本和所有公开决策一起生成 64 位十六进制 SHA-256 摘要。服务端版本本身不会写入报告。摘要用于识别过期选择，不能代替身份验证或防伪签名。

服务端仅投影上述公开字段。名称、说明、标识和问题文案仍须由宿主审核，避免把凭据、路径、请求内容或上游原始错误写进去。不要接受浏览器传入的报告、状态、可执行程序、策略或连接参数。

## 接入 Kernel 扩展目录

Node 客户端还提供 `createCapabilityRegistry`，将 Kernel 的 Runtime Catalog 和扩展目录合并成一个产品无关的清单。它只做读取和兼容性判断，不启动 Agent，也不执行工具。

```js
import { createCapabilityRegistry } from "@shiluyuan/agent-kernel-client";

const registry = createCapabilityRegistry(client);
const check = await registry.check({
  policyRef: "assistant",
  workspaceRef: "project",
  backend: "dsh",
  requiredCapabilities: ["stream", "mcp", "skills"],
  tools: ["find_note"],
  skills: ["review"],
  extensions: ["review"],
});
if (!check.ok) throw Error(check.errors.join(", "));
```

返回的 inventory 包含 Runtime、Tool、MCP Server、固定 Skill 和扩展 revision。产品可以先用它构造 Bundle 预览，再调用 `resolveAgentBundle` 和 Runtime Manager。执行前仍然需要重新鉴权，不能把 inventory 当成权限凭证。

下例假设已按[扩展说明](extensions.md)配置注册表。宿主通过授权后的 `client` 查询目录，`binding` 由服务端按当前身份构造，包含 `scope`、`policyVersion` 和 `query`。例如 `query` 可为 `{ policyRef: "assistant", workspaceRef: "project", backend: "dsh", botRef: "writer" }`。

```js
import {
  extensionCapabilities,
  requireCapabilities,
  resolveCapabilities,
} from "@shiluyuan/agent-host";

async function snapshot(client, binding) {
  const catalog = await client.listExtensions(binding.query);
  const report = resolveCapabilities({
    scope: binding.scope,
    version: JSON.stringify([binding.policyVersion, catalog.revision]),
    items: extensionCapabilities(catalog),
  });
  return { report, extensionRevision: catalog.revision };
}

// 展示接口只返回 (await snapshot(client, binding)).report。
// run 是宿主已验证的执行标识、输入和必需能力，binding 来自本次鉴权。
async function startSelected(client, binding, run, request) {
  const { report, extensionRevision } = await snapshot(client, binding);
  requireCapabilities(report, request);

  // 此例只列出注册表扩展。Kernel 要求每个扩展 ID 在同一目录内唯一。
  const selected = new Set(request.selected.map(({ id }) => id));
  const chosen = report.items.filter(({ id }) => selected.has(id));
  for (const item of chosen) {
    if (item.requires.some(({ id }) => !selected.has(id))) {
      throw Error("请同时选择所需工具的提供方");
    }
  }
  return client.start({
    ...run,
    ...binding.query,
    extensions: chosen.map(({ id }) => id),
    extensionRevision,
  });
}
```

`extensionCapabilities` 读取 `listExtensions` 摘要，以扩展 ID 作为显示名。它忽略提示词模板、原始说明、路由、错误详情和扩展定义。需要友好名称时，可在服务端按 ID 替换为审核过的文案。停用或当前不可用的扩展分别产生 `EXTENSION_DISABLED` 和 `EXTENSION_UNAVAILABLE`。

- 带 `botRef` 查询时，目录中的 `botDefaults` 决定各项 `active`。不存在的默认 ID 不会生成可执行项。需要清理失效绑定时，在可信管理端核对原始目录。
- Skill 的 `requiredTools` 使用业务工具名。转换器按扩展的 `tools` 查找提供方，一个 MCP 提供多项工具时只产生一条依赖。无法找到或有多个提供方时分别产生 `TOOL_PROVIDER_MISSING`、`TOOL_PROVIDER_AMBIGUOUS`。部署中固定的工具可能不在注册表中，宿主需要用自己的可信目录核对后构造依赖。
- `requireCapabilities` 检查选中项及其依赖链是否可用，不会自动勾选或下发依赖。上例要求显式选择提供方，避免静默增加工具权限。空数组表示本轮清空可选扩展，省略 `extensions` 则由 Kernel 解析 Bot 默认值。若产品要求必选模型等条件，宿主还需检查选择数量和类型。
- 将最新的数值型 `extensionRevision` 随执行请求传给 Kernel。若复核后注册表再次变化，Kernel 会拒绝过期版本。重新读取目录并让用户确认，不要绕过校验重试。

## 处理拒绝

`requireCapabilities` 成功时返回 `undefined`，失败时抛出带 `code` 的错误。所有错误均应中止当前执行。

| 错误码 | 应对方式 |
| --- | --- |
| `INVALID_CAPABILITIES` | 检查参数、状态和重复项。同一类别下的重复 ID 或重复选择会被拒绝 |
| `CAPABILITY_SCOPE_MISMATCH` | Bot、会话或模式不一致，重新读取当前作用域 |
| `CAPABILITY_REVISION_MISMATCH` | 目录或策略已变化，刷新并重新确认 |
| `CAPABILITY_NOT_FOUND` | 选择项不存在或对当前身份不可见，撤销旧选择 |
| `CAPABILITY_NOT_READY` | 查看最新报告中的 `issues`，先解决停用、策略限制或依赖问题 |

在 Kernel 仓库执行 `node --test target/ts-runtime/test/capabilities.test.mjs` 可验证投影、版本、守卫与两万项依赖链。设置 `KERNEL_BIN` 指向已构建的 worker，会额外通过真实注册表验证停用及旧选择拒绝。测试不调用外部模型。
