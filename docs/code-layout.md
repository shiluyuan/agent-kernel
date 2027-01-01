# 代码位置与兼容性边界

从 [布局清单](compat/source-layout.json) 查询原文件、建议目标和所属阶段。清单中的责任归属用于规划，实际源码仍以 Git 为准。Rust Kernel 的可编辑实现位于顶层 `src/`，TypeScript 运行时适配层位于 `bindings/*/src` 和 `bridges/*/src`。这些 TypeScript 源目录禁止重新引入手写 `.js`、`.mjs` 或 `.cjs`。npm 入口指向构建后的 `dist/`，其中的 `.mjs` 是 TypeScript 编译发布产物。测试、示例和构建工具使用 Node 运行，但源文件仍保持 TypeScript。新增 Rust Host、Pi 桥和托管 SDK 采用独立目录，Worker 不依赖 Host。

| 关注点 | 所在位置 | 约束 |
| --- | --- | --- |
| Worker v1 运行时 | [src](../src)、[server](../src/server)、[session](../src/session) | 进程生命周期、隔离、执行准入、事件排序和 ACK 窗口。默认构建保留原依赖 |
| Harness | [Adapter Registry](../src/harness)、[Codex Adapter](../src/harness/codex)、[ACP Adapter](../src/harness/acp)、[SDK Adapter](../src/harness_sdk)、[Pi 桥](../crates/agent-kernel-pi) | 实例登记、握手证据、协议转换和观察接口都通过 Adapter 边界。Pi 按 bridge-v1 单独部署 |
| Rust Host | [独立 crate](../crates/agent-kernel-host) | 独立锁文件。双向 Worker 客户端在 client，任务与订阅在 runtime，持久化在 store 和 receipts |
| 应用能力 | [definition](../crates/agent-kernel-host/src/definition)、[app](../crates/agent-kernel-host/src/app)、[delegation](../crates/agent-kernel-host/src/delegation) | 非受信清单与受信绑定分离。profile、capability 控制权限，hooks 控制回调 |
| 接入 | [本机服务](../crates/agent-kernel-host/src/service)、[HTTP](../crates/agent-kernel-host/src/http)、[TypeScript](../bindings/node/managed)、[Python](../bindings/python) | 客户端只负责通信、调用业务函数和显示结果。写入权在 Rust |
| 协议 | [contracts](contracts)、[样例](examples) | Worker v1、托管 Host v1、模型网关与外部引擎各自协商。修改托管协议后运行 scripts/generate-managed-types.py |
| 打包 | [Worker](../scripts/package-linux.sh)、[托管 Host](../scripts/package-managed.sh) | npm 入口直接指向各包的 `dist/` 构建输出，并保留 ./managed。独立托管包另有平台、组件清单和摘要 |

## 如何核对

从仓库根目录运行下列命令。基线检查需要两个历史提交在本地可读。检查脚本默认只读指定 Git 对象和仓库自带的基线数据。显式指定 --worktree 时读取工作区文件，不构建被检查的版本。

~~~sh
python3 scripts/check-layout.py --stage baseline
python3 scripts/check-layout.py --stage migration --ref HEAD
python3 scripts/check-layout.py --stage migration --worktree
python3 scripts/check-layout.py --find codex
node target/ts-runtime/scripts/generate-protocol.mjs --check
python3 scripts/generate-managed-types.py --check
~~~

基线提交为 5d3962e，清点 539 个路径。运行时文件与 24af9f4 再核对。迁移检查验证 TypeScript 源布局和 `dist/` exports，构建输出可以在提交后生成，不要求把编译产物加入 Git。L01、L02、L03 仅在对应目录移动完成后使用。它们逐阶段收紧路径检查，禁止同时出现同名模块与目录。要检查另一版本可指定 `--repo /path/to/checkout --ref commit`。使用 --worktree 可在提交之前核对修改和构建输出。实际加载和执行行为另由编译、真实导入和安装测试检查。

## 回滚

停收新任务并等待现有租约、子进程和业务回执排空，保留旧版可执行文件和配套 SDK。先做 SQLite 一致性备份，旧版需要回切时恢复其独立运行目录。新旧 Host 不同时写同一会话，不要用旧版跳过待对账的写入。新表不赋予旧写者权限。回滚后用原业务键先核对外部记录，确认后再放开写入。详情见[复核报告](compat/coverage.md)。
