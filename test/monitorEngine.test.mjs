import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { mergeConfig, normalizeConfig } from '../src/config.mjs';
import { parseUserStatus } from '../src/lsClient.mjs';
import {
  MonitorEngine,
  analyzeConversations,
  evaluatePoolGates,
  isPoolUnactivated,
  isWithinActiveHours,
} from '../src/monitorEngine.mjs';
import { StateStore } from '../src/stateStore.mjs';
import { SidecarBridge } from '../src/sidecarBridge.mjs';
import {
  cleanupOrphans,
  readConversationTokenUsage,
  resolveWarmupModel,
  runWarmup,
} from '../src/warmupRunner.mjs';

function makeTempStore() {
  const dir = mkdtempSync(join(tmpdir(), '5h-active-test-'));
  return {
    dir,
    store: new StateStore(dir),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe('config normalization & merging', () => {
  it('clamps out-of-range values and preserves defaults', () => {
    const cfg = normalizeConfig({
      pollIntervalSec: 5,
      idleGraceMinutes: 999,
      cooldownMinutes: 0,
      maxTriggersPerDay: 100,
      cleanupMode: 'invalid',
      activeHours: { enabled: true, start: '99:99', end: '22:30' },
    });
    assert.equal(cfg.pollIntervalSec, 30);
    assert.equal(cfg.idleGraceMinutes, 60);
    assert.equal(cfg.cooldownMinutes, 1);
    assert.equal(cfg.maxTriggersPerDay, 24);
    assert.equal(cfg.cleanupMode, 'delete');
    assert.equal(cfg.activeHours.start, '07:00');
    assert.equal(cfg.activeHours.end, '22:30');
    assert.equal(cfg.pools.gemini.autoActivate, true);
    assert.equal(cfg.pools.gemini.modelId, 'gemini-4-hydrogen-low');
    assert.equal(cfg.pools.claude.autoActivate, false);
  });

  it('deep merges partial patches', () => {
    const base = normalizeConfig({});
    const next = mergeConfig(base, {
      activeHours: { enabled: true },
      pools: { claude: { autoActivate: true } },
    });
    assert.equal(next.activeHours.enabled, true);
    assert.equal(next.activeHours.start, '07:00');
    assert.equal(next.pools.gemini.autoActivate, true);
    assert.equal(next.pools.claude.autoActivate, true);
    assert.equal(next.pools.claude.modelId, 'claude-sonnet-5-5-low');
  });
});

describe('parseUserStatus', () => {
  it('groups Gemini and Claude pools accurately', () => {
    const parsed = parseUserStatus({
      userStatus: {
        userTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
        planStatus: { planInfo: { teamsTier: 'TEAMS_TIER_PRO' } },
        cascadeModelConfigData: {
          clientModelConfigs: [
            {
              label: 'Gemini 4 Neon (High)',
              modelId: 'gemini-4-neon-high',
              quotaInfo: { remainingFraction: 0.9, resetTime: '2026-12-16T10:30:00Z' },
            },
            {
              label: 'Gemini 4 Hydrogen (Low)',
              modelId: 'gemini-4-hydrogen-low',
              quotaInfo: { remainingFraction: 0.9, resetTime: '2026-12-16T10:30:00Z' },
            },
            {
              label: 'Claude Sonnet 5.5 (Low)',
              modelId: 'claude-sonnet-5-5-low',
              quotaInfo: { remainingFraction: 1, resetTime: '2026-12-16T12:18:20Z' },
            },
          ],
        },
      },
    });
    assert.equal(parsed.plan.supports5hWindow, true);
    assert.equal(parsed.pools.gemini.available, true);
    assert.equal(parsed.pools.gemini.remainingFraction, 0.9);
    assert.equal(parsed.pools.gemini.models.length, 2);
    assert.equal(parsed.pools.claude.available, true);
    assert.equal(parsed.pools.claude.remainingFraction, 1);
  });

  it('handles accounts without 5h quotaInfo gracefully', () => {
    const parsed = parseUserStatus({
      userStatus: {
        cascadeModelConfigData: {
          clientModelConfigs: [{ label: 'Gemini 4 Hydrogen (Low)', modelId: 'gemini-4-hydrogen-low' }],
        },
      },
    });
    assert.equal(parsed.plan.supports5hWindow, false);
    assert.equal(parsed.pools.gemini.available, false);
  });
});

describe('isWithinActiveHours', () => {
  it('supports daytime and overnight ranges', () => {
    const daytime = { enabled: true, start: '07:00', end: '23:00' };
    assert.equal(isWithinActiveHours(new Date(2026, 11, 16, 7, 0), daytime), true);
    assert.equal(isWithinActiveHours(new Date(2026, 11, 16, 15, 30), daytime), true);
    assert.equal(isWithinActiveHours(new Date(2026, 11, 16, 23, 0), daytime), false);
    assert.equal(isWithinActiveHours(new Date(2026, 11, 16, 3, 0), daytime), false);

    const overnight = { enabled: true, start: '22:00', end: '08:00' };
    assert.equal(isWithinActiveHours(new Date(2026, 11, 16, 23, 30), overnight), true);
    assert.equal(isWithinActiveHours(new Date(2026, 11, 16, 2, 15), overnight), true);
    assert.equal(isWithinActiveHours(new Date(2026, 11, 16, 12, 0), overnight), false);
  });
});

describe('isPoolUnactivated', () => {
  const nowMs = Date.parse('2026-12-16T07:00:00Z');

  it('detects 100% sliding 5h window as unactivated', () => {
    const res = isPoolUnactivated(
      { available: true, remainingFraction: 1, resetTime: '2026-12-16T12:00:00Z' },
      null,
      nowMs,
    );
    assert.equal(res.unactivated, true);
    assert.equal(res.reason, 'full_sliding_5h');
  });

  it('treats 100% with already-locked resetTime (<4h55m) as NOT unactivated to prevent loops', () => {
    const res = isPoolUnactivated(
      { available: true, remainingFraction: 1, resetTime: '2026-12-16T11:20:00Z' },
      { lastObservedResetTime: '2026-12-16T11:20:00Z' },
      nowMs,
    );
    assert.equal(res.unactivated, false);
    assert.equal(res.reason, 'already_locked');
  });

  it('treats <100% as already activated', () => {
    const res = isPoolUnactivated(
      { available: true, remainingFraction: 0.95, resetTime: '2026-12-16T11:55:00Z' },
      null,
      nowMs,
    );
    assert.equal(res.unactivated, false);
    assert.equal(res.reason, 'quota_below_100');
  });
});

describe('analyzeConversations', () => {
  const nowMs = Date.parse('2026-12-16T08:00:00Z');

  it('blocks when any non-plugin conversation is running', () => {
    const res = analyzeConversations(
      [
        {
          id: 'c1',
          annotations: { title: 'Working' },
          state: { runState: 'RUN_STATE_RUNNING', updateTime: '2026-12-16T07:59:50Z' },
        },
      ],
      nowMs,
      2,
    );
    assert.equal(res.runningCount, 1);
    assert.equal(res.isIdle, false);
  });

  it('enforces idle grace minutes and ignores 5h-active warmup conversations', () => {
    const withinGrace = analyzeConversations(
      [
        {
          id: 'c1',
          annotations: { title: 'Recent' },
          state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-16T07:59:00Z' },
        },
      ],
      nowMs,
      2,
    );
    assert.equal(withinGrace.isIdle, false);
    assert.ok(withinGrace.remainingGraceMs > 0);

    const pastGrace = analyzeConversations(
      [
        {
          id: 'c1',
          annotations: { title: 'Old' },
          state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-16T07:55:00Z' },
        },
        {
          id: 'warmup-1',
          metadata: { tags: ['5h-active'] },
          annotations: { title: '[5h-active] Quota Warmup' },
          state: { runState: 'RUN_STATE_RUNNING', updateTime: '2026-12-16T07:59:59Z' },
        },
      ],
      nowMs,
      2,
    );
    assert.equal(pastGrace.runningCount, 0);
    assert.equal(pastGrace.isIdle, true);
  });
});

describe('MonitorEngine end-to-end auto-trigger, cooldown & cleanup', () => {
  it('triggers gemini-4-hydrogen-low once when 100% & idle, deletes temp conv, then enforces cooldown', async () => {
    const { store, cleanup } = makeTempStore();
    try {
      let currentNow = new Date('2026-12-16T08:00:00Z');
      let geminiRemaining = 1.0;
      let geminiReset = '2026-12-16T13:00:00Z';
      const calls = { create: [], del: [], archive: [] };

      const mockClient = {
        getConnectionInfo: () => ({ ready: true, address: 'localhost:12345', hasAddress: true, hasCsrfToken: true }),
        getUserStatus: async () => ({
          plan: { tierId: 'g1-pro-tier', tierName: 'Google AI Pro', teamsTier: 'TEAMS_TIER_PRO', supports5hWindow: true },
          pools: {
            gemini: {
              id: 'gemini',
              label: 'Gemini 池',
              available: true,
              remainingFraction: geminiRemaining,
              resetTime: geminiReset,
              models: [
                { modelId: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
                { modelId: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen (Low)' },
              ],
            },
            claude: {
              id: 'claude',
              label: 'Claude 池',
              available: true,
              remainingFraction: 1.0,
              resetTime: '2026-12-16T13:00:00Z',
              models: [{ modelId: 'claude-sonnet-5-5-low', label: 'Claude Sonnet 5.5 (Low)' }],
            },
          },
        }),
        listConversations: async () => [
          {
            id: 'user-conv',
            annotations: { title: 'Old chat' },
            state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-16T07:50:00Z' },
          },
        ],
        createConversation: async (args) => {
          calls.create.push(args);
          geminiRemaining = 0.998;
          geminiReset = '2026-12-16T13:00:01Z';
          return { id: 'warmup-conv-1' };
        },
        getConversation: async () => ({ state: { runState: 'RUN_STATE_IDLE' } }),
        deleteConversation: async (id) => {
          calls.del.push(id);
          return {};
        },
        archiveConversation: async (id) => {
          calls.archive.push(id);
          return {};
        },
      };

      const engine = new MonitorEngine({
        lsClient: mockClient,
        stateStore: store,
        nowFn: () => currentNow,
        sleepFn: async () => {},
      });

      const snap1 = await engine.pollNow({ allowAutoTrigger: true });
      assert.equal(calls.create.length, 1);
      assert.equal(calls.create[0].model, 'gemini-4-hydrogen-low');
      assert.deepEqual(calls.del, ['warmup-conv-1']);
      assert.equal(snap1.history.length, 1);
      assert.equal(snap1.history[0].status, 'success');
      assert.equal(snap1.history[0].cleanupStatus, 'deleted');
      assert.equal(snap1.history[0].beforeRemaining, 1.0);
      assert.equal(snap1.history[0].afterRemaining, 0.998);

      // Even if quota somehow still reported 1.0, cooldown prevents immediate re-trigger
      geminiRemaining = 1.0;
      currentNow = new Date('2026-12-16T08:05:00Z');
      await engine.pollNow({ allowAutoTrigger: true });
      assert.equal(calls.create.length, 1);
    } finally {
      cleanup();
    }
  });

  it('recovers orphaned warmup conversations and enforces 24h cap', async () => {
    const { store, cleanup } = makeTempStore();
    try {
      store.addPendingCleanup({
        conversationId: 'orphan-1',
        pool: 'gemini',
        cleanupMode: 'delete',
        createdAt: '2026-12-16T07:00:00Z',
      });

      const deleted = [];
      const mockClient = {
        getConversation: async () => ({ state: { runState: 'RUN_STATE_IDLE' } }),
        deleteConversation: async (id) => {
          deleted.push(id);
        },
        archiveConversation: async () => {},
      };

      const res = await cleanupOrphans({
        lsClient: mockClient,
        stateStore: store,
        nowMs: Date.parse('2026-12-16T08:00:00Z'),
      });
      assert.deepEqual(deleted, ['orphan-1']);
      assert.equal(res[0].action, 'deleted');
      assert.equal(store.loadRuntimeState().pendingCleanupIds.length, 0);

      // Verify 24h daily cap gate
      const now = new Date('2026-12-16T12:00:00Z');
      const history = Array.from({ length: 6 }, (_, i) => ({
        pool: 'gemini',
        triggerType: 'auto',
        timestamp: new Date(now.getTime() - (i + 1) * 3600_000).toISOString(),
      }));
      const evalRes = evaluatePoolGates({
        config: normalizeConfig({ maxTriggersPerDay: 6 }),
        poolId: 'gemini',
        poolData: { available: true, remainingFraction: 1, resetTime: '2026-12-16T17:00:00Z' },
        prevObserved: null,
        convAnalysis: { runningCount: 0, remainingGraceMs: 0, isIdle: true },
        history,
        runtimePoolState: { lastAttemptAt: null },
        now,
      });
      assert.equal(evalRes.shouldTrigger, false);
      assert.equal(evalRes.state, 'DAILY_CAP');
    } finally {
      cleanup();
    }
  });

  it('falls back to cheapest available model if configured model is absent', () => {
    const resolved = resolveWarmupModel('gemini', 'gemini-4-hydrogen-low', [
      { modelId: 'gemini-5-neon-high', label: 'Gemini 5 Neon' },
      { modelId: 'gemini-5-hydrogen-low', label: 'Gemini 5 Hydrogen Low' },
    ]);
    assert.equal(resolved.modelId, 'gemini-5-hydrogen-low');
    assert.equal(resolved.fallbackUsed, true);
  });

  it('supports archive cleanup mode cleanly', async () => {
    const { store, cleanup } = makeTempStore();
    try {
      const archived = [];
      const mockClient = {
        createConversation: async () => ({ id: 'conv-arch-1' }),
        getConversation: async () => ({ state: { runState: 'RUN_STATE_IDLE' } }),
        getUserStatus: async () => ({ pools: { gemini: { remainingFraction: 0.99, resetTime: '2026-12-16T13:00:00Z' } } }),
        archiveConversation: async (id) => {
          archived.push(id);
        },
        deleteConversation: async () => {
          throw new Error('should not delete');
        },
      };
      const cfg = normalizeConfig({ cleanupMode: 'archive' });
      const rec = await runWarmup({
        lsClient: mockClient,
        stateStore: store,
        config: cfg,
        poolId: 'gemini',
        triggerType: 'manual',
        sleepFn: async () => {},
        pollMs: 1,
        settleMs: 0,
      });
      assert.equal(rec.status, 'success');
      assert.equal(rec.cleanupStatus, 'archived');
      assert.deepEqual(archived, ['conv-arch-1']);
    } finally {
      cleanup();
    }
  });

  it('round-trips snapshots and commands via SidecarBridge IPC', async () => {
    const { dir, cleanup } = makeTempStore();
    try {
      const bridge = new SidecarBridge(dir);
      bridge.writeHeartbeat({ ready: true });
      assert.equal(bridge.isWorkerAlive(), true);

      bridge.writeSnapshot({ hello: 'world' });
      const snap = bridge.readSnapshot();
      assert.equal(snap.hello, 'world');
      assert.ok(snap.worker.pid > 0);

      const cmdPromise = bridge.sendCommand('ping', { value: 42 }, 5_000);
      await new Promise((r) => setTimeout(r, 30));
      await bridge.drainCommands(async (cmd) => ({ echo: cmd.payload.value, type: cmd.type }));
      const result = await cmdPromise;
      assert.deepEqual(result, { echo: 42, type: 'ping' });
    } finally {
      cleanup();
    }
  });

  it('reads token consumption from transcript.jsonl before deleting warmup conversation', async () => {
    const { dir, store, cleanup } = makeTempStore();
    try {
      const convId = 'conv-tokens-1';
      const logsDir = join(dir, 'brain', convId, '.system_generated', 'logs');
      mkdirSync(logsDir, { recursive: true });
      const transcriptFile = join(logsDir, 'transcript.jsonl');
      writeFileSync(
        transcriptFile,
        [
          JSON.stringify({ step_index: 0, source: 'USER', content: 'Reply with only: 1' }),
          JSON.stringify({
            step_index: 1,
            source: 'MODEL',
            model: 'gemini-4-hydrogen-low',
            input_tokens: 1200,
            cache_read_tokens: 200,
            output_tokens: 5,
          }),
        ].join('\n') + '\n',
        'utf8',
      );

      const direct = readConversationTokenUsage(convId, dir);
      assert.deepEqual(direct, {
        inputTokens: 1200,
        cacheReadTokens: 200,
        newInputTokens: 1000,
        outputTokens: 5,
        totalTokens: 1205,
        steps: 1,
        actualModel: 'gemini-4-hydrogen-low',
      });

      const mockClient = {
        createConversation: async () => ({ id: convId }),
        getConversation: async () => ({ state: { runState: 'RUN_STATE_IDLE' } }),
        getUserStatus: async () => ({
          pools: { gemini: { remainingFraction: 0.999, resetTime: '2026-12-16T13:00:00Z' } },
        }),
        deleteConversation: async () => {
          // Simulate Antigravity deleting transcript dir on deleteConversation
          rmSync(join(dir, 'brain', convId), { recursive: true, force: true });
        },
      };

      const rec = await runWarmup({
        lsClient: mockClient,
        stateStore: store,
        config: normalizeConfig({ cleanupMode: 'delete' }),
        poolId: 'gemini',
        triggerType: 'auto',
        sleepFn: async () => {},
        pollMs: 1,
        settleMs: 0,
        appDataDir: dir,
      });

      assert.equal(rec.status, 'success');
      assert.equal(rec.cleanupStatus, 'deleted');
      assert.equal(rec.actualModel, 'gemini-4-hydrogen-low');
      assert.deepEqual(rec.tokenUsage, {
        inputTokens: 1200,
        cacheReadTokens: 200,
        newInputTokens: 1000,
        outputTokens: 5,
        totalTokens: 1205,
        steps: 1,
      });
    } finally {
      cleanup();
    }
  });
});
