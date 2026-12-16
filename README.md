# agy-5h-active (`5h 配额激活`)

专为 **Google Antigravity** 打造的本地 MCP App + Sidecar 插件：自动监控 5 小时滚动配额窗口，当配额处于 **100% 未激活状态** 且当前 **没有活跃会话** 时，使用成本最低的 **`gemini-4-hydrogen-low`** 发送一次极短请求以提前锁定 5h 重置计时，记录本次激活的 Token 消耗并在完成后自动清理临时会话。

## 核心功能

- **自动监控 & 极低成本激活**
  - 后台 Sidecar 随 Antigravity 自动启动，定时查询本地 Language Server 的 `GetUserStatus` 与 `ConversationService`，无需打开面板或保持前台对话。
  - 默认监控 **Gemini 共享池**（Neon / Carbon / Hydrogen / Orchestrator），使用 **`gemini-4-hydrogen-low`**（Gemini 4 Hydrogen Low 推理档位）发送极短消息（`Reply with only: 1`），完成后自动删除临时会话。
  - 面板同时只读展示 **Claude 独立 5h 池**（Opus / Sonnet），并支持在设置中按需开启自动激活（默认关闭，模型 `claude-sonnet-5-5-low`）。
- **激活 Token 消耗审计**
  - 在清理临时会话之前自动读取本地 `transcript.jsonl`，记录每次激活的总 Token 消耗（输入 / 缓存读取 / 输出）与实际命中模型，便于核对真实开销。
- **5 重触发门禁与防循环保护**
  1. **总开关 & 配额池策略**：支持随时一键暂停或单独配置双池。
  2. **活跃时段**：默认 24 小时运行，可在设置中限制仅在自定义时段（支持跨午夜）自动触发。
  3. **冷却期 & 24h 上限**：单池触发后默认冷却 15 分钟，且 24 小时最多自动触发 6 次，彻底杜绝死循环。
  4. **100% 未激活双条件校验**：同时校验 `remainingFraction === 1` 与 `resetTime` 未锁定（距今 ≥ 4h55m 或仍在随时间前移）。
  5. **无活跃会话 + 闲置缓冲**：确认当前无 `RUN_STATE_RUNNING` / `RUN_STATE_CANCELLING` 会话，且最近会话更新距今 ≥ 2 分钟（可调 `0–60` 分钟）。
- **双入口交互面板 + 聊天工具**
  - 右侧辅助面板（`aux_pane`）与左侧全页仪表盘（`global`），自动适配深浅主题与窄边栏。
  - 提供聊天可调用工具：`open_5h_active`、`get_5h_status`、`configure_5h_active`、`trigger_5h_warmup`。

## 快速安装（无需构建）

仓库已包含编译好的零依赖单文件产物（`dist/server.cjs`、`dist/sidecar.cjs` 与 `dist/app.html`），只需本机已安装 Node.js（≥ 18），执行一条命令即可安装：

```bash
git clone https://github.com/kabarryo/agy-5h-active.git ~/.gemini/config/plugins/5h-active
```

> **首次启用说明**：插件包含后台监控 Sidecar（`sidecars/watcher/sidecar.json`），安装后请前往 Antigravity 的 **Customizations / Plugins** 页面开启 `5h-active` 及其后台监控服务。

启用后：
1. **后台自动运行**：无需打开插件页面，每次启动 Antigravity 都会自动在后台按设定周期监控与触发。
2. **右侧常驻面板**：点击对话右侧辅助面板顶部 **`+`** → **5h 配额激活**
3. **左侧全页视图**：在左侧导航栏点击 **5h 配额激活**

### 更新插件

```bash
cd ~/.gemini/config/plugins/5h-active && git pull
```

更新后在 Antigravity 的 **Customizations / Plugins** 页面重新开关一次 `5h-active` 即可加载最新版本。

### 卸载插件

```bash
rm -rf ~/.gemini/config/plugins/5h-active
```

## 从源码开发与构建

```bash
git clone https://github.com/kabarryo/agy-5h-active.git
cd agy-5h-active
npm install
npm run build
npm test
```

构建脚本 [`scripts/build.mjs`](scripts/build.mjs) 生成零运行时依赖的单文件产物：
- `dist/server.cjs`：独立 Node MCP Server（前端面板与聊天工具，兼容直连与 Sidecar 桥接双模式）
- `dist/sidecar.cjs`：独立后台监控 Sidecar 守护进程（连接本地 Language Server 执行定时轮询与自动激活）
- `dist/app.html`：内联 `@modelcontextprotocol/ext-apps` SDK 与样式的自包含 MCP App 前端

## License

[MIT](LICENSE)
