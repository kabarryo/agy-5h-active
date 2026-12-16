import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const DEFAULT_POLL_MS = 2_000;
const DEFAULT_MAX_WAIT_MS = 60_000;
const DEFAULT_SETTLE_MS = 2_000;
const ORPHAN_FORCE_AGE_MS = 5 * 60_000;

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveDefaultAppDataDir() {
  return (
    process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR ||
    process.env.ANTIGRAVITY_APP_DATA_DIR ||
    join(homedir(), '.gemini', 'antigravity')
  );
}

export function readConversationTokenUsage(conversationId, appDataDir = resolveDefaultAppDataDir()) {
  if (!conversationId || !appDataDir) return null;
  const transcriptPath = join(
    appDataDir,
    'brain',
    conversationId,
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );
  if (!existsSync(transcriptPath)) return null;

  try {
    const lines = readFileSync(transcriptPath, 'utf8')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);

    let inputTokens = 0;
    let cacheReadTokens = 0;
    let newInputTokens = 0;
    let outputTokens = 0;
    let steps = 0;
    let actualModel = null;

    for (const line of lines) {
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      const hasInput = typeof obj?.input_tokens === 'number' && Number.isFinite(obj.input_tokens);
      const hasOutput = typeof obj?.output_tokens === 'number' && Number.isFinite(obj.output_tokens);
      const hasCache = typeof obj?.cache_read_tokens === 'number' && Number.isFinite(obj.cache_read_tokens);
      if (!hasInput && !hasOutput && !hasCache) continue;

      const inp = hasInput ? obj.input_tokens : 0;
      const cache = hasCache ? obj.cache_read_tokens : 0;
      const out = hasOutput ? obj.output_tokens : 0;

      inputTokens += inp;
      cacheReadTokens += cache;
      newInputTokens += Math.max(0, inp - cache);
      outputTokens += out;
      steps += 1;
      if (typeof obj.model === 'string' && obj.model) {
        actualModel = obj.model;
      }
    }

    if (steps === 0) return null;
    return {
      inputTokens,
      cacheReadTokens,
      newInputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      steps,
      actualModel,
    };
  } catch {
    return null;
  }
}

export function resolveWarmupModel(poolId, configuredModelId, availableModels = []) {
  if (availableModels.length === 0) {
    return { modelId: configuredModelId, fallbackUsed: false };
  }
  const exact = availableModels.find((m) => m.modelId === configuredModelId);
  if (exact) {
    return { modelId: exact.modelId, fallbackUsed: false };
  }

  if (poolId === 'gemini') {
    const hydrogenLow = availableModels.find((m) => /hydrogen.*low/i.test(m.modelId));
    if (hydrogenLow) return { modelId: hydrogenLow.modelId, fallbackUsed: true };
    const anyLow = availableModels.find((m) => /-low$/i.test(m.modelId));
    if (anyLow) return { modelId: anyLow.modelId, fallbackUsed: true };
  } else if (poolId === 'claude') {
    const sonnetLow = availableModels.find((m) => /sonnet.*low/i.test(m.modelId));
    if (sonnetLow) return { modelId: sonnetLow.modelId, fallbackUsed: true };
    const anyLow = availableModels.find((m) => /-low$/i.test(m.modelId));
    if (anyLow) return { modelId: anyLow.modelId, fallbackUsed: true };
  }

  return { modelId: availableModels[0].modelId, fallbackUsed: true };
}

async function performCleanup(lsClient, conversationId, cleanupMode) {
  if (cleanupMode === 'keep') return 'kept';
  if (cleanupMode === 'archive') {
    await lsClient.archiveConversation(conversationId);
    return 'archived';
  }
  await lsClient.deleteConversation(conversationId);
  return 'deleted';
}

export async function runWarmup({
  lsClient,
  stateStore,
  config,
  poolId,
  triggerType = 'auto',
  beforePool = null,
  sleepFn = defaultSleep,
  pollMs = DEFAULT_POLL_MS,
  maxWaitMs = DEFAULT_MAX_WAIT_MS,
  settleMs = DEFAULT_SETTLE_MS,
  appDataDir = resolveDefaultAppDataDir(),
}) {
  const startedAt = Date.now();
  const poolCfg = config.pools?.[poolId] || config.pools.gemini;
  const resolved = resolveWarmupModel(poolId, poolCfg.modelId, beforePool?.models || []);
  const cleanupMode = config.cleanupMode || 'delete';

  const record = {
    id: randomUUID(),
    timestamp: new Date(startedAt).toISOString(),
    pool: poolId,
    model: resolved.modelId,
    actualModel: null,
    fallbackUsed: resolved.fallbackUsed,
    triggerType,
    beforeRemaining: beforePool?.remainingFraction ?? null,
    afterRemaining: null,
    beforeResetTime: beforePool?.resetTime ?? null,
    afterResetTime: null,
    tokenUsage: null,
    durationMs: 0,
    conversationId: null,
    cleanupMode,
    cleanupStatus: 'pending',
    status: 'error',
    error: null,
  };

  let conversationId = null;

  try {
    const created = await lsClient.createConversation({
      title: `[5h-active] Quota Warmup (${poolId})`,
      model: resolved.modelId,
      tags: ['5h-active', 'quota-warmup', `pool:${poolId}`],
      prompt: config.warmupPrompt || 'Reply with only: 1',
    });

    conversationId = created?.id || null;
    record.conversationId = conversationId;

    if (!conversationId) {
      throw new Error('CreateConversation returned no conversation ID.');
    }

    if (cleanupMode !== 'keep') {
      stateStore.addPendingCleanup({
        conversationId,
        pool: poolId,
        cleanupMode,
        createdAt: new Date().toISOString(),
      });
    }

    // Wait for conversation turn to settle to IDLE
    let settled = false;
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      await sleepFn(pollMs);
      const conv = await lsClient.getConversation(conversationId);
      const runState = conv?.state?.runState || conv?.conversation?.state?.runState || '';
      if (runState === 'RUN_STATE_IDLE') {
        settled = true;
        break;
      }
    }

    if (settleMs > 0) {
      await sleepFn(settleMs);
    }

    // Re-query quota to verify window activation
    try {
      const afterStatus = await lsClient.getUserStatus();
      const afterPool = afterStatus?.pools?.[poolId];
      if (afterPool) {
        record.afterRemaining = afterPool.remainingFraction;
        record.afterResetTime = afterPool.resetTime;
      }
    } catch {
      // Non-fatal: still clean up conversation
    }

    // Read token usage from local transcript.jsonl BEFORE deleting the temporary conversation
    const usage = readConversationTokenUsage(conversationId, appDataDir);
    if (usage) {
      record.tokenUsage = {
        inputTokens: usage.inputTokens,
        cacheReadTokens: usage.cacheReadTokens,
        newInputTokens: usage.newInputTokens,
        outputTokens: usage.outputTokens,
        totalTokens: usage.totalTokens,
        steps: usage.steps,
      };
      if (usage.actualModel) {
        record.actualModel = usage.actualModel;
      }
    }

    // Cleanup temporary warmup conversation
    try {
      record.cleanupStatus = await performCleanup(lsClient, conversationId, cleanupMode);
      if (cleanupMode !== 'keep') {
        stateStore.removePendingCleanup(conversationId);
      }
    } catch (cleanupErr) {
      record.cleanupStatus = `failed: ${cleanupErr.message}`;
    }

    record.status = settled ? 'success' : 'partial';
    if (!settled) {
      record.error = 'Conversation did not reach RUN_STATE_IDLE before timeout; cleanup attempted.';
    }
  } catch (err) {
    record.status = 'error';
    record.error = err?.message || String(err);
    if (conversationId && cleanupMode !== 'keep') {
      try {
        record.cleanupStatus = await performCleanup(lsClient, conversationId, cleanupMode);
        stateStore.removePendingCleanup(conversationId);
      } catch (cleanupErr) {
        record.cleanupStatus = `deferred: ${cleanupErr.message}`;
      }
    }
  }

  record.durationMs = Date.now() - startedAt;
  stateStore.appendHistory(record);
  return record;
}

export async function cleanupOrphans({ lsClient, stateStore, nowMs = Date.now() }) {
  const state = stateStore.loadRuntimeState();
  const pending = state.pendingCleanupIds || [];
  if (pending.length === 0) return [];

  const results = [];
  for (const item of pending) {
    const { conversationId, cleanupMode = 'delete', createdAt } = item;
    if (!conversationId) continue;

    try {
      const conv = await lsClient.getConversation(conversationId);
      const runState = conv?.state?.runState || conv?.conversation?.state?.runState || '';
      const ageMs = createdAt ? nowMs - Date.parse(createdAt) : ORPHAN_FORCE_AGE_MS;

      if (runState === 'RUN_STATE_IDLE' || ageMs >= ORPHAN_FORCE_AGE_MS) {
        const action = await performCleanup(lsClient, conversationId, cleanupMode);
        stateStore.removePendingCleanup(conversationId);
        results.push({ conversationId, action });
      }
    } catch (err) {
      // 404 or not found means it's already gone
      if (err?.status === 404 || /not[_\s-]?found/i.test(err?.message || '')) {
        stateStore.removePendingCleanup(conversationId);
        results.push({ conversationId, action: 'already_gone' });
      }
    }
  }
  return results;
}
