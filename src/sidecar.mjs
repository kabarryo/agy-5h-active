import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { LsClient } from './lsClient.mjs';
import { MonitorEngine } from './monitorEngine.mjs';
import { SidecarBridge } from './sidecarBridge.mjs';
import { StateStore } from './stateStore.mjs';

function resolveSharedDataDir() {
  if (process.env.PLUGIN_DATA) return resolve(process.env.PLUGIN_DATA);
  const appDataDir =
    process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR ||
    process.env.ANTIGRAVITY_APP_DATA_DIR ||
    join(homedir(), '.gemini', 'antigravity');
  return join(appDataDir, 'plugin_data', '5h-active');
}

async function main() {
  const dataDir = resolveSharedDataDir();
  const stateStore = new StateStore(dataDir);
  const bridge = new SidecarBridge(dataDir);

  // Record non-sensitive env diagnostics for sidecar verification
  stateStore.writeEnvDiag({
    role: 'sidecar',
    pid: process.pid,
    startedAt: new Date().toISOString(),
    nodeVersion: process.version,
    dataDir,
    hasLsAddress: Boolean(process.env.ANTIGRAVITY_LS_ADDRESS),
    lsAddress: process.env.ANTIGRAVITY_LS_ADDRESS || null,
    hasCsrfToken: Boolean(process.env.ANTIGRAVITY_CSRF_TOKEN),
    agyEnvKeys: Object.keys(process.env)
      .filter((k) => k.startsWith('ANTIGRAVITY_') || k.startsWith('PLUGIN_'))
      .sort(),
  });

  const lsClient = new LsClient();
  const engine = new MonitorEngine({ lsClient, stateStore });

  const publish = () => {
    bridge.writeHeartbeat({ ready: lsClient.getConnectionInfo().ready });
    bridge.writeSnapshot(engine.getSnapshot());
  };

  // Wrap pollNow so every poll publishes fresh snapshot to MCP server
  const origPollNow = engine.pollNow.bind(engine);
  engine.pollNow = async (opts) => {
    const snap = await origPollNow(opts);
    publish();
    return snap;
  };

  engine.start();
  publish();

  // Command polling loop (every 300ms) + periodic heartbeat (every 15s)
  const cmdInterval = setInterval(async () => {
    await bridge.drainCommands(async (cmd) => {
      if (cmd.type === 'refresh') {
        return engine.pollNow({ allowAutoTrigger: false });
      }
      if (cmd.type === 'update_config') {
        const snap = engine.updateConfig(cmd.payload || {});
        publish();
        return snap;
      }
      if (cmd.type === 'trigger_warmup') {
        const out = await engine.triggerManual(cmd.payload?.pool || 'gemini', {
          force: Boolean(cmd.payload?.force),
        });
        publish();
        return out;
      }
      if (cmd.type === 'clear_history') {
        const snap = engine.clearHistory();
        publish();
        return snap;
      }
      throw new Error(`Unknown command: ${cmd.type}`);
    });
  }, 300);

  const hbInterval = setInterval(() => {
    bridge.writeHeartbeat({ ready: lsClient.getConnectionInfo().ready });
  }, 15_000);

  const shutdown = () => {
    clearInterval(cmdInterval);
    clearInterval(hbInterval);
    engine.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  process.stderr.write(`[5h-active:sidecar] Fatal error: ${err?.stack || err}\n`);
  process.exit(1);
});
