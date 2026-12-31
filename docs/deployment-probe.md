# 在部署节点验证 Codex 能力

在服务所使用的容器、账号和工作区挂载下，运行发行包附带的脚本。每次运行最多发起三个独立的真实模型任务，工具调用可能产生多次模型请求。默认的 doctor 和 catalog 不会发起推理。

```sh
KERNEL_LIVE_CONFIG=/etc/agent-kernel/kernel.json KERNEL_MODEL=your-model \
  node /opt/agent-kernel/target/ts-runtime/examples/probe-codex.mjs > codex-capabilities.json
```

脚本使用配置中的 default 策略、project 工作区和 codex 后端。源码运行时通过 KERNEL_BIN 指定已构建的 worker。聊天回显本轮随机值。宿主工具检查要求策略允许 callback-tools 并注册回调工具 lookup，其输入是字符串 word。脚本提供一次性测试回调，只有回调的结果包含要返回的随机值。原生编辑要求策略已允许 workspace-write 和 file-diffs，并安装 Git。测试在 project 挂载下创建临时 Git 工作树，对照实际文件、Git diff 和 Kernel 事件，检查原始检出保持干净，随后清理。模型和 CLI 的认证沿用部署配置。

stdout 是一个 schemaVersion 为 1 的 JSON 对象。宿主分别读取 checks.chat、checks.hostTool 和 checks.nativeEdit 的 status，只有 passed 表示本次验证成功。failed 带有固定的原因代码，not_tested 表示策略缺少前置条件。退出码 0 表示已执行的检查通过，1 表示至少一项失败，2 表示配置、初始化或清理失败。报告含 checkedAt、model、kernelVersion 和 runtimeVersion；无法确认的版本为 null。宿主应绑定部署节点、配置版本和报告，更新镜像、挂载或策略后重新验证。顶层 error 表示本次报告不完整。
