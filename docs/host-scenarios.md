# 交互式工作台与多 Bot 应用

Loom 的用户可以在当前轮执行期间补充要求。Ark 的聊天 Bot 可以调用宿主工具创建后台任务，并继续回复用户。这两条路径要求宿主分别追踪一次模型执行、一次用户输入和一次业务操作。

## 当前轮追加输入

宿主保存执行标识、执行代次及原生 turn 标识。提交追加输入时还应附上稳定的客户端请求 ID。请求进入队列和引擎确认接收是两个独立状态。若当前轮已经结束，宿主应把真实结果返回给用户，由用户选择是否另开一轮。重试同一请求时保持内容和标识一致。

Codex 工作目录的写权限和可选择的技能由部署方配置。默认采用只读沙箱。UI 发送注册的技能名，内核根据服务端配置解析路径。宿主负责授权哪些用户可以调用相应部署。

## DSH 与宿主工具

宿主通过受信任的执行选项传入系统指令，通过工具清单提供名称、说明和输入模式。工具调用经内核回到宿主，宿主可用操作 ID 做幂等处理，再把成功或失败结果交还引擎。聊天文本增量和最终内容使用同一消息标识。任务创建、任务调度、机器人身份和会话历史均由宿主管理。

## 不打断当前轮的提示词插入

`run.inject` 用于把新的用户要求加入当前执行的模型上下文。它不会取消当前回合，也不会创建第二个回合。Kernel 先返回 `deferred`，随后由适配器把消息交给模型。Codex 使用原生 `turn/steer` 追加，DSH 在下一个模型步骤读取持久 inbox，Claude 通过同一 query 的 prompt 队列读取。相同 `clientRequestId` 与相同正文可以安全重试，正文不同会返回 `identity_conflict`。

模型适配器确认或执行结束时，Kernel 发布 `prompt.injection`，状态为 `accepted`、`applied`、`rejected` 或 `unconfirmed`。事件只携带请求标识和状态，不携带注入正文。DSH 或 Claude 的 `deferred` 只表示已经进入适配器队列，最终确认由模型流边界决定。

## 验收场景

* Ark 路径覆盖流式聊天、调用宿主工具、工具失败和会话恢复。工具回执可以关联原始调用。
* Loom 路径覆盖原生当前轮追加输入、重复请求、已关闭执行和按部署选择的技能。引擎实际回执决定输入的交付状态。
* 宿主分别持久化运行事实、公共事件以及业务操作结果。恢复订阅使用宿主游标，恢复引擎会话使用原生会话标识。

## 宿主 API

| 用法 | 配置与回执 |
| --- | --- |
| 首轮上下文 | `run.start.history` 接受最多 128 条 `{role, content, agentId?}`，角色支持 user 和 assistant。编码后的历史上限为 256 KiB。它作为本轮的用户上下文传入。原生续接单独使用 `nativeSessionId`。 |
| DSH | 策略允许 `system-prompt`、`stream`、`callback-tools`，请求在 `requiredCapabilities` 中声明所需能力。每个工具的名称、说明和输入模式注册在策略中。消息完成事件与已提交的原生流按 attempt 和序号关联。 |
| Codex 技能 | 策略允许 `skills`，并配置 `"skills":{"review":"/srv/skills/review/SKILL.md"}`。请求传 `"skills":["review"]`。部署使用专用技能安装目录，Codex 会扫描额外注册的技能根目录。 |
| Codex 工作区 | 按部署策略设置 `codexSandbox` 为 `read-only` 或 `workspace-write`。审批是独立能力。 |
| Codex 当前轮输入 | 策略允许 `steer`。从 `run.input_accepted` 读取 `nativeTurnId`。RPC 为 `run.steer(executionId, epoch, expectedTurnId, clientRequestId, input)`。 |
| 当前轮提示词插入 | 策略允许 `prompt-injection`。RPC 为 `run.inject(executionId, epoch, clientRequestId, input)`，返回 `deferred`，后续通过 `prompt.injection` 记录适配器状态。 |
| 后续 CLI | 注册 `acpAgents` 后使用 `acp-v1` 与 `agentRef` 连接。应用按本次协商结果展示功能。当前轮追加输入由实现该能力的后端提供。 |

```js
const {state} = await worker.steerAndWait(nativeTurnId, text, messageId);
if (state === "accepted") await inbox.markAccepted(messageId);
if (state === "rejected") await inbox.markFailed(messageId);
if (state === "unconfirmed") await inbox.markUnconfirmed(messageId);
```

`steer()` 返回入队结果或已有终态。`steerAndWait()` 等待宿主持久化 `input.receipt`，超过客户端等待时限可返回 `unconfirmed`。宿主继续消费迟到的真实回执，并使用相同 ID 与正文查询或重试。等待回执的调用应从控制器或工具回调发起，`commitEvent` 需要保持可处理后续事实。每次执行保留最多 256 个追加输入标识，原生连接丢失时，已经发出的请求记录为 `unconfirmed`。工作进程整体退出后由宿主保留最后一次持久化状态。

Loom 的控制器等待 `accepted` 后再把数据库记录转为已送达。原生 `rejected` 对应宿主的 `failed`。断线、超时和进程丢失对应 `unconfirmed`。`next` 由 Loom 的持久队列在下一轮领取。Ark 可以把每个聊天请求分配给独立执行，把 `host.tool.invoke` 交给当前 Bot 已获授权的工具，并在创建后台任务时保存原对话的接单卡。

## 在部署环境复验

仓库中的 `test/live-scenarios.mts` 会向部署配置的真实模型发起小额调用。准备 `project` 工作区和 `default` 策略，注册回调工具 `lookup`，入参是含字符串 `word` 的对象。DSH 和 Codex 都启用 `stream`、`system-prompt`、`callback-tools`，Codex 再启用 `steer`。

```sh
export KERNEL_LIVE_CONFIG=/srv/agent/kernel.json
export KERNEL_MODEL=gpt-5.6-luna
node target/ts-runtime/test/live-scenarios.mjs dsh
node target/ts-runtime/test/live-scenarios.mjs codex
```

测试在执行时生成回执和参考码，核对真实工具调用次数、原生确认、流与终稿的消息标识以及清理结果。模型凭据从部署环境注入。
