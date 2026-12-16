import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeConfig } from './config.mjs';

const MAX_HISTORY_ENTRIES = 200;

function atomicWriteJson(filePath, data) {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  renameSync(tmp, filePath);
}

function atomicWriteText(filePath, text) {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, text, 'utf8');
  renameSync(tmp, filePath);
}

export class StateStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    mkdirSync(this.dataDir, { recursive: true });
    this.configPath = join(this.dataDir, 'config.json');
    this.statePath = join(this.dataDir, 'state.json');
    this.historyPath = join(this.dataDir, 'history.jsonl');
    this.envDiagPath = join(this.dataDir, 'env-diag.json');
  }

  loadConfig() {
    if (!existsSync(this.configPath)) {
      const defaults = normalizeConfig({});
      this.saveConfig(defaults);
      return defaults;
    }
    try {
      const parsed = JSON.parse(readFileSync(this.configPath, 'utf8'));
      return normalizeConfig(parsed);
    } catch {
      return normalizeConfig({});
    }
  }

  saveConfig(config) {
    const normalized = normalizeConfig(config);
    atomicWriteJson(this.configPath, normalized);
    return normalized;
  }

  loadRuntimeState() {
    const empty = {
      pools: {
        gemini: { lastAttemptAt: null, lastObservedResetTime: null, lastObservedAt: null },
        claude: { lastAttemptAt: null, lastObservedResetTime: null, lastObservedAt: null },
      },
      pendingCleanupIds: [],
    };
    if (!existsSync(this.statePath)) return empty;
    try {
      const raw = JSON.parse(readFileSync(this.statePath, 'utf8'));
      return {
        pools: {
          gemini: { ...empty.pools.gemini, ...(raw?.pools?.gemini || {}) },
          claude: { ...empty.pools.claude, ...(raw?.pools?.claude || {}) },
        },
        pendingCleanupIds: Array.isArray(raw?.pendingCleanupIds) ? raw.pendingCleanupIds : [],
      };
    } catch {
      return empty;
    }
  }

  saveRuntimeState(state) {
    atomicWriteJson(this.statePath, state);
    return state;
  }

  addPendingCleanup(item) {
    const state = this.loadRuntimeState();
    const filtered = state.pendingCleanupIds.filter((x) => x.conversationId !== item.conversationId);
    filtered.push(item);
    state.pendingCleanupIds = filtered;
    this.saveRuntimeState(state);
  }

  removePendingCleanup(conversationId) {
    const state = this.loadRuntimeState();
    state.pendingCleanupIds = state.pendingCleanupIds.filter((x) => x.conversationId !== conversationId);
    this.saveRuntimeState(state);
  }

  readHistory(limit = MAX_HISTORY_ENTRIES) {
    if (!existsSync(this.historyPath)) return [];
    try {
      const lines = readFileSync(this.historyPath, 'utf8')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
      const items = [];
      for (const line of lines) {
        try {
          items.push(JSON.parse(line));
        } catch {
          // skip malformed line
        }
      }
      // Return newest first
      items.reverse();
      return items.slice(0, limit);
    } catch {
      return [];
    }
  }

  appendHistory(entry) {
    const existing = this.readHistory(MAX_HISTORY_ENTRIES).reverse(); // oldest first
    existing.push(entry);
    const trimmed = existing.slice(-MAX_HISTORY_ENTRIES);
    const content = trimmed.map((item) => JSON.stringify(item)).join('\n') + '\n';
    atomicWriteText(this.historyPath, content);
    return entry;
  }

  clearHistory() {
    atomicWriteText(this.historyPath, '');
  }

  writeEnvDiag(diag) {
    try {
      atomicWriteJson(this.envDiagPath, diag);
    } catch {
      // ignore non-critical diag write failure
    }
  }
}
