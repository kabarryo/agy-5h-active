import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

const WORKER_STALE_MS = 180_000;

function atomicWriteJson(filePath, data) {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  renameSync(tmp, filePath);
}

export class SidecarBridge {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.snapshotPath = join(dataDir, 'snapshot.json');
    this.heartbeatPath = join(dataDir, 'worker-heartbeat.json');
    this.commandsDir = join(dataDir, 'commands');
    this.resultsDir = join(dataDir, 'command-results');
    mkdirSync(this.commandsDir, { recursive: true });
    mkdirSync(this.resultsDir, { recursive: true });
  }

  writeSnapshot(snapshot) {
    atomicWriteJson(this.snapshotPath, {
      ...snapshot,
      worker: {
        pid: process.pid,
        updatedAt: new Date().toISOString(),
      },
    });
  }

  readSnapshot() {
    if (!existsSync(this.snapshotPath)) return null;
    try {
      return JSON.parse(readFileSync(this.snapshotPath, 'utf8'));
    } catch {
      return null;
    }
  }

  writeHeartbeat(extra = {}) {
    atomicWriteJson(this.heartbeatPath, {
      pid: process.pid,
      updatedAt: new Date().toISOString(),
      ...extra,
    });
  }

  isWorkerAlive() {
    const hb = this.readHeartbeat();
    if (!hb?.updatedAt) return false;
    const age = Date.now() - Date.parse(hb.updatedAt);
    return Number.isFinite(age) && age < WORKER_STALE_MS;
  }

  readHeartbeat() {
    if (!existsSync(this.heartbeatPath)) return null;
    try {
      return JSON.parse(readFileSync(this.heartbeatPath, 'utf8'));
    } catch {
      return null;
    }
  }

  // Called by MCP Server to send a command to the Sidecar and await its result
  async sendCommand(type, payload = {}, timeoutMs = 75_000) {
    const id = randomUUID();
    const cmdPath = join(this.commandsDir, `${id}.json`);
    const resPath = join(this.resultsDir, `${id}.json`);

    atomicWriteJson(cmdPath, {
      id,
      type,
      payload,
      createdAt: new Date().toISOString(),
    });

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (existsSync(resPath)) {
        try {
          const parsed = JSON.parse(readFileSync(resPath, 'utf8'));
          try {
            unlinkSync(resPath);
          } catch {
            // ignore
          }
          if (!parsed.ok) {
            throw new Error(parsed.error || `Command ${type} failed`);
          }
          return parsed.data;
        } catch (err) {
          if (err instanceof SyntaxError) {
            // writer mid-rename shouldn't happen with atomic write, retry briefly
          } else {
            throw err;
          }
        }
      }
      await new Promise((r) => setTimeout(r, 200));
    }

    try {
      if (existsSync(cmdPath)) unlinkSync(cmdPath);
    } catch {
      // ignore
    }
    throw new Error('后台监控 Sidecar 未响应，请确认已在插件设置中启用 5h-active 的后台服务。');
  }

  // Called by Sidecar to drain and execute pending commands
  async drainCommands(handler) {
    let files = [];
    try {
      files = readdirSync(this.commandsDir).filter((f) => f.endsWith('.json')).sort();
    } catch {
      return;
    }

    for (const file of files) {
      const cmdPath = join(this.commandsDir, file);
      let cmd = null;
      try {
        cmd = JSON.parse(readFileSync(cmdPath, 'utf8'));
        unlinkSync(cmdPath);
      } catch {
        continue;
      }

      const resPath = join(this.resultsDir, `${cmd.id}.json`);
      try {
        const data = await handler(cmd);
        atomicWriteJson(resPath, { ok: true, data, finishedAt: new Date().toISOString() });
      } catch (err) {
        atomicWriteJson(resPath, {
          ok: false,
          error: err?.message || String(err),
          finishedAt: new Date().toISOString(),
        });
      }
    }
  }
}
