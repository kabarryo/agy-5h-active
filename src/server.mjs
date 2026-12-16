import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { mergeConfig } from './config.mjs';
import { LsClient } from './lsClient.mjs';
import { MonitorEngine } from './monitorEngine.mjs';
import { SidecarBridge } from './sidecarBridge.mjs';
import { StateStore } from './stateStore.mjs';

const APP_URI = 'ui://5h-active/app.html';
const VERSION = '0.1.0';

function parseArg(prefix, fallback = '') {
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith(prefix)) {
      return arg.slice(prefix.length);
    }
  }
  return fallback;
}

function resolveDataDir() {
  const fromFlag = parseArg('--data_dir=') || parseArg('--data-dir=');
  if (fromFlag) return resolve(fromFlag);
  if (process.env.PLUGIN_DATA) return resolve(process.env.PLUGIN_DATA);
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', '5h-active');
}

function resolveAppHtmlPath() {
  if (process.env.FIVEH_APP_HTML) {
    return resolve(process.env.FIVEH_APP_HTML);
  }
  const baseDir =
    typeof __dirname === 'string'
      ? __dirname
      : dirname(resolve(process.argv[1] || process.cwd()));
  const candidates = [
    join(baseDir, 'app.html'),
    join(baseDir, '..', 'dist', 'app.html'),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return candidates[0];
}

function formatPct(frac) {
  if (typeof frac !== 'number' || !Number.isFinite(frac)) return 'N/A';
  return `${(frac * 100).toFixed(1).replace(/\.0$/, '')}%`;
}

function formatDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return 'N/A';
  const totalSec = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function formatSnapshotSummary(snapshot) {
  const lines = [];
  const statusLabel = !snapshot.connection.ready
    ? '等待后台 Sidecar 启动'
    : snapshot.config.enabled
      ? '监控运行中'
      : '已暂停';
  lines.push(`5h 配额激活状态：${statusLabel}`);

  if (snapshot.connection.error) {
    lines.push(`提示：${snapshot.connection.error}`);
  }

  for (const poolId of ['gemini', 'claude']) {
    const pool = snapshot.pools?.[poolId];
    const evalInfo = snapshot.evaluations?.[poolId];
    const autoText = snapshot.config.pools?.[poolId]?.autoActivate ? '自动激活开' : '仅展示';
    if (pool?.available) {
      const countdown = evalInfo?.msUntilReset != null ? formatDuration(evalInfo.msUntilReset) : 'N/A';
      lines.push(
        `- ${pool.label} (${autoText}): 剩余 ${formatPct(pool.remainingFraction)}，距重置 ${countdown}，状态 ${evalInfo?.state || 'UNKNOWN'}`,
      );
    } else {
      lines.push(`- ${pool?.label || poolId} (${autoText}): 暂无配额数据`);
    }
  }

  if (snapshot.conversations) {
    const c = snapshot.conversations;
    lines.push(
      `活跃会话：运行中 ${c.runningCount} 个，${c.isIdle ? '当前空闲可触发' : '等待空闲/缓冲'}`,
    );
  }

  if (snapshot.history?.length > 0) {
    const last = snapshot.history[0];
    lines.push(
      `最近记录：${last.timestamp} [${last.pool}/${last.model}] ${last.triggerType} -> ${last.status} (清理: ${last.cleanupStatus})`,
    );
  }

  return lines.join('\n');
}

function createController({ stateStore, lsClient, bridge }) {
  const directMode = lsClient.getConnectionInfo().ready;

  if (directMode) {
    const engine = new MonitorEngine({ lsClient, stateStore });
    engine.start();
    return {
      mode: 'direct',
      getSnapshot: () => engine.getSnapshot(),
      refreshNow: () => engine.pollNow({ allowAutoTrigger: false }),
      updateConfig: async (patch) => engine.updateConfig(patch),
      triggerManual: (pool, opts) => engine.triggerManual(pool, opts),
      clearHistory: async () => engine.clearHistory(),
      stop: () => engine.stop(),
    };
  }

  // Sidecar-bridged mode: MCP Server serves UI/tools while Plugin Sidecar talks to Language Server
  const buildFallbackSnapshot = () => {
    const config = stateStore.loadConfig();
    const history = stateStore.readHistory(50);
    const workerAlive = bridge.isWorkerAlive();
    const cached = bridge.readSnapshot();

    if (cached && workerAlive) {
      return {
        ...cached,
        config,
        history,
      };
    }

    return {
      generatedAt: new Date().toISOString(),
      connection: {
        ready: false,
        address: null,
        error:
          '后台监控 Sidecar (5h-active/watcher) 尚未运行。请在 Antigravity 的 Plugins / Customizations 页面启用 5h-active 插件及其后台监控服务。',
      },
      monitor: {
        running: false,
        isPolling: false,
        isTriggering: false,
        triggeringPool: null,
        lastPollAt: cached?.monitor?.lastPollAt || null,
        nextPollAt: null,
        pendingCleanupCount: 0,
      },
      plan: cached?.plan || null,
      pools: cached?.pools || {
        gemini: { id: 'gemini', label: 'Gemini 池', available: false, remainingFraction: null, resetTime: null, models: [] },
        claude: { id: 'claude', label: 'Claude 池', available: false, remainingFraction: null, resetTime: null, models: [] },
      },
      conversations: cached?.conversations || null,
      evaluations: cached?.evaluations || { gemini: null, claude: null },
      config,
      history,
    };
  };

  return {
    mode: 'sidecar',
    getSnapshot: () => buildFallbackSnapshot(),
    refreshNow: async () => {
      if (!bridge.isWorkerAlive()) return buildFallbackSnapshot();
      try {
        return await bridge.sendCommand('refresh', {}, 15_000);
      } catch {
        return buildFallbackSnapshot();
      }
    },
    updateConfig: async (patch) => {
      const updated = stateStore.saveConfig(mergeConfig(stateStore.loadConfig(), patch));
      if (bridge.isWorkerAlive()) {
        try {
          return await bridge.sendCommand('update_config', patch, 10_000);
        } catch {
          // fall through to local snapshot with updated config
        }
      }
      return { ...buildFallbackSnapshot(), config: updated };
    },
    triggerManual: async (pool, opts = {}) => {
      if (!bridge.isWorkerAlive()) {
        throw new Error('后台监控 Sidecar 未运行，请先在 Plugins 页面启用 5h-active 后台监控服务。');
      }
      return bridge.sendCommand('trigger_warmup', { pool, force: Boolean(opts.force) }, 75_000);
    },
    clearHistory: async () => {
      stateStore.clearHistory();
      if (bridge.isWorkerAlive()) {
        try {
          return await bridge.sendCommand('clear_history', {}, 10_000);
        } catch {
          // ignore
        }
      }
      return buildFallbackSnapshot();
    },
    stop: () => {},
  };
}

async function main() {
  const dataDir = resolveDataDir();
  const stateStore = new StateStore(dataDir);
  const bridge = new SidecarBridge(dataDir);
  const lsClient = new LsClient();

  const controller = createController({ stateStore, lsClient, bridge });

  const server = new McpServer({
    name: '5h-active',
    version: VERSION,
  });

  server.registerResource(
    '5h-active-app',
    APP_URI,
    {
      title: '5h 配额激活面板',
      description: 'Antigravity 5 小时配额窗口监控与自动激活交互面板',
      mimeType: 'text/html;profile=mcp-app',
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
    async () => {
      const htmlPath = resolveAppHtmlPath();
      const html = existsSync(htmlPath)
        ? readFileSync(htmlPath, 'utf8')
        : '<!doctype html><html><body><p>5h-active UI bundle not found. Run npm run build.</p></body></html>';
      return {
        contents: [
          {
            uri: APP_URI,
            mimeType: 'text/html;profile=mcp-app',
            text: html,
          },
        ],
      };
    },
  );

  // 1. Primary UI entrypoint tool (model + aux_pane + global)
  server.registerTool(
    'open_5h_active',
    {
      title: '5h 配额激活',
      description: '打开 5h 配额激活监控面板，查看 Gemini/Claude 5h 配额倒计时、触发门禁状态、历史记录并调整参数。',
      inputSchema: {},
      _meta: {
        ui: { resourceUri: APP_URI },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: '5h 配额激活' },
            { type: 'global', title: '5h 配额激活' },
          ],
        },
      },
    },
    async () => {
      const snapshot = await controller.refreshNow();
      return {
        content: [{ type: 'text', text: formatSnapshotSummary(snapshot) }],
        structuredContent: snapshot,
      };
    },
  );

  // 2. Read-only status tool for chat queries
  server.registerTool(
    'get_5h_status',
    {
      title: '查询 5h 配额与监控状态',
      description: '实时查询 Gemini 与 Claude 5h 配额剩余比例、重置时间、5 项触发门禁状态及最近激活记录。',
      inputSchema: {},
    },
    async () => {
      const snapshot = await controller.refreshNow();
      return {
        content: [{ type: 'text', text: formatSnapshotSummary(snapshot) }],
        structuredContent: snapshot,
      };
    },
  );

  // 3. Configure settings via chat
  server.registerTool(
    'configure_5h_active',
    {
      title: '修改 5h 配额激活配置',
      description: '启用或暂停 5h 自动激活、调整轮询间隔、活跃时段、闲置缓冲、清理方式或启用 Claude 池自动激活。',
      inputSchema: {
        enabled: z.boolean().optional().describe('全局监控总开关'),
        pollIntervalSec: z.number().int().min(30).max(600).optional().describe('轮询间隔（秒，30-600）'),
        idleGraceMinutes: z.number().int().min(0).max(60).optional().describe('无运行中会话后的额外闲置缓冲（分钟，0-60）'),
        activeHoursEnabled: z.boolean().optional().describe('是否限制仅在指定活跃时段内自动触发'),
        activeHoursStart: z.string().regex(/^([01]\d|2[0-3]):([0-5]\d)$/).optional().describe('活跃时段开始时间（HH:mm）'),
        activeHoursEnd: z.string().regex(/^([01]\d|2[0-3]):([0-5]\d)$/).optional().describe('活跃时段结束时间（HH:mm）'),
        cleanupMode: z.enum(['delete', 'archive', 'keep']).optional().describe('激活后临时会话清理方式'),
        cooldownMinutes: z.number().int().min(1).max(240).optional().describe('触发后的冷却分钟数'),
        maxTriggersPerDay: z.number().int().min(1).max(24).optional().describe('单池 24 小时最大自动触发次数'),
        geminiAutoActivate: z.boolean().optional().describe('是否自动激活 Gemini 池'),
        geminiModelId: z.string().optional().describe('Gemini 池激活使用的模型 ID'),
        claudeAutoActivate: z.boolean().optional().describe('是否自动激活 Claude 池'),
        claudeModelId: z.string().optional().describe('Claude 池激活使用的模型 ID'),
      },
    },
    async (args) => {
      const patch = {};
      if (typeof args.enabled === 'boolean') patch.enabled = args.enabled;
      if (typeof args.pollIntervalSec === 'number') patch.pollIntervalSec = args.pollIntervalSec;
      if (typeof args.idleGraceMinutes === 'number') patch.idleGraceMinutes = args.idleGraceMinutes;
      if (typeof args.cleanupMode === 'string') patch.cleanupMode = args.cleanupMode;
      if (typeof args.cooldownMinutes === 'number') patch.cooldownMinutes = args.cooldownMinutes;
      if (typeof args.maxTriggersPerDay === 'number') patch.maxTriggersPerDay = args.maxTriggersPerDay;
      if (
        typeof args.activeHoursEnabled === 'boolean' ||
        typeof args.activeHoursStart === 'string' ||
        typeof args.activeHoursEnd === 'string'
      ) {
        patch.activeHours = {};
        if (typeof args.activeHoursEnabled === 'boolean') patch.activeHours.enabled = args.activeHoursEnabled;
        if (typeof args.activeHoursStart === 'string') patch.activeHours.start = args.activeHoursStart;
        if (typeof args.activeHoursEnd === 'string') patch.activeHours.end = args.activeHoursEnd;
      }
      if (
        typeof args.geminiAutoActivate === 'boolean' ||
        typeof args.geminiModelId === 'string' ||
        typeof args.claudeAutoActivate === 'boolean' ||
        typeof args.claudeModelId === 'string'
      ) {
        patch.pools = {};
        if (typeof args.geminiAutoActivate === 'boolean' || typeof args.geminiModelId === 'string') {
          patch.pools.gemini = {};
          if (typeof args.geminiAutoActivate === 'boolean') patch.pools.gemini.autoActivate = args.geminiAutoActivate;
          if (typeof args.geminiModelId === 'string') patch.pools.gemini.modelId = args.geminiModelId;
        }
        if (typeof args.claudeAutoActivate === 'boolean' || typeof args.claudeModelId === 'string') {
          patch.pools.claude = {};
          if (typeof args.claudeAutoActivate === 'boolean') patch.pools.claude.autoActivate = args.claudeAutoActivate;
          if (typeof args.claudeModelId === 'string') patch.pools.claude.modelId = args.claudeModelId;
        }
      }

      const snapshot = await controller.updateConfig(patch);
      return {
        content: [{ type: 'text', text: `配置已更新。\n\n${formatSnapshotSummary(snapshot)}` }],
        structuredContent: snapshot,
      };
    },
  );

  // 4. Manual trigger tool
  server.registerTool(
    'trigger_5h_warmup',
    {
      title: '手动触发一次 5h 配额激活',
      description: '立即使用最便宜的对应池模型（默认 gemini-4-hydrogen-low）发送一次极短请求以激活 5h 计时并按设置清理临时会话。',
      inputSchema: {
        pool: z.enum(['gemini', 'claude']).default('gemini').describe('目标配额池'),
        force: z.boolean().default(false).describe('存在运行中会话时是否仍强制触发'),
      },
    },
    async ({ pool = 'gemini', force = false }) => {
      try {
        const { result, snapshot } = await controller.triggerManual(pool, { force });
        const usageLine = result.tokenUsage
          ? `- Token 消耗: 总计 ${result.tokenUsage.totalTokens.toLocaleString()} (输入 ${result.tokenUsage.inputTokens.toLocaleString()} / 缓存 ${result.tokenUsage.cacheReadTokens.toLocaleString()} / 输出 ${result.tokenUsage.outputTokens.toLocaleString()})`
          : null;
        const summary = [
          `手动激活完成 (${result.status})`,
          `- 配额池: ${result.pool} / 模型: ${result.actualModel || result.model}`,
          `- 配额变化: ${formatPct(result.beforeRemaining)} -> ${formatPct(result.afterRemaining)}`,
          `- 重置时间: ${result.afterResetTime || result.beforeResetTime || 'N/A'}`,
          usageLine,
          `- 临时会话清理: ${result.cleanupStatus} (耗时 ${result.durationMs}ms)`,
          result.error ? `- 备注: ${result.error}` : null,
        ]
          .filter(Boolean)
          .join('\n');
        return {
          content: [{ type: 'text', text: summary }],
          structuredContent: { result, snapshot },
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: `触发失败：${err?.message || String(err)}` }],
        };
      }
    },
  );

  // --- App-only tools (hidden from model context) ---
  const APP_ONLY = { ui: { visibility: ['app'] } };

  server.registerTool(
    'app_get_snapshot',
    {
      title: 'App Snapshot',
      description: 'Internal UI polling tool',
      inputSchema: {},
      _meta: APP_ONLY,
    },
    async () => {
      const snapshot = controller.getSnapshot();
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: snapshot,
      };
    },
  );

  server.registerTool(
    'app_refresh_now',
    {
      title: 'App Refresh Now',
      description: 'Force immediate language server poll from UI',
      inputSchema: {},
      _meta: APP_ONLY,
    },
    async () => {
      const snapshot = await controller.refreshNow();
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: snapshot,
      };
    },
  );

  server.registerTool(
    'app_update_settings',
    {
      title: 'App Update Settings',
      description: 'Persist settings edits from UI immediately',
      inputSchema: {
        patch: z.record(z.any()),
      },
      _meta: APP_ONLY,
    },
    async ({ patch }) => {
      const snapshot = await controller.updateConfig(patch);
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: snapshot,
      };
    },
  );

  server.registerTool(
    'app_trigger_warmup',
    {
      title: 'App Trigger Warmup',
      description: 'Trigger manual warmup from UI',
      inputSchema: {
        pool: z.enum(['gemini', 'claude']).default('gemini'),
        force: z.boolean().default(false),
      },
      _meta: APP_ONLY,
    },
    async ({ pool = 'gemini', force = false }) => {
      try {
        const out = await controller.triggerManual(pool, { force });
        return {
          content: [{ type: 'text', text: 'ok' }],
          structuredContent: out,
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: err?.message || String(err) }],
          structuredContent: { error: err?.message || String(err), snapshot: controller.getSnapshot() },
        };
      }
    },
  );

  server.registerTool(
    'app_clear_history',
    {
      title: 'App Clear History',
      description: 'Clear activation history from UI',
      inputSchema: {},
      _meta: APP_ONLY,
    },
    async () => {
      const snapshot = await controller.clearHistory();
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: snapshot,
      };
    },
  );

  const shutdown = () => {
    controller.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`[5h-active] Fatal error: ${err?.stack || err}\n`);
  process.exit(1);
});
