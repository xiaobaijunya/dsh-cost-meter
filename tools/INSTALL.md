# 安装 / 验收 / 回滚

本插件有两种安装方式，二选一，不要同时用（同一 `id` 会插两次）：

1. **bundle 安装（推荐）**：`dsh plugin --profile <profile> add github:xiaobaijunya/dsh-cost-meter`，
   或等插件市场上架后从市场一键安装。插件自带的 `cordis.patch.yml` 会被 bundle 层自动应用。
2. **手动 profile patch（热加载）**：适合已经拿到本仓库源码、想立刻在本机启用的情况。

> 官方 DSH 桌面端自己管理保留的 `desktop` profile，请在应用内 **Plugins** 页安装，
> 不要用 CLI 改桌面 profile；手动 patch 方式同样适用于桌面端（改
> `~/.dsh/profiles/desktop/cordis.patch.yml` 后等 HMR 热加载）。

## 手动安装（热加载）

1. 备份 profile patch：

   ```sh
   cp "$DSH_HOME/profiles/<profile>/cordis.patch.yml" \
      "$DSH_HOME/profiles/<profile>/cordis.patch.yml.bak-$(date +%s)"
   ```

2. 在 patch 文件末尾追加 `tools/profile-patch.snippet.yml` 里的 `- insert:` 块，
   把 `<path-to-repo>` 换成本仓库源码目录的绝对路径（Windows 例：
   `'F:/coding/dsh-cost-meter/lib/index.js'`）。

3. 保存后等 2~5 秒；DSH 的 HMR 会热加载新条目。

4. 打开 Web GUI，底边栏的用量 pill 应变成 `<tokens> tok · ¥<金额>`；点开它可以看到
   「用量与费用」弹窗（含子智能体费用区块）。

## 验收

- **Host 侧**：`$DSH_HOME/.dsh-cost-meter-status.json` 出现，且
  `host` / `projectionRegistered` / `clientEntryInGraph` 为 true。
- **Client 侧**：同一文件里 `clientActive` / `pillMounted` 为 true，
  `clients` 里有 `usage-pill-mounted`（通常还有 `subagents-fetched`）。
- **HTTP**：`curl http://127.0.0.1:2835/dsh-cost-meter/status` 返回 200 JSON
  （未安装时是 404）。子智能体聚合：`curl 'http://127.0.0.1:2835/dsh-cost-meter/subagents?sessionId=<id>'`。
- **测试**：仓库根目录 `node tests/host/run-all.mjs` 与 `node tests/client/harness.mjs` 全绿。

## 回滚 / 卸载

- 手动安装：删除 patch 文件末尾的 `- insert:` 块并保存；数秒后插件卸载
  （host 路由与投影随 fiber 注销，client bundle 从 boot graph 移除）。
- bundle 安装：`dsh plugin --profile <profile> remove dsh-cost-meter`（或从市场/Plugins 页卸载）。
- 如果 patch 写坏导致 Web GUI 启动失败：把备份覆盖回去，重启 DSH；
  官方桌面端可用 `sanitizeProfile` 路径恢复（应用自身会在启动失败时处理）。

## HMR 边界

- `cordis.patch.yml`（profile + home 层）与 `profiles/<profile>/package.json` 会被 dsh-hmr 监听，
  文本编辑即可热生效。
- **模块源码不会热加载**：改 `lib/*.js` 后需要重启 DSH，或复制到新目录/新路径并改 patch 里的
  `name`（同 URL 的 ESM 模块会被缓存）。改 `client/client.js` 同理，client bundle 的 revision
  只在重新扫描（新路径 / 重启）时更新。
- 热加载失败只会 logger.warn 并保留已运行的行；配置层错误不会把整个宿主打挂。

## 排障

| 现象 | 检查 |
|---|---|
| pill 没变化 | 状态文件是否存在、`clientActive` 是否 true；GUI 是否需要刷新页面（client bundle 更新时） |
| 金额为 0 / 缺数据 | 该会话是否有 provider usage 事件；`clientEntryInGraph` 是否 true |
| 子智能体空白 | 子会话日志是否仍在 `$DSH_HOME/sessions`；`/dsh-cost-meter/subagents?sessionId=...` 是否 200 |
| 启动失败 | 回滚 patch 备份；检查 YAML 缩进与路径引号 |
