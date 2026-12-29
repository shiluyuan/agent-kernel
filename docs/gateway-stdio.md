# 通过标准输入输出使用模型网关

Python、Go 等宿主可以启动 `agent-kernel gateway --stdio` 调用 Rust 网关。无需 `--config`。网关负责转换请求、解析 SSE、检查工具声明和汇总用量。宿主负责网络请求、密钥、工具授权与执行。请勿将密钥写入命令或记录完整请求体。

每个进程服务一个用户的一轮对话，允许在这一轮内多次交换工具结果。宿主按顺序发送 UTF-8 JSON，每行一条命令，以 LF 结束。每条命令收到一行立即刷新的 JSON。输入和输出各限制为每行 16 MiB，含换行符。关闭 stdin 结束进程。

## Python 示例

把已编译的 `agent-kernel` 放入 PATH。下面用两段本地 SSE 数据演示调用，无需访问模型服务。

```python
import base64
import json
import subprocess

with subprocess.Popen(["agent-kernel", "gateway", "--stdio"],
                      stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                      text=True, encoding="utf-8") as process:
    def call(op, **args):
        print(json.dumps(dict(op=op, **args)), file=process.stdin, flush=True)
        reply = json.loads(process.stdout.readline())
        if not reply["ok"]:
            raise RuntimeError(reply["error"])
        return reply["result"]

    call("open", route=dict(protocol="responses", model="demo", maxTokens=512))
    request = call("prepare", body=dict(model="demo", stream=True, input="你好"))
    chunks = [
        'data: {"type":"response.output_text.delta","delta":"你好"}\n\n'.encode(),
        b'data: {"type":"response.completed","response":{"id":"r"}}\n\n',
    ]
    for chunk in chunks:
        batch = call("feed", base64=base64.b64encode(chunk).decode("ascii"))
        if batch["failure"]:
            raise RuntimeError(batch["failure"])
        for event in batch["events"]:
            print(event)
        if batch["terminal"]:
            break
    else:
        batch = call("finish")
    if not batch["completed"]:
        raise RuntimeError(batch["failure"] or "incomplete")
```

## 命令约定

成功返回 `{"ok":true,"result":...}`。用 `op` 指定下列命令。

| 命令 | 参数和返回值 |
| --- | --- |
| `open` | 仅允许成功打开一次。必填 `route`，包含 `model`、`maxTokens` 和 `protocol`，协议可选 `responses`、`chat-completions` 或 `messages`。可选 `effort`、`thinkingMode`、`officialOpenai`、`strictTools`（默认开启）、`allowDone`（默认关闭）。成功返回 `true`。 |
| `prepare` | 必填 `body`，模型须匹配路由，`stream` 须为 `true`。前两种协议传 Responses 请求，Messages 传包含 `messages` 和 `max_tokens` 的请求。可选宿主授权的 `tools` 数组、`instructions` 字符串和 `buffered` 布尔值。返回供宿主转发的请求体。 |
| `feed` | `base64` 为一段原始 SSE 字节的标准 Base64 编码。允许在任意字节拆分，每段独立编码并按需补齐 `=`。返回当前批次。 |
| `finish` | 仅在上游已到 EOF 且未收到终止批次时调用，返回最后一批。 |
| `cancel` | 放弃进行中的交换，返回 `true`。宿主同时关闭对应的 HTTP 请求。 |

收到 `terminal: true` 后立即停止读取上游，或在主动取消后开始下一次 `prepare`。同一时刻只能有一次交换。批次包含 `events`、`accepted`、`terminal`、`completed`、`truncated`、`receipt`、`tool`、`outputBytes` 和 `failure`。`outputBytes` 按顺序列出正文或工具参数增量的 UTF-8 字节数，例如 `[["text",3],["tool",2]]`，不包含内部推理。先检查 `failure`，再消费事件。上游失败和流解析错误记录在批次中，命令本身仍可返回 `ok: true`。终止后检查 `completed` 判断是否完整结束。`events` 中的 `null` 表示兼容标记 `[DONE]`。

命令错误返回 `{"ok":false,"error":"INVALID_STATE"}` 等固定错误码。无效命令、路由、请求、Base64、时序错误和超长行均不推进交换。丢弃超长行后可继续发送下一行。EOF 前未换行的命令返回 `TRUNCATED_COMMAND`。若输出超限，网关只返回 `REPLY_TOO_LARGE` 后关闭进程，避免继续使用宿主未收到的历史。
