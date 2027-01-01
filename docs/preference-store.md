# 产品配置与个人偏好

Host SDK 0.8.2-rc.1 提供独立的 SQLite 偏好库，运行环境为 Node 24.9+。不改变 Rust worker、模型输入、任务表或事件日志。只保存小型 JSON 对象。不要存模型密钥、文件正文、提示词或工具授权。

## 服务端

```js
import { openPreferenceStore, createPreferenceHandler } from "@shiluyuan/agent-host";
import { createAgentDesign, resolveDesignLayers } from "@shiluyuan/agent-ui-kit/core";

// 在可信的应用入口注入认证、授权和组织策略。每次请求重新检查权限。
export function preferences(path, authenticate, policyFor) {
  const store = openPreferenceStore({
    path,
    validate(value, key) {
      try {
        createAgentDesign("workbench", value);
        return !resolveDesignLayers("workbench", { [key.scope]: value },
          policyFor(key.org)).ignored.length;
      } catch { return false; }
    }
  });
  const handle = createPreferenceHandler({
    store,
    async authorize(req, scope, action) {
      const ctx = await authenticate(req);
      if (!ctx || !ctx.allowed(scope, action)) return null;
      const id = {product: ctx.productId, agent: ctx.agentId,
        session: ctx.sessionId, user: ctx.userId}[scope];
      if (!id) return null;
      return {org: ctx.orgId, subject: JSON.stringify([ctx.productId, id])};
    }
  });
  return {handle, close: () => store.close()};
}
```

把 `handle(request)` 挂到同源路由，参数和返回值分别为 Web 标准 Request 与 Response。应用负责会话、CSRF、限流与组织策略。在路由层核验当前产品、Agent、会话、用户及写权限。标识来自认证上下文。跨用户共享 Agent 和会话时，应单独限制可写角色。示例将用户偏好限定到当前产品。若只在某个 Bot 中生效，请同时加入 agentId。切换身份后销毁原订阅和缓存。

## 同步与回滚

| 操作 | 请求 | 行为 |
| --- | --- | --- |
| 加载 | GET /preferences?scope=user | 初值为 revision 0 和空对象 |
| 检查变更 | GET，带 If-None-Match 值 `"3"` | 无变更返回 304 |
| 写整层 | PUT，application/json，If-Match 值 `"3"`，正文 `{"value":{"metrics":{"fontSizeBody":14}}}` | 版本匹配时事务提交 revision 4 |
| 恢复 | PUT，If-Match 值 `"4"`，正文 `{"rollback":1}` | 重新校验并追加 revision 5。目标 0 清空该层 |

四种 scope 为 product、agent、session、user。每个组织、scope 与 subject 有独立历史。写入必须有版本条件，缺失返回 428，冲突返回 412。冲突后重新读取并向用户展示本地和远端差异，不要盲写。单层内容最多 64 KiB。历史保存在同一个数据库，应用负责备份、清理和保留期限。一次事务仅影响一层。后台可以用 `store.read(key, revision)` 检查旧值。

本模块不依赖 UI Kit，示例用它校验前端配置。其他产品可注入自己的同步校验函数。组织锁在写入和最终合并时都要生效。事件隐藏不能替代读取权限。

## 验证

在仓库根目录运行 `node --test target/ts-runtime/test/preferences.test.mjs`。用两个数据库连接模拟并发写入，再关闭重开文件检查历史。跨包客户端验证见 UI Kit 的 `test/product-projections.mts`。
