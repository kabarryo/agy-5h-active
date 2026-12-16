import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

const app = new App({ name: '5h-active', version: '0.1.0' }, {});

let snapshot = null;
let activeTab = 'overview'; // 'overview' | 'history' | 'settings'
let toastMsg = null;
let toastType = 'info';
let busyAction = false;
let isEditingForm = false;
let pollTimer = null;

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtTokens(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '--';
  return Math.round(n).toLocaleString();
}

function fmtTokenUsage(u) {
  if (!u || typeof u.totalTokens !== 'number') return 'Token 消耗: --';
  const cachePart = u.cacheReadTokens > 0 ? ` / 缓存 ${fmtTokens(u.cacheReadTokens)}` : '';
  return `Token 消耗: <strong>${fmtTokens(u.totalTokens)}</strong>（输入 ${fmtTokens(u.inputTokens)}${cachePart} / 输出 ${fmtTokens(u.outputTokens)}）`;
}

function fmtPct(frac) {
  if (typeof frac !== 'number' || !Number.isFinite(frac)) return '--';
  return `${(frac * 100).toFixed(1).replace(/\.0$/, '')}%`;
}

function fmtCountdown(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '--';
  const totalSec = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  if (m > 0) return `${m}m ${String(s).padStart(2, '0')}s`;
  return `${s}s`;
}

function fmtLocalTime(iso) {
  if (!iso) return '--';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '--';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function fmtLocalDateTime(iso) {
  if (!iso) return '--';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '--';
  return d.toLocaleString([], {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function stateBadge(state) {
  switch (state) {
    case 'READY_TO_TRIGGER':
      return { text: '100% 待激活', cls: 'pill-warn' };
    case 'ALREADY_ACTIVE':
      return { text: '计时已激活', cls: 'pill-ok' };
    case 'BUSY':
      return { text: '会话活跃中', cls: 'pill-info' };
    case 'IDLE_GRACE':
      return { text: '闲置缓冲中', cls: 'pill-info' };
    case 'COOLDOWN':
      return { text: '冷却期', cls: 'pill-muted' };
    case 'DAILY_CAP':
      return { text: '已达日上限', cls: 'pill-warn' };
    case 'OUTSIDE_HOURS':
      return { text: '非活跃时段', cls: 'pill-muted' };
    case 'PAUSED':
      return { text: '未开启自动', cls: 'pill-muted' };
    case 'NOT_APPLICABLE':
      return { text: '无 5h 窗口', cls: 'pill-muted' };
    default:
      return { text: state || '未知', cls: 'pill-muted' };
  }
}

function showToast(msg, type = 'info') {
  toastMsg = msg;
  toastType = type;
  render();
  setTimeout(() => {
    if (toastMsg === msg) {
      toastMsg = null;
      render();
    }
  }, 4500);
}

async function callTool(name, args = {}) {
  const res = await app.callServerTool({ name, arguments: args });
  if (res?.isError) {
    const errText = res?.structuredContent?.error || res?.content?.[0]?.text || '操作失败';
    throw new Error(errText);
  }
  return res?.structuredContent || null;
}

async function refreshSnapshot(forcePoll = false) {
  if (busyAction || isEditingForm) return;
  try {
    const data = await callTool(forcePoll ? 'app_refresh_now' : 'app_get_snapshot', {});
    if (data) {
      snapshot = data;
      render();
    }
  } catch (err) {
    if (forcePoll) showToast(`刷新失败: ${err.message}`, 'err');
  }
}

async function saveSettingsPatch(patch) {
  try {
    const data = await callTool('app_update_settings', { patch });
    if (data) {
      snapshot = data;
      render();
    }
  } catch (err) {
    showToast(`保存配置失败: ${err.message}`, 'err');
  }
}

async function handleManualTrigger(poolId, force = false) {
  if (busyAction) return;
  busyAction = true;
  render();
  try {
    const out = await callTool('app_trigger_warmup', { pool: poolId, force });
    if (out?.snapshot) snapshot = out.snapshot;
    const r = out?.result;
    if (r?.status === 'success') {
      showToast(
        `${poolId} 激活成功 (${r.model})，临时会话已${r.cleanupStatus === 'deleted' ? '删除' : r.cleanupStatus}`,
        'info',
      );
    } else {
      showToast(`激活完成 (${r?.status || 'done'}): ${r?.error || ''}`, 'err');
    }
  } catch (err) {
    if (!force && /强制触发/.test(err.message)) {
      showToast(`${err.message}（可点击“强制测试”跳过活跃会话检查）`, 'err');
    } else {
      showToast(`触发失败: ${err.message}`, 'err');
    }
  } finally {
    busyAction = false;
    render();
  }
}

function renderPoolCard(poolId) {
  const pool = snapshot.pools?.[poolId] || { label: poolId, available: false };
  const evalInfo = snapshot.evaluations?.[poolId];
  const poolCfg = snapshot.config.pools?.[poolId] || { autoActivate: false, modelId: '' };
  const pctNum = pool.available && typeof pool.remainingFraction === 'number'
    ? Math.max(0, Math.min(100, pool.remainingFraction * 100))
    : 0;
  const badge = stateBadge(evalInfo?.state);
  const isUnact = evalInfo?.gates?.find((g) => g.id === 'quota_full')?.pass;
  const barCls = !pool.available ? '' : isUnact ? 'full' : 'active';
  const isTriggeringThis = snapshot.monitor.isTriggering && snapshot.monitor.triggeringPool === poolId;

  return `
    <div class="card">
      <div class="card-head">
        <div class="card-title">
          <span>${escapeHtml(pool.label)}</span>
          <span class="pill ${poolCfg.autoActivate ? 'pill-info' : 'pill-muted'}">
            ${poolCfg.autoActivate ? '自动激活' : '只读展示'}
          </span>
        </div>
        <span class="pill ${badge.cls}">${escapeHtml(badge.text)}</span>
      </div>

      <div class="metric-row">
        <div class="metric-big">${fmtPct(pool.remainingFraction)}</div>
        <div class="metric-sub">
          <div>距重置: <strong>${fmtCountdown(evalInfo?.msUntilReset)}</strong></div>
          <div>重置时间: ${fmtLocalTime(pool.resetTime)}</div>
        </div>
      </div>

      <div class="progress">
        <div class="progress-bar ${barCls}" style="width: ${pctNum.toFixed(1)}%"></div>
      </div>

      <div class="meta-line">
        <span class="mono">模型: ${escapeHtml(poolCfg.modelId)}</span>
        <div class="actions">
          <button
            class="btn-sm ${poolId === 'gemini' ? 'btn-primary' : ''}"
            data-action="trigger"
            data-pool="${poolId}"
            ${busyAction || !snapshot.connection.ready || !pool.available ? 'disabled' : ''}
          >
            ${isTriggeringThis ? '激活中...' : '立即激活'}
          </button>
        </div>
      </div>
    </div>
  `;
}

function renderOverview() {
  const geminiEval = snapshot.evaluations?.gemini;
  const conv = snapshot.conversations;
  const gates = geminiEval?.gates || [];

  const runningSummary =
    conv && conv.runningCount > 0
      ? conv.running.map((r) => `• ${escapeHtml(r.title)}`).join('<br/>')
      : '';

  return `
    <div class="grid-2">
      ${renderPoolCard('gemini')}
      ${renderPoolCard('claude')}
    </div>

    <div class="card">
      <div class="card-head">
        <div class="card-title">Gemini 池 5 项触发门禁</div>
        <span class="meta-line">
          ${conv ? (conv.runningCount > 0 ? `运行中会话: ${conv.runningCount}` : '无运行中会话') : '未获取'}
        </span>
      </div>

      <div class="gate-list">
        ${gates
          .map(
            (g) => `
          <div class="gate-item">
            <div class="gate-left">
              <span class="gate-icon ${g.pass ? 'gate-pass' : 'gate-fail'}">${g.pass ? '✓' : '·'}</span>
              <span>${escapeHtml(g.label)}</span>
            </div>
            <div class="gate-detail">${escapeHtml(g.detail)}</div>
          </div>
        `,
          )
          .join('')}
      </div>

      ${runningSummary ? `<div class="banner banner-info" style="margin-top:2px;">当前运行中会话：<br/>${runningSummary}</div>` : ''}
    </div>

    <div class="footer-note">
      <span>上次检查: ${fmtLocalTime(snapshot.monitor.lastPollAt)} · 下次检查: ${fmtLocalTime(snapshot.monitor.nextPollAt)}</span>
      <span>套餐: ${escapeHtml(snapshot.plan?.tierName || snapshot.plan?.teamsTier || '--')}</span>
    </div>
  `;
}

function renderHistory() {
  const items = snapshot.history || [];
  return `
    <div class="card">
      <div class="card-head">
        <div class="card-title">激活历史 (${items.length})</div>
        <button class="btn-sm" data-action="clear-history" ${items.length === 0 ? 'disabled' : ''}>清空记录</button>
      </div>
      ${
        items.length === 0
          ? '<div class="empty">暂无触发记录。当 5h 配额达到 100% 且无活跃会话时，将自动记录于此。</div>'
          : `<div class="history-list">
              ${items
                .map((h) => {
                  const pillCls = h.status === 'success' ? 'pill-ok' : h.status === 'partial' ? 'pill-warn' : 'pill-err';
                  return `
                    <div class="history-item">
                      <div class="card-head">
                        <div>
                          <strong>${escapeHtml(h.pool === 'claude' ? 'Claude 池' : 'Gemini 池')}</strong>
                          <span class="mono" style="margin-left:6px;color:var(--text-2);">${escapeHtml(h.model)}</span>
                        </div>
                        <span class="pill ${pillCls}">${escapeHtml(h.triggerType === 'manual' ? '手动' : '自动')} · ${escapeHtml(h.status)}</span>
                      </div>
                      <div class="meta-line">
                        <span>时间: ${fmtLocalDateTime(h.timestamp)}</span>
                        <span>耗时: ${h.durationMs || 0}ms · 清理: ${escapeHtml(h.cleanupStatus || '--')}</span>
                      </div>
                      <div class="meta-line">
                        <span>配额: ${fmtPct(h.beforeRemaining)} → ${fmtPct(h.afterRemaining)}</span>
                        <span>锁定重置: ${fmtLocalTime(h.afterResetTime || h.beforeResetTime)}</span>
                      </div>
                      <div class="meta-line">
                        <span>${fmtTokenUsage(h.tokenUsage)}</span>
                      </div>
                      ${h.error ? `<div style="color:var(--err-fg);font-size:11.5px;">${escapeHtml(h.error)}</div>` : ''}
                    </div>
                  `;
                })
                .join('')}
            </div>`
      }
    </div>
  `;
}

function renderSettings() {
  const cfg = snapshot.config;
  const geminiModels = snapshot.pools?.gemini?.models || [];
  const claudeModels = snapshot.pools?.claude?.models || [];

  const renderModelSelect = (poolId, currentModel, models) => {
    const opts = models.length > 0
      ? models
      : [{ modelId: currentModel, label: currentModel }];
    const hasCurrent = opts.some((m) => m.modelId === currentModel);
    const list = hasCurrent ? opts : [{ modelId: currentModel, label: currentModel }, ...opts];
    return `
      <select data-setting="pool-model" data-pool="${poolId}">
        ${list
          .map(
            (m) =>
              `<option value="${escapeHtml(m.modelId)}" ${m.modelId === currentModel ? 'selected' : ''}>${escapeHtml(m.label || m.modelId)}</option>`,
          )
          .join('')}
      </select>
    `;
  };

  return `
    <div class="card">
      <div class="card-title">监控与触发策略</div>
      <div class="form-group">
        <div class="field-row">
          <div class="field-label">
            <span class="field-name">启用后台自动激活</span>
            <span class="field-desc">关闭后仅只读监控，不会自动发送激活请求</span>
          </div>
          <input type="checkbox" data-setting="enabled" ${cfg.enabled ? 'checked' : ''} />
        </div>

        <div class="field-row">
          <div class="field-label">
            <span class="field-name">轮询间隔（秒）</span>
            <span class="field-desc">每隔多久检查一次 5h 配额与活跃会话</span>
          </div>
          <select data-setting="pollIntervalSec">
            ${[30, 60, 120, 300]
              .map((v) => `<option value="${v}" ${cfg.pollIntervalSec === v ? 'selected' : ''}>${v} 秒</option>`)
              .join('')}
          </select>
        </div>

        <div class="field-row">
          <div class="field-label">
            <span class="field-name">无活跃会话闲置缓冲（分钟）</span>
            <span class="field-desc">无运行中会话后额外等待的空闲时间（0 = 立即）</span>
          </div>
          <select data-setting="idleGraceMinutes">
            ${[0, 1, 2, 5, 10, 15]
              .map((v) => `<option value="${v}" ${cfg.idleGraceMinutes === v ? 'selected' : ''}>${v} 分钟</option>`)
              .join('')}
          </select>
        </div>

        <div class="field-row">
          <div class="field-label">
            <span class="field-name">限制活跃时段</span>
            <span class="field-desc">关闭为 24h 全天运行；开启后仅在指定本地时段自动激活</span>
          </div>
          <input type="checkbox" data-setting="activeHoursEnabled" ${cfg.activeHours.enabled ? 'checked' : ''} />
        </div>

        ${
          cfg.activeHours.enabled
            ? `
          <div class="field-row">
            <div class="field-label">
              <span class="field-name">活跃时段起止</span>
              <span class="field-desc">支持跨午夜时段（例如 22:00 到 08:00）</span>
            </div>
            <div class="time-pair">
              <input type="time" data-setting="activeHoursStart" value="${escapeHtml(cfg.activeHours.start)}" />
              <span>–</span>
              <input type="time" data-setting="activeHoursEnd" value="${escapeHtml(cfg.activeHours.end)}" />
            </div>
          </div>
        `
            : ''
        }

        <div class="field-row">
          <div class="field-label">
            <span class="field-name">临时会话清理方式</span>
            <span class="field-desc">激活请求完成后对临时会话的处理方式</span>
          </div>
          <select data-setting="cleanupMode">
            <option value="delete" ${cfg.cleanupMode === 'delete' ? 'selected' : ''}>自动删除（推荐）</option>
            <option value="archive" ${cfg.cleanupMode === 'archive' ? 'selected' : ''}>自动归档</option>
            <option value="keep" ${cfg.cleanupMode === 'keep' ? 'selected' : ''}>保留不清理</option>
          </select>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-title">配额池与模型配置</div>
      <div class="form-group">
        <div class="field-row">
          <div class="field-label">
            <span class="field-name">Gemini 池自动激活</span>
            <span class="field-desc">Neon / Carbon / Hydrogen / Orchestrator 共享 5h 窗口</span>
          </div>
          <input type="checkbox" data-setting="pool-auto" data-pool="gemini" ${cfg.pools.gemini.autoActivate ? 'checked' : ''} />
        </div>
        <div class="field-row">
          <div class="field-label">
            <span class="field-name">Gemini 激活模型</span>
            <span class="field-desc">默认使用成本最低的 Gemini 4 Hydrogen (Low)</span>
          </div>
          ${renderModelSelect('gemini', cfg.pools.gemini.modelId, geminiModels)}
        </div>

        <div class="field-row">
          <div class="field-label">
            <span class="field-name">Claude 池自动激活</span>
            <span class="field-desc">Opus / Sonnet 独立 5h 窗口（默认仅只读展示）</span>
          </div>
          <input type="checkbox" data-setting="pool-auto" data-pool="claude" ${cfg.pools.claude.autoActivate ? 'checked' : ''} />
        </div>
        <div class="field-row">
          <div class="field-label">
            <span class="field-name">Claude 激活模型</span>
            <span class="field-desc">开启 Claude 池自动激活时使用的模型</span>
          </div>
          ${renderModelSelect('claude', cfg.pools.claude.modelId, claudeModels)}
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-title">防循环安全保护</div>
      <div class="form-group">
        <div class="field-row">
          <div class="field-label">
            <span class="field-name">冷却时间（分钟）</span>
            <span class="field-desc">单池触发一次后的最小冷却间隔</span>
          </div>
          <input type="number" min="1" max="240" data-setting="cooldownMinutes" value="${cfg.cooldownMinutes}" />
        </div>
        <div class="field-row">
          <div class="field-label">
            <span class="field-name">24 小时最大自动触发次数</span>
            <span class="field-desc">防止异常情况下重复触发（理论每天最多 4.8 个 5h 窗口）</span>
          </div>
          <input type="number" min="1" max="24" data-setting="maxTriggersPerDay" value="${cfg.maxTriggersPerDay}" />
        </div>
      </div>
    </div>
  `;
}

function render() {
  const root = document.getElementById('root');
  if (!snapshot) {
    root.innerHTML = '<div class="empty">正在加载 5h 配额状态...</div>';
    return;
  }

  const connOk = snapshot.connection.ready && !snapshot.connection.error;
  const headerPill = !connOk
    ? { cls: 'pill-err', text: '连接异常' }
    : snapshot.monitor.isTriggering
      ? { cls: 'pill-warn', text: '正在激活...' }
      : snapshot.config.enabled
        ? { cls: 'pill-ok', text: '监控中' }
        : { cls: 'pill-muted', text: '已暂停' };

  root.innerHTML = `
    <div class="topbar">
      <div class="brand">
        <span class="brand-title">5h 配额激活</span>
        <span class="pill ${headerPill.cls}"><span class="dot"></span>${headerPill.text}</span>
      </div>
      <div class="actions">
        <button class="btn-sm" data-action="toggle-enabled">
          ${snapshot.config.enabled ? '暂停' : '启用'}
        </button>
        <button class="btn-sm" data-action="refresh" ${busyAction ? 'disabled' : ''}>刷新</button>
      </div>
    </div>

    ${snapshot.connection.error ? `<div class="banner banner-err">${escapeHtml(snapshot.connection.error)}</div>` : ''}
    ${toastMsg ? `<div class="banner ${toastType === 'err' ? 'banner-err' : 'banner-info'}">${escapeHtml(toastMsg)}</div>` : ''}

    <div class="tabs">
      <button class="tab-btn ${activeTab === 'overview' ? 'active' : ''}" data-tab="overview">监控状态</button>
      <button class="tab-btn ${activeTab === 'history' ? 'active' : ''}" data-tab="history">触发记录</button>
      <button class="tab-btn ${activeTab === 'settings' ? 'active' : ''}" data-tab="settings">参数设置</button>
    </div>

    ${activeTab === 'overview' ? renderOverview() : activeTab === 'history' ? renderHistory() : renderSettings()}
  `;
}

document.addEventListener('click', (e) => {
  const target = e.target.closest('[data-tab], [data-action]');
  if (!target) return;

  const tab = target.getAttribute('data-tab');
  if (tab) {
    activeTab = tab;
    render();
    return;
  }

  const action = target.getAttribute('data-action');
  if (action === 'refresh') {
    void refreshSnapshot(true);
  } else if (action === 'toggle-enabled' && snapshot) {
    void saveSettingsPatch({ enabled: !snapshot.config.enabled });
  } else if (action === 'trigger') {
    const pool = target.getAttribute('data-pool') || 'gemini';
    void handleManualTrigger(pool, false);
  } else if (action === 'clear-history') {
    void callTool('app_clear_history', {}).then((data) => {
      if (data) snapshot = data;
      render();
    });
  }
});

document.addEventListener('focusin', (e) => {
  if (e.target.matches('input, select')) isEditingForm = true;
});

document.addEventListener('focusout', (e) => {
  if (e.target.matches('input, select')) {
    setTimeout(() => {
      isEditingForm = false;
    }, 150);
  }
});

document.addEventListener('change', (e) => {
  const el = e.target;
  const key = el.getAttribute?.('data-setting');
  if (!key || !snapshot) return;

  if (key === 'enabled') {
    void saveSettingsPatch({ enabled: el.checked });
  } else if (key === 'pollIntervalSec') {
    void saveSettingsPatch({ pollIntervalSec: Number(el.value) });
  } else if (key === 'idleGraceMinutes') {
    void saveSettingsPatch({ idleGraceMinutes: Number(el.value) });
  } else if (key === 'activeHoursEnabled') {
    void saveSettingsPatch({ activeHours: { enabled: el.checked } });
  } else if (key === 'activeHoursStart') {
    void saveSettingsPatch({ activeHours: { start: el.value } });
  } else if (key === 'activeHoursEnd') {
    void saveSettingsPatch({ activeHours: { end: el.value } });
  } else if (key === 'cleanupMode') {
    void saveSettingsPatch({ cleanupMode: el.value });
  } else if (key === 'cooldownMinutes') {
    void saveSettingsPatch({ cooldownMinutes: Number(el.value) });
  } else if (key === 'maxTriggersPerDay') {
    void saveSettingsPatch({ maxTriggersPerDay: Number(el.value) });
  } else if (key === 'pool-auto') {
    const pool = el.getAttribute('data-pool');
    void saveSettingsPatch({ pools: { [pool]: { autoActivate: el.checked } } });
  } else if (key === 'pool-model') {
    const pool = el.getAttribute('data-pool');
    void saveSettingsPatch({ pools: { [pool]: { modelId: el.value } } });
  }
});

// Register handlers BEFORE connect() per MCP Apps spec
app.ontoolinput = () => {
  if (!snapshot) render();
};

app.ontoolresult = (result) => {
  if (result?.structuredContent) {
    snapshot = result.structuredContent.snapshot || result.structuredContent;
    render();
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function init() {
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

  if (!snapshot) {
    await refreshSnapshot(false);
  }

  pollTimer = setInterval(() => {
    void refreshSnapshot(false);
  }, 5000);
}

void init();
