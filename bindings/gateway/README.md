# Agent Kernel Gateway

Rust 模型网关可以独立接入 Rust、Node.js 或支持标准输入输出的服务。三种入口共用同一份请求转换、流式解析、思考强度、工具续接和用量统计代码。无需 Ark 或 UI Kit。

## 从仓库构建 Node.js 包

在仓库根目录准备 Rust、wasm32-unknown-unknown 和 Node.js 22+，然后运行以下命令。

```sh
rustup target add wasm32-unknown-unknown
npm run build:gateway
node --test target/ts-runtime/bindings/gateway/test.mjs
npm pack ./bindings/gateway
```

在消费项目中用 `npm install /path/to/shiluyuan-agent-kernel-gateway-0.1.0.tgz` 安装。包内包含已编译的 Rust WebAssembly 模块，无外部导入。应用无需 Rust 工具链。浏览器表单只需从 `@shiluyuan/agent-kernel-gateway/levels` 导入 TypeScript 构建出的档位列表。网关实现源文件位于 `bindings/gateway/src/*.mts`，`dist/` 只保存编译发布产物。

## Node.js 示例

以下示例可以离线运行。上游只支持 Chat Completions，执行引擎使用 Responses 事件。

```js
import { createGateway, transport } from "@shiluyuan/agent-kernel-gateway";

const protocol = "chat-completions";
const wire = transport(protocol, "https://models.example");
const gateway = createGateway({
  protocol, model: "writer", effort: "low", maxTokens: 1024,
  officialOpenai: wire.officialOpenai,
});
const exchange = gateway.prepare({ model: "writer", stream: true, input: "你好" });
console.log(wire.path, exchange.payload.reasoning_effort);
try {
  const first = exchange.feed('data: {"choices":[{"index":0,"delta":{"content":"你好"}}]}\n\n');
  console.log(first.events);
  const last = exchange.feed('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  if (!last.completed) throw Error(last.failure ?? "Incomplete stream");
} finally {
  exchange.cancel();
}
```

每轮创建一个网关实例。宿主校验地址和工具权限后调用 `prepare(body, approvedTools, instructions, buffered)`。将 `exchange.payload` 发送到可信 API 基址下的 `wire.path`，按 `wire.auth` 在宿主注入凭据，并禁用自动跳转。密钥、会话标识和鉴权头无需传入内核。原生 Responses 透传其他请求选项，宿主应先校验来源和请求字段。

逐块传入 `Uint8Array`。每批先检查 `failure`，再处理 `events` 和 `receipt`。收到 `terminal` 立即释放 HTTP 流，不必等待连接关闭。仅在尚未终止且收到 EOF 时调用 `finish()`。以 `completed` 判断成功，`truncated` 表示触及输出上限。进度统计可直接使用 `outputBytes` 中的类别和 UTF-8 字节数，无需接触正文或工具参数。中断时调用 `cancel()`。同一实例可继续本轮工具交互，每次只允许一个进行中的请求。避免记录原始请求、私有推理块或工具输出。

| 协议 | 输入和输出 |
| --- | --- |
| responses | Responses 流式请求和事件。默认严格校验工具声明及参数事件关联 |
| chat-completions | Responses 请求转单候选文本及函数工具，返回 Responses 事件。保留本轮工具续接历史 |
| messages | Messages 请求含 messages 与 max_tokens。指定 thinkingMode 为 adaptive 或 budget。返回公开文本事件和单个待授权 tool，宿主执行后传回 tool_result |

宿主负责模型能力授权、HTTP 超时、重试、工具执行和账务落库。各次请求由内核按路由限制最大输出。上游未提供用量时不做估算。单次交给 WebAssembly 的数据至多 16 MiB，建议直接传入网络读取的原始小块。

## 其他语言

Rust 服务从 `agent_kernel::gateway` 导入 `Gateway`、`Route` 和 `Protocol`。通过 `Route::new` 创建路由，或用 `Route::from_resolved` 接入 `agent_kernel::model::resolve` 的结果。用 `Gateway::new(route)?` 创建实例，按顺序调用 `prepare`、`feed`、`finish` 或 `cancel`。其他语言可运行本仓库构建的 `agent-kernel gateway --stdio`，参见仓库的 `docs/gateway-stdio.md`。
