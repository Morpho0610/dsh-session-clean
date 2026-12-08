# dsh-session-clean

在 Web 面板左侧会话列表里直接删除会话（会话行「⋯」菜单 →「删除会话」），也可以在对话里粘贴 session id 让 agent 删。

## 功能

- **面板**：会话行「⋯」菜单新增「删除会话」，样式与相邻菜单项一致；确认框显示标题与不可恢复提示。
- **工具**：`session_clean`，`action: list` 列会话，`action: delete` 按 id 删除，`action: repair` 清理索引里指向已不存在会话的残留条目，三者都支持 `dryRun` 演练。

两条入口共用 Host 端同一个删除实现与同一组安全规则。

## 安装

```bash
# 从 GitHub 装进某个 profile（profile 名按需替换，Web 一般是 web）
dsh plugin --profile web add github:Morpho0610/dsh-session-clean
```

建议锁定提交，避免上游后续推送改变实际运行的代码：

```bash
dsh plugin --profile web add github:Morpho0610/dsh-session-clean#<commit-sha>
```

也可以放成本地目录：把仓库放到 `/opt/dsh-plugins/dsh-session-clean`（DSH 级插件放 `/opt`，不进 workspace），再在 **Plugins → Add plugin** 选这个目录，或由 agent 调用 `plugin_manager` 的 `install_bundle` 指向该绝对路径。

装完需要**刷新页面**，浏览器端模块才会加载；Host 侧工具 `session_clean` 立即可用。插件没有运行时依赖（不打包 playwright 之类），link 安装也不用 `npm install`。


## 兼容性

需要 DeepSeek Harness ≥ **0.2.2-rc.5**。已在 `package.json` 的 `engines.dsh` 声明，装到别的机器上时由 `plugin_manager` 自动校验，版本不满足会直接拦下，不必人工核对版本。
## 删除范围

会话目录（日志 + 锁文件）、投影缓存条目，以及 `storages/workspace.json` 索引里对它的引用（`sessionIds` / `archivedSessionIds` / `pinnedSessionIds`）；不动附件、工作区文件、其他会话。

索引清理是必需的：面板列表读的是 `workspace.json`，只删目录会留下点开就报错的幽灵行。

删索引要分两步，顺序不能反：

1. **先动实时注册表**（`workspaceRegistry.detachSession / unpinSession / unarchiveSession`）。运行中的 Host 把索引存在内存里、并会择机回写文件；只改文件的话，下一次回写就把 id 从内存原样恢复，幽灵行复活。走注册表 API 才会改到权威状态并持久化。
2. **再落盘兜底**（原子写：临时文件 + rename），覆盖 Host 没在运行的情况。

两步都是尽力而为，索引异常不影响已完成的数据删除。

## 修复历史残留

`action: repair` 从实时注册表里找出指向已不存在会话的 id（幽灵条目），逐个经注册表摘除并落盘：

```
session_clean(action="repair", dryRun=true)   # 先看有哪些
session_clean(action="repair")                # 再清
```

它跑在 Host 进程内，所以能改到内存中的权威状态——在面板删过的会话如果又被宿主回写回来，用这个清最稳。

## 巡检残留

```bash
node /opt/dsh-plugins/dsh-session-clean/scripts/audit.mjs          # 只报告
node /opt/dsh-plugins/dsh-session-clean/scripts/audit.mjs --fix    # 顺带清幽灵索引与孤儿缓存
```

对照「磁盘会话目录 / 投影缓存 / 工作区索引」三方，列出幽灵索引、野目录、孤儿缓存；`--fix` 只自动处理前两类中可确定归属的部分，野目录仍需人工确认。

注意：运行中的 Host 会按内存会话表重写投影缓存，孤儿缓存清掉后可能再现，属正常现象。

## 安全边界

本进程仍活跃的会话会先停掉运行中的回合、冲刷日志，再删文件（它在本进程的会话对象要到 Host 重启才释放，但不挡住删除）；
正在执行本次调用的会话、被其他进程写入的会话一律拒绝；路径形状不符合 `<home>/sessions/<project>/<id>/` 一律放弃。详见 [docs/DETAIL.md](docs/DETAIL.md)。

## 结构

| 文件 | 作用 |
| --- | --- |
| `index.js` | Host：工具 `session_clean`、`/api/dsh-session-clean/delete` RPC、删除实现 |
| `lib/workspace-index.mjs` | 索引摘除：实时注册表（`workspaceRegistry`）与落盘兜底，删除路径与巡检共用 |
| `scripts/audit.mjs` | 三方一致性巡检脚本，支持 `--fix` |
| `client.js` | 浏览器：行菜单项、`shell.overlay` 确认框 |
| `locale/` | 插件管理页文案（中/英） |
