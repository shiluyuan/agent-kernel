# 安装后运行第一个 Agent

当前源码请按 [0.6.4 三引擎升级与验收](engines-0.6.4.md) 安装和检查。下文的旧版本号只对应当时的发布归档或验收记录。

固定版本安装以 [GitHub Release v0.6.2](https://github.com/shiluyuan/agent-kernel/releases/tag/v0.6.2) 的归档为准。以下命令在空目录下载全部附件并校验 SHA-256。

```sh
gh release download v0.6.2 --repo shiluyuan/agent-kernel
sha256sum -c SHA256SUMS
```

准备 Linux 和 Node.js 24，在已校验的下载目录继续操作。以下命令适用于 x86_64 产物。在其他 Linux 架构上可从源码构建。

```sh
sha256sum -c agent-kernel-0.6.2-linux-x86_64.tar.gz.sha256
tar xzf agent-kernel-0.6.2-linux-x86_64.tar.gz
cd agent-kernel-0.6.2-linux-x86_64
./bin/agent-kernel --version
KERNEL_JOURNAL="$PWD/first-run.sqlite" node examples/quickstart.mjs
```

命令启动内置的本地回显示例、Rust worker 和 Node 宿主，在 SQLite 提交事件后确认。成功时输出 `Hello from Agent Kernel` 和含 `outcome: succeeded`、`cleanup: confirmed` 的终态。示例无需模型密钥。每次执行会创建独立的会话和执行 ID。first-run.sqlite 保留日志，可接着用 UI Kit 的示例渲染最后一轮。省略 KERNEL_JOURNAL 时临时日志随示例清理。

从源码开发时运行 `cargo build --release --locked`，再执行相同的 Node 命令。用 KERNEL_BIN 可以显式指定绝对或相对于当前目录的 worker 路径。

## 替换为真实引擎

使用 Codex 时，给运行宿主的系统账号配置已授权的 CLI 和工作目录。在下面的 kernel.json 中填写实际绝对路径。策略 default 默认采用只读 Codex 沙箱。

```json
{
  "workspaces": {"project": "/srv/my-app/workspace"},
  "policies": {"default": {"backends": ["codex"], "workspaces": ["project"], "capabilities": ["stream"]}},
  "backends": {"codex": {"command": "/usr/local/bin/codex", "args": ["app-server", "--listen", "stdio://"], "inheritEnv": ["HOME", "PATH", "CODEX_HOME"]}}
}
```

```sh
./bin/agent-kernel doctor --json --config kernel.json
node examples/run.mjs kernel.json codex "请用一句话介绍这个工作区"
```

如需指定模型，给宿主设置 KERNEL_MODEL。已配置的 CLI 从部署环境读取自己的凭据。doctor 展示程序路径的可执行状态，模型登录、工具可用性和会话恢复须通过实际运行验证。要接另一个 ACP 进程，参考[引擎注册与能力](external-apps.md)；DSH 和 Claude 的 SDK bridge 需要先执行 `npm ci --prefix bridges/sdk-node`。

## 接到业务服务

从解压目录执行 `npm pack ./bindings/node`，在宿主工程执行 `npm install /absolute/path/shiluyuan-agent-kernel-client-0.6.2.tgz`。业务服务导入 createKernelClient，为每次执行分配身份，把 commitEvent 绑定到数据库事务。前端只订阅宿主已经发布的事件。参见[宿主接口与持久化](integration.md)和[前端首次接入](https://github.com/shiluyuan/agent-ui-kit/blob/main/docs/first-run.md)。
