# 部署验收与跨进程恢复

在部署机使用已安装的 Kernel、原生 CLI 和专用模型账号。配置中的 `default` 策略必须允许 `project` 工作区、选定后端和 `stream` 能力。建议挂载空的只读目录，禁用额外工具、自动审批和扩展。启用恢复时还要允许 `native-resume`，并保证同一部署用户可跨进程访问原生会话存储。脚本不会修改部署配置或清理供应商原生历史。

以下命令使用真实部署配置，可能产生费用。源码运行时设 `KERNEL_BIN` 为已构建的 worker，安装包默认使用自带的二进制文件。将 `KERNEL_MODEL` 换成实际模型名，提前建好私有报告目录。

```sh
export KERNEL_LIVE_CONFIG=/secure/kernel.json
export KERNEL_MODEL=your-deployed-model
node target/ts-runtime/examples/verify-deployment.mjs --live --backend codex \
  --rounds 2 --concurrency 1 --duration-ms 120000 --resume \
  --report /private/probe.json
```

每次启动独立 worker，首轮只要求模型返回本次随机码。恢复轮关闭首个 worker 后，使用相同会话、新执行和原生会话 ID 发出只要求复述的提示，提示中不再包含随机码。脚本核对会话绑定、输入已接受、唯一的助手最终回答、确认过的 `run.closed` 成功终态、清理确认与 worker 关闭。回答仅忽略首尾空白。观察到审批、工具、委派或提问便停止。此测试覆盖正常关闭后的原生恢复，崩溃重放和宿主事件持久化需另行验证。

## 持续运行

```sh
node target/ts-runtime/examples/verify-deployment.mjs --live --backend dsh \
  --rounds 60 --concurrency 1 --interval-ms 60000 --duration-ms 5400000 \
  --report /private/soak.json
```

- 后端可选 `codex`、`dsh` 或 `claude`。必须明确指定 `--live` 或 `--fixture`。为避免误用，后者只接受专用的 `KERNEL_FIXTURE_CONFIG` 路径。模式记录操作者声明，脚本无法认证远端服务身份。真实验收还要核对部署路由和供应商调用记录。
- `--rounds` 必填，范围为 1 至 1000，包含恢复轮。启用 `--resume` 时必须为偶数。首个失败会取消并发工作并停止派发。脚本不重试。轮数限制的是 Kernel 启动请求，SDK 内部可能重试，实际费用上限应在网关或账号设置。
- `--concurrency` 默认为 1，最大 8，不能超过独立会话数。`--interval-ms` 默认为 0，每个并发通道在上一轮完成后等待该时长再运行下一轮，恢复轮也适用。
- `--duration-ms` 必填，范围为 1 至 86400000。全部轮次通过即提前结束，超时或收到 SIGINT、SIGTERM 时取消，进程清理可能超出时限。超时未完成的轮次计为失败。

## 结果与故障定位

退出码 0 表示所有指定轮次通过，1 表示运行或报告写入失败，2 表示参数或路径无效，未开始测试。报告使用独占创建，权限为 0600，不覆盖已有文件。正常结束或可控失败时，标准输出和指定文件包含相同 JSON。强制中止时可能留下空文件。验收时应同时检查退出码、模式和报告状态。

报告只包含固定分类、时间和计数，省略模型名、输入输出、错误原文、路径和原生标识。`attempted` 统计发起的启动请求，`cleanupConfirmed` 统计确认清理的终态，`resumed` 统计成功恢复轮次，`p95PassedMs` 包含成功轮次的启动与关闭时间。没有成功轮次时该值为 null。

| 首个失败类别 | 排查方向 |
| --- | --- |
| `identity`、`protocol` | 会话归属、持久化目录、输入回执 |
| `answer` | 回答精确性、历史恢复、额外提示 |
| `unexpected_action` | 工具配置、审批策略和模型行为 |
| `outcome`、`worker` | 本地受限日志中的认证、配额、能力和进程错误 |
| `cleanup`、`shutdown` | 进程组、关闭超时和清理确认 |
| `deadline`、`interrupted` | 超时预算、信号和未完成轮次 |

## 本地验证

安装仓库锁定的 SDK 依赖并构建 worker 后运行以下命令。测试使用真实 Rust worker、DSH SDK 与 CLI，模型端点固定为回环 HTTP，凭据为测试占位值。测试结果只能作为本地证据。

```sh
KERNEL_BIN="$PWD/target/release/agent-kernel" node --test target/ts-runtime/test/verify-deployment.test.mjs
```

### 复现本地多会话验证

在源码目录构建 release worker 并安装 SDK bridge 依赖后运行以下命令。设置 `KERNEL_FIXTURE_PAIRS` 可以验证 1 到 100 组会话，每组包括一次新建和一次跨 worker 续接。默认 1 组，多组时并发度为 2。另有错答、并发新建和超时用例。

```sh
KERNEL_BIN="$PWD/target/release/agent-kernel" KERNEL_FIXTURE_PAIRS=60 \
  node --test target/ts-runtime/test/verify-deployment.test.mjs
```

测试会自行创建回环服务和临时配置，检查每组随机码只出现在对应的会话中，且恢复提示不带原码。这里使用真实 worker 和 DSH SDK，模型回答由本机 HTTP 服务生成。远程网关延迟、计费与真实模型表现需另行验收。
