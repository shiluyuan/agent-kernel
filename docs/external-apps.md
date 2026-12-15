# 外接 Agent 应用的公共接口

| 对照场景 | 运行时向宿主提供的接口 | 宿主提供的能力 |
| --- | --- | --- |
| Orca 桌面、手机和工作区 | 会话绑定和续接、当前轮输入回执、权限与问答、代码差异和命令输出 | 终端 PTY、远程连接、worktree 生命周期、逐行评审和 Git 平台授权 |
| AionUi / AionCore 多引擎 | 按策略查询可用后端、ACP 握手、已协商能力、系统指令、工具、结构化图文输入 | 账号配置、引擎安装、模型授权和会话目录 |
| OpenMausBot 的多 Bot 对话 | 独立 worker、Bot 上下文、工具回调、子执行观察、后台任务关联与会话重放 | Bot 名册、群聊权限、虚拟机、语音、第三方连接器及调度 |

比较依据包括 [Orca 的 Chat UI 文档](https://orca.dev/docs/agents/native-chat)、[AionUi 的 ACP 接入说明](https://github.com/iOfficeAI/AionUi/wiki/ACP-Setup)、[AionCore 的图像能力判断](https://github.com/iOfficeAI/AionCore/blob/503a87199eb978790ca77675b39c84b241535bf3/crates/aionui-ai-agent/src/capability/image_input.rs) 以及 [OpenMausBot 官网所列仓库的 Grok ACP 驱动](https://github.com/milind-soni/OpenMausBot/blob/f823428f138cd883b6c2ebfc37f21cc15642bce1/server/drivers/acp/grok.ts)。

同一 Agent 进程可由宿主通过 HTTP、SSE 或其他已授权传输服务多个终端。部署方注册引擎、工作区和安装目录。运行前查询目录用于选择后端，运行中的能力事件用于确定实际会话能执行哪些操作。图片由宿主读取并通过结构化输入提交，能发送图片与所选模型能识图需要分别核验。宿主可以选择发布代码差异和命令输出，并为每个会话控制可见范围。

有关用户自行注册、启停以及不同引擎共同使用宿主工具和 Skill 的路径，见[用户扩展](extensions.md)。

## 有原生协议的第三方引擎

ACP 引擎可以直接通过注册表接入。对于另有协议的 CLI，部署方可注册一个将其协议翻译为 Kernel NDJSON 的适配进程。适配器在配置中申明能力，且只能被允许该名称的宿主策略选用。接入时需验证原生绑定、输入回执、工具调用 ID 和关闭结果。

## 选择引擎与输入

`await client.catalog(policyRef, workspaceRef)` 返回引擎、注册名、可执行文件是否存在且可执行，以及策略允许的能力。目录查询不会启动进程。ACP 在握手后发出 `capabilities.updated`。图片通过 `promptCapabilities.image` 协商。设置 `requiredCapabilities` 后，能力缺失会在向原生 Agent 投递输入前返回失败。引擎账号、配额和所选模型的识图能力由实际请求验证。

```js
await client.start({
  executionId, epoch, runId, sessionId,
  backend: "acp-v1", agentRef: "reviewer", policyRef, workspaceRef,
  input: "结合图与选区，说明修改的理由。",
  model, modeId: "review", requiredCapabilities: ["image-input", "session-options"],
  attachments: [
    {kind: "text", label: "README 选区", text: selection},
    {kind: "image", mediaType: "image/png", data: authorizedPng.toString("base64")}
  ]
});
```

ACP v1 在绑定时根据原生会话可用的模式、模型或命令目录协商 `session-options`。恢复期间重放的旧正文和工具记录不计入新一轮。Kernel 保留绑定会话的配置更新，收到宿主持久化确认后才发送新输入。

每次最多 8 个输入块。图片支持 PNG、JPEG 和 WebP，所有图片的 base64 合计上限为 1 MiB。文件读取、资源授权和压缩由宿主完成。策略 `sessionModes` 列出可切换的 ACP 模式。Kernel 优先使用现代 `session/set_config_option`；兼容较旧的 `session/set_mode`。原生模型、模式和命令目录以 `run.options` 提供，未出现在该事件的字段保留上次值。模型和模式在本轮投递前确定。宿主收到命令选择意图后决定如何处理。

| 可复用能力 | 当前引擎路径 |
| --- | --- |
| 结构化图片 | Codex app-server、DSH、Claude SDK、声明支持图片的 ACP v1 Agent。ACP v2 实验适配器目前仅接受文本 |
| 代码差异 | Codex 的逐文件补丁和整轮补丁，ACP v1 的工具编辑前后文本 |
| 命令输出 | Codex 实时增量及最终完整输出，或受信任 bridge 显式上报。单条原生输出按 64 KiB 截断 |
| 当前轮追加、Skills | Codex 原生 turn 和宿主注册的 `SKILL.md` |
| 宿主业务工具 | Codex 和 DSH 的原生回调，具名 bridge 可实现相同握手。ACP 的外部工具可通过引擎支持且策略允许的 MCP 传输接入 |
| 应用操作 | PTY 输入、worktree 管理、远程授权、语音或虚拟机操作，可挂在宿主自己的工具和产物接口上 |

## 非 ACP 的自定义适配进程

下面是部署配置的片段。命名 bridge 的权限取适配器声明与宿主策略的交集。浏览器和运行请求只传 `agentRef`。

```json
{
  "bridgeAgents": {
    "desk": {
      "program": {"command": "/srv/agents/desk-adapter", "args": []},
      "capabilities": ["stream", "terminal-output", "callback-tools"]
    }
  },
  "policies": {
    "default": {
      "backends": ["bridge-v1"], "bridgeAgents": ["desk"], "workspaces": ["project"],
      "capabilities": ["stream", "terminal-output"]
    }
  }
}
```

协议使用按行 JSON。Kernel 发送 `prepare`，适配进程返回带版本 1 和原生会话 ID 的 `ready`。宿主提交会话绑定后，Kernel 发送 `run`，适配进程确认 `accepted`，再发送规范化的 `event` 和明确的 `end`。宿主工具通过 `ask` 与 `reply` 关联。注册适配器需由部署方信任。完整可执行的最小进程见[自定义 bridge 测试](https://github.com/shiluyuan/agent-kernel/blob/main/test/fixtures/custom-bridge.mjs)，实测范围见[发布记录](release.md)。

## 真实 worktree 编辑的验收标准

为测试创建独立的临时 Git 仓库和链接 worktree，只授权该 worktree。用已提交的文本作为基线，请引擎修改指定文件。分别核对文件字节、Git 差异、主工作区状态、运行终态与清理回执。用新的执行 ID 续接同一原生会话，验证第二轮可以读回第一轮的标识。界面展示的差异应与已写入的文件相符。测试记录区分原生文件工具和经宿主授权的文件工具，以及真实模型与可重复协议响应。
