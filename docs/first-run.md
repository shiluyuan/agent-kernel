# 从空目录运行第一个 Agent

准备 Linux、Node.js 24.9+ 和 npm。先用本地回显 Agent 验证进程通信与事件落盘，之后再接入模型。完成本页前两节不需要模型密钥。

## 1. 获取 Kernel

**选择下面一条路径**。以下命令在同一个 shell 中运行。`KERNEL_DIR` 指向示例、Node 客户端与引擎目录，`KERNEL_BIN` 单独指向 worker。本例使用同一版本的 worker 和客户端。

- 只需验证对话与过程计时，使用 Linux 归档自带的 0.8.2-rc.1 客户端即可。
- 需要在已有服务中使用独立安装包，参考[下载与核验](releases/v0.8.2-rc.1.md#下载与核验)。切换版本前先阅读[升级与回退](releases/v0.8.2-rc.1.md#升级与回退)。
- 需要修改 Rust 代码，选[从源码构建](#从源码构建)。

### 从 GitHub Release 下载

使用 GitHub CLI 在空目录下载 [v0.8.2-rc.1 全部附件](https://github.com/shiluyuan/agent-kernel/releases/tag/v0.8.2-rc.1)。校验清单包含 Linux 归档和两个 Node 安装包。

```sh
set -e
gh release download v0.8.2-rc.1 --repo shiluyuan/agent-kernel
sha256sum -c SHA256SUMS
export KERNEL_CLIENT_ARCHIVE="$PWD/shiluyuan-agent-kernel-client-0.8.2-rc.1.tgz"
sha256sum -c agent-kernel-0.8.2-rc.1-linux-x86_64.tar.gz.sha256
tar -xzf agent-kernel-0.8.2-rc.1-linux-x86_64.tar.gz
export KERNEL_DIR="$PWD/agent-kernel-0.8.2-rc.1-linux-x86_64"
export KERNEL_BIN="$KERNEL_DIR/bin/agent-kernel"
```

### 已有 Linux 归档

将 `agent-kernel-0.8.2-rc.1-linux-x86_64.tar.gz` 与同名的 `.sha256` 校验文件放在一个空目录中，在该目录运行以下命令。预编译文件适用于兼容的 Linux x86_64 环境。

```sh
unset KERNEL_CLIENT_ARCHIVE
sha256sum -c agent-kernel-0.8.2-rc.1-linux-x86_64.tar.gz.sha256 &&
  tar -xzf agent-kernel-0.8.2-rc.1-linux-x86_64.tar.gz
export KERNEL_DIR="$PWD/agent-kernel-0.8.2-rc.1-linux-x86_64"
export KERNEL_BIN="$KERNEL_DIR/bin/agent-kernel"
```

### 搭配源码客户端

先完成上面任一下载或解压路径，保留 `KERNEL_BIN`。在解压目录的上一级执行以下命令。已有 v0.8.2-rc.1 源码时，跳过克隆，将 `KERNEL_DIR` 改成源码仓库的绝对路径。

```sh
unset KERNEL_CLIENT_ARCHIVE
git clone --depth 1 --branch v0.8.2-rc.1 https://github.com/shiluyuan/agent-kernel.git
export KERNEL_DIR="$PWD/agent-kernel"
git -C "$KERNEL_DIR" rev-parse HEAD:bindings/node
node -p 'require(process.env.KERNEL_DIR + "/bindings/node/package.json").version'
"$KERNEL_BIN" --version
```

当前组合应分别输出客户端源码树、`0.8.2-rc.1` 和 `agent-kernel 0.8.2-rc.1`。如需精确复用现有项目，按项目记录的提交和归档校验值选择客户端。切换到源码目录后，`examples`、`bindings/node` 和 `bridges` 都取自源码。

### 从源码构建

需要 Git 和稳定版 Rust 工具链。下面构建 v0.8.2-rc.1 标签。构建当前开发版时把 `--branch v0.8.2-rc.1` 换为 `--branch main`。已有源码时跳过克隆，直接进入源码根目录并分别确认 `Cargo.toml` 和 `bindings/node/package.json` 的版本。

```sh
unset KERNEL_CLIENT_ARCHIVE
git clone --branch v0.8.2-rc.1 --depth 1 https://github.com/shiluyuan/agent-kernel.git
cd agent-kernel
cargo build --locked --release
if test -f scripts/build-policy.mts; then
  rustup target add wasm32-unknown-unknown
  node target/ts-runtime/scripts/build-policy.mjs
fi
export KERNEL_DIR="$PWD"
export KERNEL_BIN="$(realpath "${CARGO_TARGET_DIR:-target}/release/agent-kernel")"
```

要交给其他人安装，在源码根目录执行 `./scripts/package-linux.sh`。构建结果和校验文件位于 `target/packages/`。若使用没有 Git 元数据的源码快照，请先给 `SOURCE_DATE_EPOCH` 设置一个 Unix 秒数作为打包时间。

## 2. 运行并检查本地结果

```sh
"$KERNEL_BIN" --version
umask 077
export DEMO_DIR="$(mktemp -d)"
export KERNEL_JOURNAL="$DEMO_DIR/first-run.sqlite"
node "$KERNEL_DIR/target/ts-runtime/examples/quickstart.mjs"
```

预期看到版本、回显字符串以及最后的执行结果。

```text
agent-kernel 0.8.2-rc.1
Hello from Agent Kernel
{"outcome":"succeeded","cleanup":"confirmed"}
```

示例启动真实 worker，在临时工作区创建一个 `bridge-v1` 回显进程，通过 [Node 宿主](../examples/run.mts) 把事件提交到 SQLite。终态写到标准错误流，正文写到标准输出流。每次执行都有独立 ID。可以从命令行读回最近一次终态。

```sh
node --input-type=module <<'JS'
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(process.env.KERNEL_JOURNAL, { readOnly: true });
const { event } = db.prepare("SELECT event FROM events ORDER BY rowid DESC LIMIT 1").get();
console.log(JSON.parse(event).type);
db.close();
JS
```

预期输出 `run.closed`。想试多步骤任务可运行 `node "$KERNEL_DIR/target/ts-runtime/examples/workflow.mjs"`，确认输出中有 `"status":"succeeded"`。该示例使用另一份临时数据库，结束后自动清理。

## 安装 Node 客户端

客户端是服务端进程控制库。新建一个独立的应用目录，安装刚才校验过的客户端包。仅有 Linux 归档或源码时，以下脚本从所选版本打包后安装。

```sh
mkdir "$DEMO_DIR/host"
cd "$DEMO_DIR/host"
npm init -y
if [ -n "${KERNEL_CLIENT_ARCHIVE:-}" ]; then
  CLIENT_ARCHIVE=shiluyuan-agent-kernel-client-0.8.2-rc.1.tgz
  cp "$KERNEL_CLIENT_ARCHIVE" "$CLIENT_ARCHIVE"
else
  CLIENT_ARCHIVE="$(npm pack "$KERNEL_DIR/bindings/node" --ignore-scripts --silent)"
fi
sha256sum "$CLIENT_ARCHIVE"
npm install --ignore-scripts --no-audit --no-fund "./$CLIENT_ARCHIVE"
npm ls @shiluyuan/agent-kernel-client --depth=0
node --input-type=module -e 'import { createKernelClient } from "@shiluyuan/agent-kernel-client"; console.log(typeof createKernelClient)'
```

核对 `npm ls` 的版本和上一步选择一致，最后输出 `function` 表示客户端可导入。已有服务端项目时，将校验过的归档保存在该项目的固定目录，安装该相对路径并保留锁文件。把[完整宿主示例](../examples/run.mts)复制到独立应用，改用刚安装的包。下面还会在独立应用里写一份不需要凭据的本地测试配置。

```sh
unset KERNEL_MODEL KERNEL_RESUME
mkdir -p "$DEMO_DIR/workspace"
sed 's|\.\./bindings/node/dist/index\.mjs|@shiluyuan/agent-kernel-client|' \
  "$KERNEL_DIR/target/ts-runtime/examples/run.mjs" > run.mjs
node --input-type=module <<'JS'
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const program = {
  command: process.execPath,
  args: [join(process.env.KERNEL_DIR, "examples/echo-bridge.mts")]
};
const config = {
  workspaces: { project: join(process.env.DEMO_DIR, "workspace") },
  backends: {},
  policies: { default: {
    backends: ["bridge-v1"], workspaces: ["project"],
    bridgeAgents: ["echo"], capabilities: ["stream"]
  }},
  bridgeAgents: { echo: { program, capabilities: ["stream"] } }
};
writeFileSync("echo.json", JSON.stringify(config, null, 2), { mode: 0o600 });
JS
node run.mjs echo.json bridge-v1 "Hello from my app" echo
```

看到 `Hello from my app` 和确认清理的成功终态后，就可以把 `commitEvent` 接到实际数据库。以 `executionId`、`epoch`、`runtimeSequence` 组成幂等键。先提交事件与授权投影，再让回调返回。示例遇到审批默认拒绝，遇到需用户回答的问题会取消。交互产品由宿主实现审批、提问和权限校验，详见[接入流程](integration.md)。

## 启动配套界面

Kernel 可独立使用。把后端的已授权投影通过 SSE 或 HTTP 返回给你自己的界面，浏览器只需要处理消息、交互和执行状态。先使用前面创建的独立宿主验证对话，再按[运行时事件](runtime-events.md)映射 UI。不要把完整运行日志、进程配置或模型凭据发给浏览器。

已有 Agent UI Kit 访问权限时，复用本页导出的 `KERNEL_DIR` 和 `KERNEL_BIN`，按[工作台与文档侧栏](product-quickstart.md#启动两个界面)运行示例。没有 UI Kit 访问权限时，可以直接继续下一节。

## 配置真实引擎

在前面创建的 `$DEMO_DIR/host` 目录继续操作。只安装要使用的引擎。下面的安装命令需要访问 npm，只有最后发送问题时才可能产生模型费用。

在新部署目录中选用 `codex`、`claude` 或 `dsh`，然后用相同参数核对安装结果。

```sh
export ENGINE=codex
if test -f "$KERNEL_DIR/scripts/install-engines.mjs"; then
  node "$KERNEL_DIR/target/ts-runtime/scripts/install-engines.mjs" --engine "$ENGINE"
  node "$KERNEL_DIR/target/ts-runtime/scripts/verify-engines.mjs" --engine "$ENGINE"
elif test "$ENGINE" = codex; then
  npm ci --prefix "$KERNEL_DIR/bridges/codex-cli" --ignore-scripts
  "$KERNEL_DIR/bridges/codex-cli/node_modules/.bin/codex" --version
else
  npm ci --prefix "$KERNEL_DIR/bridges/sdk-node"
  node "$KERNEL_DIR/target/ts-runtime/scripts/verify-engines.mjs" --sdk-only
fi
```

当前源码及其 Linux 归档支持 Claude 与 DSH 分开安装。安装器在临时目录选取对应的直接依赖，通过 `npm ci` 按原锁文件安装，不改动项目清单和锁文件。若目标目录已有 `node_modules`，安装器拒绝覆盖。升级或从单 SDK 改为双 SDK 时，使用新部署目录。上面的后两个分支适用于没有新安装器的 v0.8.2-rc.1 归档，其中 Claude 和 DSH 仍一起安装。

新安装器与配套校验器都接受 `--sdk-only`（Claude 和 DSH）或 `--engine all`（三个引擎）。省略参数也会选择全部引擎。校验器核对所选引擎、Worker 和客户端的版本，不发起模型请求。源码构建需先导出前文的 `KERNEL_BIN`。

先用服务账号准备一个独立的空白工作区。沿用上一步的 `ENGINE`，示例只把选中的后端写入配置，凭据由运行环境注入。每个服务账号应有独立的可写配置目录。

```sh
cd "$DEMO_DIR/host"
mkdir -p "$DEMO_DIR/workspace"
node --input-type=module <<'JS'
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const { ENGINE: name, KERNEL_DIR: root, DEMO_DIR: demo } = process.env;
const bridge = {
  command: process.execPath,
  args: [join(root, "bridges/sdk-node/dist/bridge.mjs")]
};
const programs = {
  codex: {
    command: join(root, "bridges/codex-cli/node_modules/.bin/codex"),
    args: ["app-server", "--listen", "stdio://"],
    inheritEnv: ["HOME", "PATH", "CODEX_HOME"]
  },
  claude: {
    ...bridge,
    inheritEnv: ["HOME", "PATH", "CLAUDE_CONFIG_DIR", "ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY"]
  },
  dsh: {
    ...bridge,
    inheritEnv: ["HOME", "PATH", "DSH_HOME", "DSH_OPENAI_BASE_URL", "DSH_OPENAI_API_KEY"]
  }
};
if (!Object.hasOwn(programs, name)) throw Error("Select codex, claude or dsh");
const config = {
  workspaces: { project: join(demo, "workspace") },
  policies: { default: {
    backends: [name], workspaces: ["project"], capabilities: ["stream", "native-resume"]
  }},
  backends: { [name]: programs[name] }
};
writeFileSync("kernel.json", JSON.stringify(config, null, 2), { mode: 0o600 });
JS
"$KERNEL_BIN" doctor --json --config kernel.json
```

| 后端 | 运行前准备 |
| --- | --- |
| `codex` | 给服务账号配置已授权的 Codex CLI 和 `CODEX_HOME`。默认采用只读沙箱。使用其他 CLI 路径时，修改配置中的 `command` |
| `claude` | 使用允许 Messages 的服务，注入 `ANTHROPIC_API_KEY`，按需设置 `ANTHROPIC_BASE_URL`。使用令牌认证时按服务要求改成 `ANTHROPIC_AUTH_TOKEN` |
| `dsh` | 本例走 Responses。设置 `DSH_HOME`、带 API 前缀的 `DSH_OPENAI_BASE_URL`、`DSH_OPENAI_API_KEY` 和明确的 `KERNEL_MODEL`。使用 Messages 时改用[另一组环境变量](backends.md) |

确认使用账号、模型、工作区和费用范围后，将下方的模型名替换为实际可用的名称。

```sh
KERNEL_MODEL=your-model node run.mjs kernel.json "$ENGINE" "只回答 19 加 23 的结果"
```

## 常见问题

| 现象 | 检查方法 |
| --- | --- |
| 找不到二进制或模块 | 核对 `"$KERNEL_BIN" --version`、`node --version` 和绝对路径。客户端包不含 worker |
| `doctor` 返回 `installed_unverified` | 程序存在且可执行。继续运行一次授权的真实请求，核对输出、执行结果和清理状态 |
| `policy denies backend/workspace` | 让请求的 backend、workspaceRef 和 policyRef 与服务端允许的范围一致 |
| 文件修改失败 | 在实际账号和挂载条件下运行[部署探针](deployment-probe.md)。只开放已验证的能力，不要关闭沙箱 |
| 续接失败 | 核查账号、工作区、原生会话和引擎版本。仅在确认归属后使用 `KERNEL_RESUME`，跨引擎移交用[授权上下文](context.md) |

临时目录 `$DEMO_DIR` 含本例的宿主代码、运行日志和测试工作区。需要保留日志时请移入受控存储。更多示例见[模块目录](modules.md)和[0.6.4 三引擎复验记录](engines-0.6.4.md)。
