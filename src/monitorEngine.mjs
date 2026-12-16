import { mergeConfig } from './config.mjs';
import { cleanupOrphans, runWarmup } from './warmupRunner.mjs';

const UNACTIVATED_FRACTION_THRESHOLD = 0.999999;
// Unactivated 5h window floats at now + 5h (18,000,000ms). Treat >= 4h55m as unactivated.
const UNACTIVATED_MIN_RESET_MS = (5 * 60 - 5) * 60_000;
const DAY_MS = 24 * 60 * 60_000;

function parseHHMMToMinutes(str) {
  const [h, m] = String(str).split(':').map(Number);
  return h * 60 + m;
}

export function isWithinActiveHours(date, activeHours) {
  if (!activeHours?.enabled) return true;
  const nowMin = date.getHours() * 60 + date.getMinutes();
  const startMin = parseHHMMToMinutes(activeHours.start);
  const endMin = parseHHMMToMinutes(activeHours.end);

  if (startMin === endMin) return true;
  if (startMin < endMin) {
    return nowMin >= startMin && nowMin < endMin;
  }
  // Overnight window, e.g., 22:00 -> 08:00
  return nowMin >= startMin || nowMin < endMin;
}

export function isPoolUnactivated(poolData, prevObserved, nowMs) {
  if (!poolData?.available || typeof poolData.remainingFraction !== 'number') {
    return { unactivated: false, reason: 'unavailable', msUntilReset: null };
  }

  const resetMs = poolData.resetTime ? Date.parse(poolData.resetTime) : NaN;
  const msUntilReset = Number.isFinite(resetMs) ? Math.max(0, resetMs - nowMs) : null;

  if (poolData.remainingFraction < UNACTIVATED_FRACTION_THRESHOLD) {
    return { unactivated: false, reason: 'quota_below_100', msUntilReset };
  }

  // remainingFraction is 100% (=== 1.0)
  if (msUntilReset === null) {
    return { unactivated: true, reason: 'full_no_reset_time', msUntilReset: null };
  }

  if (msUntilReset >= UNACTIVATED_MIN_RESET_MS) {
    return { unactivated: true, reason: 'full_sliding_5h', msUntilReset };
  }

  // Fallback check: did resetTime slide forward compared to previous observation?
  if (prevObserved?.lastObservedResetTime && poolData.resetTime) {
    const prevReset = Date.parse(prevObserved.lastObservedResetTime);
    if (Number.isFinite(prevReset) && resetMs - prevReset >= 15_000) {
      return { unactivated: true, reason: 'full_reset_advancing', msUntilReset };
    }
  }

  return { unactivated: false, reason: 'already_locked', msUntilReset };
}

export function analyzeConversations(conversations, nowMs, idleGraceMinutes, ignoreIds = new Set()) {
  const running = [];
  let latestUpdateMs = null;

  for (const conv of conversations || []) {
    const id = conv?.id;
    if (!id || ignoreIds.has(id)) continue;

    const tags = Array.isArray(conv?.metadata?.tags) ? conv.metadata.tags : [];
    const title = conv?.annotations?.title || conv?.state?.summary || id.slice(0, 8);
    if (tags.includes('5h-active') || String(title).startsWith('[5h-active]')) {
      continue;
    }

    const runState = conv?.state?.runState || 'RUN_STATE_IDLE';
    if (runState === 'RUN_STATE_RUNNING' || runState === 'RUN_STATE_CANCELLING') {
      running.push({ id, title: String(title).slice(0, 80), runState });
    }

    const updateMs = conv?.state?.updateTime ? Date.parse(conv.state.updateTime) : NaN;
    if (Number.isFinite(updateMs)) {
      if (latestUpdateMs === null || updateMs > latestUpdateMs) {
        latestUpdateMs = updateMs;
      }
    }
  }

  const graceMs = Math.max(0, Number(idleGraceMinutes || 0)) * 60_000;
  const idleForMs = latestUpdateMs !== null ? Math.max(0, nowMs - latestUpdateMs) : null;
  const remainingGraceMs =
    running.length === 0 && idleForMs !== null && idleForMs < graceMs
      ? graceMs - idleForMs
      : 0;

  return {
    runningCount: running.length,
    running,
    latestUpdateTime: latestUpdateMs !== null ? new Date(latestUpdateMs).toISOString() : null,
    idleForMs,
    remainingGraceMs,
    isIdle: running.length === 0 && remainingGraceMs === 0,
  };
}

export function evaluatePoolGates({
  config,
  poolId,
  poolData,
  prevObserved,
  convAnalysis,
  history,
  runtimePoolState,
  now = new Date(),
}) {
  const nowMs = now.getTime();
  const poolCfg = config.pools?.[poolId] || { autoActivate: false, modelId: '' };

  // Gate 1: Enabled
  const gate1Pass = Boolean(config.enabled && poolCfg.autoActivate);
  const gate1 = {
    id: 'enabled',
    label: '监控开关',
    pass: gate1Pass,
    detail: !config.enabled ? '全局已暂停' : poolCfg.autoActivate ? '已开启自动激活' : '该池仅只读展示',
  };

  // Gate 2: Active hours
  const gate2Pass = isWithinActiveHours(now, config.activeHours);
  const gate2 = {
    id: 'active_hours',
    label: '活跃时段',
    pass: gate2Pass,
    detail: config.activeHours.enabled
      ? `${config.activeHours.start}–${config.activeHours.end}${gate2Pass ? ' (时段内)' : ' (时段外)'}`
      : '24 小时全天运行',
  };

  // Gate 3: Cooldown & 24h cap
  const cooldownMs = config.cooldownMinutes * 60_000;
  const lastAttemptMs = runtimePoolState?.lastAttemptAt
    ? Date.parse(runtimePoolState.lastAttemptAt)
    : NaN;
  const cooldownRemainingMs =
    Number.isFinite(lastAttemptMs) && nowMs - lastAttemptMs < cooldownMs
      ? cooldownMs - (nowMs - lastAttemptMs)
      : 0;

  const autoCount24h = (history || []).filter((item) => {
    if (item.pool !== poolId || item.triggerType !== 'auto') return false;
    const ts = Date.parse(item.timestamp);
    return Number.isFinite(ts) && nowMs - ts < DAY_MS;
  }).length;

  const capReached = autoCount24h >= config.maxTriggersPerDay;
  const gate3Pass = cooldownRemainingMs === 0 && !capReached;
  let gate3Detail = `近 24h 已触发 ${autoCount24h}/${config.maxTriggersPerDay} 次`;
  if (cooldownRemainingMs > 0) {
    gate3Detail = `冷却中 (剩余 ${Math.ceil(cooldownRemainingMs / 60_000)} 分钟)`;
  } else if (capReached) {
    gate3Detail = `已达 24h 上限 (${autoCount24h}/${config.maxTriggersPerDay})`;
  }
  const gate3 = {
    id: 'safety',
    label: '冷却与日上限',
    pass: gate3Pass,
    detail: gate3Detail,
    cooldownRemainingMs,
    autoCount24h,
  };

  // Gate 4: Quota 100% & unactivated
  const unact = isPoolUnactivated(poolData, prevObserved, nowMs);
  let gate4Detail = '当前账号无 5h 配额窗口';
  if (poolData?.available) {
    const pct = (poolData.remainingFraction * 100).toFixed(1).replace(/\.0$/, '');
    if (unact.unactivated) {
      gate4Detail = `100% 未激活 (待锁定 5h 计时)`;
    } else if (unact.reason === 'already_locked') {
      gate4Detail = `${pct}% (窗口已锁定计时中)`;
    } else {
      gate4Detail = `剩余 ${pct}% (计时已激活)`;
    }
  }
  const gate4 = {
    id: 'quota_full',
    label: '5h 配额 100% 未激活',
    pass: unact.unactivated,
    detail: gate4Detail,
    reason: unact.reason,
    msUntilReset: unact.msUntilReset,
  };

  // Gate 5: No active conversations + idle grace
  const gate5Pass = Boolean(convAnalysis?.isIdle);
  let gate5Detail = '当前无活跃会话，已满足空闲条件';
  if (!convAnalysis) {
    gate5Detail = '尚未获取会话状态';
  } else if (convAnalysis.runningCount > 0) {
    gate5Detail = `${convAnalysis.runningCount} 个会话正在运行中`;
  } else if (convAnalysis.remainingGraceMs > 0) {
    gate5Detail = `闲置缓冲中 (剩余 ${Math.ceil(convAnalysis.remainingGraceMs / 1000)}s)`;
  }
  const gate5 = {
    id: 'idle',
    label: '无活跃会话',
    pass: gate5Pass,
    detail: gate5Detail,
  };

  const gates = [gate1, gate2, gate3, gate4, gate5];
  const shouldTrigger = gates.every((g) => g.pass);

  let state = 'READY_TO_TRIGGER';
  if (!gate1Pass) state = 'PAUSED';
  else if (!poolData?.available) state = 'NOT_APPLICABLE';
  else if (!gate4.pass) state = 'ALREADY_ACTIVE';
  else if (!gate2Pass) state = 'OUTSIDE_HOURS';
  else if (!gate3Pass) state = cooldownRemainingMs > 0 ? 'COOLDOWN' : 'DAILY_CAP';
  else if (!gate5Pass) state = convAnalysis?.runningCount > 0 ? 'BUSY' : 'IDLE_GRACE';

  return {
    poolId,
    state,
    shouldTrigger,
    gates,
    msUntilReset: unact.msUntilReset,
    autoCount24h,
    cooldownRemainingMs,
  };
}

export class MonitorEngine {
  constructor({ lsClient, stateStore, nowFn = () => new Date(), sleepFn = undefined }) {
    this.lsClient = lsClient;
    this.stateStore = stateStore;
    this.nowFn = nowFn;
    this.sleepFn = sleepFn;
    this.config = stateStore.loadConfig();
    this.timer = null;
    this.running = false;
    this.isPolling = false;
    this.isTriggering = false;
    this.triggeringPool = null;
    this.lastPollAt = null;
    this.nextPollAt = null;
    this.lastError = null;
    this.lastUserStatus = null;
    this.lastConvAnalysis = null;
    this.lastEvaluations = { gemini: null, claude: null };
  }

  start() {
    if (this.running) return;
    this.running = true;
    // Run an immediate poll (non-blocking)
    void this._loopTick();
  }

  stop() {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.nextPollAt = null;
  }

  _scheduleNext() {
    if (!this.running) return;
    if (this.timer) clearTimeout(this.timer);
    const delayMs = this.config.pollIntervalSec * 1000;
    this.nextPollAt = new Date(Date.now() + delayMs).toISOString();
    this.timer = setTimeout(() => {
      void this._loopTick();
    }, delayMs);
    if (typeof this.timer.unref === 'function') {
      this.timer.unref();
    }
  }

  async _loopTick() {
    if (!this.running) return;
    try {
      await this.pollNow({ allowAutoTrigger: true });
    } catch {
      // Error already captured in this.lastError
    } finally {
      this._scheduleNext();
    }
  }

  async pollNow({ allowAutoTrigger = true } = {}) {
    if (this.isPolling) return this.getSnapshot();
    this.isPolling = true;
    try {
      const now = this.nowFn();
      const nowMs = now.getTime();
      this.lastPollAt = now.toISOString();

      const conn = this.lsClient.getConnectionInfo();
      if (!conn.ready) {
        this.lastError =
          '未检测到本地 Antigravity Language Server 环境变量 (ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN)。';
        return this.getSnapshot();
      }

      // Clean up any orphaned warmup conversations opportunistically
      await cleanupOrphans({ lsClient: this.lsClient, stateStore: this.stateStore, nowMs }).catch(() => {});

      const [userStatus, conversations] = await Promise.all([
        this.lsClient.getUserStatus(),
        this.lsClient.listConversations(50),
      ]);

      this.lastError = null;
      this.lastUserStatus = userStatus;
      this.lastConvAnalysis = analyzeConversations(
        conversations,
        nowMs,
        this.config.idleGraceMinutes,
      );

      const runtimeState = this.stateStore.loadRuntimeState();
      const history = this.stateStore.readHistory(200);

      for (const poolId of ['gemini', 'claude']) {
        const poolData = userStatus.pools[poolId];
        const prevObserved = runtimeState.pools[poolId];
        const evaluation = evaluatePoolGates({
          config: this.config,
          poolId,
          poolData,
          prevObserved,
          convAnalysis: this.lastConvAnalysis,
          history,
          runtimePoolState: prevObserved,
          now,
        });
        this.lastEvaluations[poolId] = evaluation;

        // Update observed resetTime for sliding-window detection
        runtimeState.pools[poolId] = {
          ...prevObserved,
          lastObservedResetTime: poolData?.resetTime || prevObserved?.lastObservedResetTime || null,
          lastObservedAt: now.toISOString(),
        };
      }
      this.stateStore.saveRuntimeState(runtimeState);

      if (allowAutoTrigger && !this.isTriggering) {
        for (const poolId of ['gemini', 'claude']) {
          if (this.lastEvaluations[poolId]?.shouldTrigger) {
            await this._executeWarmup(poolId, 'auto');
            // Trigger at most one pool per poll cycle to keep things gentle
            break;
          }
        }
      }

      return this.getSnapshot();
    } catch (err) {
      this.lastError = err?.message || String(err);
      return this.getSnapshot();
    } finally {
      this.isPolling = false;
    }
  }

  async _executeWarmup(poolId, triggerType) {
    if (this.isTriggering) {
      throw new Error(`已有激活任务正在执行中 (${this.triggeringPool})`);
    }
    this.isTriggering = true;
    this.triggeringPool = poolId;

    // Record attempt timestamp upfront so cooldown engages even on failure
    const runtimeState = this.stateStore.loadRuntimeState();
    runtimeState.pools[poolId] = {
      ...runtimeState.pools[poolId],
      lastAttemptAt: this.nowFn().toISOString(),
    };
    this.stateStore.saveRuntimeState(runtimeState);

    try {
      const beforePool = this.lastUserStatus?.pools?.[poolId] || null;
      const result = await runWarmup({
        lsClient: this.lsClient,
        stateStore: this.stateStore,
        config: this.config,
        poolId,
        triggerType,
        beforePool,
        sleepFn: this.sleepFn,
      });

      // Refresh local snapshot after warmup
      try {
        await this.pollNow({ allowAutoTrigger: false });
      } catch {
        // non-fatal
      }

      return result;
    } finally {
      this.isTriggering = false;
      this.triggeringPool = null;
    }
  }

  async triggerManual(poolId = 'gemini', { force = false } = {}) {
    if (poolId !== 'gemini' && poolId !== 'claude') {
      throw new Error(`Unsupported pool: ${poolId}`);
    }
    if (this.isTriggering) {
      throw new Error(`已有激活任务正在执行中 (${this.triggeringPool})`);
    }

    // Refresh first so we have accurate pre-trigger state
    await this.pollNow({ allowAutoTrigger: false });

    const conn = this.lsClient.getConnectionInfo();
    if (!conn.ready) {
      throw new Error(this.lastError || 'Language Server 未连接');
    }

    const conv = this.lastConvAnalysis;
    if (!force && conv && conv.runningCount > 0) {
      throw new Error(`当前有 ${conv.runningCount} 个活跃会话正在运行，如需强制测试请勾选强制触发。`);
    }

    const result = await this._executeWarmup(poolId, 'manual');
    return { result, snapshot: this.getSnapshot() };
  }

  updateConfig(patch) {
    this.config = this.stateStore.saveConfig(mergeConfig(this.config, patch));
    // Re-schedule timer with new interval if running
    if (this.running) {
      this._scheduleNext();
    }
    // Re-evaluate gates with cached data immediately
    if (this.lastUserStatus) {
      const runtimeState = this.stateStore.loadRuntimeState();
      const history = this.stateStore.readHistory(200);
      const now = this.nowFn();
      for (const poolId of ['gemini', 'claude']) {
        this.lastEvaluations[poolId] = evaluatePoolGates({
          config: this.config,
          poolId,
          poolData: this.lastUserStatus.pools[poolId],
          prevObserved: runtimeState.pools[poolId],
          convAnalysis: this.lastConvAnalysis,
          history,
          runtimePoolState: runtimeState.pools[poolId],
          now,
        });
      }
    }
    return this.getSnapshot();
  }

  clearHistory() {
    this.stateStore.clearHistory();
    return this.getSnapshot();
  }

  getSnapshot() {
    const conn = this.lsClient.getConnectionInfo();
    const history = this.stateStore.readHistory(50);
    const runtimeState = this.stateStore.loadRuntimeState();
    return {
      generatedAt: this.nowFn().toISOString(),
      connection: {
        ready: conn.ready,
        address: conn.address,
        error: this.lastError,
      },
      monitor: {
        running: this.running,
        isPolling: this.isPolling,
        isTriggering: this.isTriggering,
        triggeringPool: this.triggeringPool,
        lastPollAt: this.lastPollAt,
        nextPollAt: this.nextPollAt,
        pendingCleanupCount: runtimeState.pendingCleanupIds?.length || 0,
      },
      plan: this.lastUserStatus?.plan || null,
      pools: this.lastUserStatus?.pools || {
        gemini: { id: 'gemini', label: 'Gemini 池', available: false, remainingFraction: null, resetTime: null, models: [] },
        claude: { id: 'claude', label: 'Claude 池', available: false, remainingFraction: null, resetTime: null, models: [] },
      },
      conversations: this.lastConvAnalysis,
      evaluations: this.lastEvaluations,
      config: this.config,
      history,
    };
  }
}
