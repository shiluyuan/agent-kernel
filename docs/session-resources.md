# Session Resource Manager

Session Resource Manager 为每个会话创建不可变资源快照。资源使用逻辑引用，不把宿主机绝对路径、URL 或凭据放进浏览器请求和 RuntimeProfile。产品适配器负责在可信服务端把资源引用解析成实际工作区、仓库、文件或数据集。

```js
import { createSessionResourceManager } from "@shiluyuan/agent-kernel-client";

const resources = createSessionResourceManager({
  resources: [
    { kind: "dataset", ref: "study-42", access: "read_only", revision: "dataset-7" },
  ],
});

const session = resources.openSession("mri:conversation-1");
const next = resources.update(
  [{ kind: "dataset", ref: "study-43", access: "read_only", revision: "dataset-8" }],
  { expectedRevision: session.revision, applyOnNextSession: true },
);

// session 仍然绑定 study-42。新会话才读取 study-43。
const nextSession = resources.openSession("mri:conversation-2");
resources.closeSession("mri:conversation-1");
resources.close();
```

支持的资源类型包括 `workspace`、`repository`、`file`、`dataset` 和 `sandbox`。访问模式为 `read_only` 或 `read_write`，默认是 `read_only`。每次更新都会产生新的 revision 和 snapshot hash，并使用 expected revision 防止并发覆盖。

资源引用必须是逻辑 ID。Manager 拒绝绝对路径、路径穿越、文件 URL、HTTP URL、控制字符以及明显的凭据字符串。实际路径、仓库 checkout、挂载目录和业务权限由产品的可信 resource adapter 决定。
