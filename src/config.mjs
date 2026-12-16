export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  pollIntervalSec: 60,
  idleGraceMinutes: 2,
  activeHours: {
    enabled: false,
    start: '07:00',
    end: '23:00',
  },
  cleanupMode: 'delete', // 'delete' | 'archive' | 'keep'
  cooldownMinutes: 15,
  maxTriggersPerDay: 6,
  warmupPrompt: 'Reply with only: 1',
  pools: {
    gemini: {
      autoActivate: true,
      modelId: 'gemini-4-hydrogen-low',
    },
    claude: {
      autoActivate: false,
      modelId: 'claude-sonnet-5-5-low',
    },
  },
});

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const CLEANUP_MODES = new Set(['delete', 'archive', 'keep']);

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function validHHMM(val, fallback) {
  return typeof val === 'string' && HHMM_RE.test(val.trim()) ? val.trim() : fallback;
}

function validModelId(val, fallback) {
  if (typeof val !== 'string') return fallback;
  const trimmed = val.trim();
  return trimmed.length > 0 && trimmed.length <= 128 ? trimmed : fallback;
}

export function normalizeConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const ah = src.activeHours && typeof src.activeHours === 'object' ? src.activeHours : {};
  const pools = src.pools && typeof src.pools === 'object' ? src.pools : {};
  const gemini = pools.gemini && typeof pools.gemini === 'object' ? pools.gemini : {};
  const claude = pools.claude && typeof pools.claude === 'object' ? pools.claude : {};

  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_CONFIG.enabled,
    pollIntervalSec: clampInt(src.pollIntervalSec, 30, 600, DEFAULT_CONFIG.pollIntervalSec),
    idleGraceMinutes: clampInt(src.idleGraceMinutes, 0, 60, DEFAULT_CONFIG.idleGraceMinutes),
    activeHours: {
      enabled: typeof ah.enabled === 'boolean' ? ah.enabled : DEFAULT_CONFIG.activeHours.enabled,
      start: validHHMM(ah.start, DEFAULT_CONFIG.activeHours.start),
      end: validHHMM(ah.end, DEFAULT_CONFIG.activeHours.end),
    },
    cleanupMode: CLEANUP_MODES.has(src.cleanupMode) ? src.cleanupMode : DEFAULT_CONFIG.cleanupMode,
    cooldownMinutes: clampInt(src.cooldownMinutes, 1, 240, DEFAULT_CONFIG.cooldownMinutes),
    maxTriggersPerDay: clampInt(src.maxTriggersPerDay, 1, 24, DEFAULT_CONFIG.maxTriggersPerDay),
    warmupPrompt:
      typeof src.warmupPrompt === 'string' && src.warmupPrompt.trim().length > 0 && src.warmupPrompt.trim().length <= 200
        ? src.warmupPrompt.trim()
        : DEFAULT_CONFIG.warmupPrompt,
    pools: {
      gemini: {
        autoActivate:
          typeof gemini.autoActivate === 'boolean'
            ? gemini.autoActivate
            : DEFAULT_CONFIG.pools.gemini.autoActivate,
        modelId: validModelId(gemini.modelId, DEFAULT_CONFIG.pools.gemini.modelId),
      },
      claude: {
        autoActivate:
          typeof claude.autoActivate === 'boolean'
            ? claude.autoActivate
            : DEFAULT_CONFIG.pools.claude.autoActivate,
        modelId: validModelId(claude.modelId, DEFAULT_CONFIG.pools.claude.modelId),
      },
    },
  };
}

export function mergeConfig(current, patch) {
  const base = normalizeConfig(current);
  const p = patch && typeof patch === 'object' ? patch : {};
  return normalizeConfig({
    ...base,
    ...p,
    activeHours: {
      ...base.activeHours,
      ...(p.activeHours && typeof p.activeHours === 'object' ? p.activeHours : {}),
    },
    pools: {
      gemini: {
        ...base.pools.gemini,
        ...(p.pools?.gemini && typeof p.pools.gemini === 'object' ? p.pools.gemini : {}),
      },
      claude: {
        ...base.pools.claude,
        ...(p.pools?.claude && typeof p.pools.claude === 'object' ? p.pools.claude : {}),
      },
    },
  });
}
