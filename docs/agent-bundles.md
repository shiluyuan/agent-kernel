# Agent Bundle

Agent Bundle 是快速搭建 Agent 的声明式入口。它把稳定的运行时选择、工具/MCP/Skill 引用、会话资源、权限和事件偏好放在一个可校验的 manifest 中。每个产品仍然负责服务端身份、业务 callback 和可信 policy，Bundle 不保存凭据、命令、MCP URL 或本地路径。

## 最小示例

```js
import {
  previewAgentBundle,
  resolveAgentBundle,
} from "@shiluyuan/agent-kernel-client";

const bundle = {
  kind: "agent-kernel.agent-bundle",
  schemaVersion: "agent.bundle/v1",
  id: "mri-reviewer",
  version: "1.0.0",
  displayName: "MRI Reviewer",
  profile: {
    backend: "dsh",
    workspaceRef: "mri-project",
    policyRef: "analysis-readonly",
    requiredCapabilities: ["stream", "callback-tools", "skills"],
  },
  capabilities: {
    tools: [{ name: "read_volume", transport: "callback" }],
    skills: ["mri-review"],
    extensions: [],
  },
  resources: [
    { kind: "dataset", ref: "study-42", access: "read_only", revision: "dataset-7" },
  ],
};

const preview = previewAgentBundle(bundle, {
  availableBackends: ["dsh"],
  availableCapabilities: ["stream", "callback-tools", "skills"],
  availableTools: ["read_volume"],
  availableSkills: ["mri-review"],
});
if (!preview.valid) throw Error(preview.errors.join(", "));

const assembly = resolveAgentBundle(bundle, {
  ownerId: "mri:user-1",
  sessionId: "study:42",
  revision: "policy-3",
});
await manager.open({ profile: assembly.profile, commitEvent, invokeTool });
```

## 设计约束

- Bundle 只引用稳定的 backend、policy、tool、MCP、skill 和 resource ID。
- 运行时身份 `ownerId`、`sessionId` 和 revision 在服务端解析时注入。
- MCP server、callback 实现、Skill 文件路径和凭据继续由可信 policy/extension registry 管理。
- `previewAgentBundle` 只做兼容性报告，不启动进程，也不执行工具。
- `hashAgentBundle` 对规范化 JSON 计算确定性 SHA-256，适合审计、缓存和发布校验。
- `resources` 描述会话需要的仓库、数据集、文件或沙箱，资源权限与 Agent capability 分离。

这使 Ark、Loom 和 MRI Data Agent 可以共享同一份组装协议，只替换产品身份、业务 callback 和服务端 policy。
