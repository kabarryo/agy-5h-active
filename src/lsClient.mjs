const DEFAULT_TIMEOUT_MS = 10_000;

export function parseUserStatus(payload) {
  const userStatus = payload?.userStatus || {};
  const configs = Array.isArray(userStatus?.cascadeModelConfigData?.clientModelConfigs)
    ? userStatus.cascadeModelConfigData.clientModelConfigs
    : [];

  const pools = {
    gemini: {
      id: 'gemini',
      label: 'Gemini 池',
      available: false,
      remainingFraction: null,
      resetTime: null,
      models: [],
    },
    claude: {
      id: 'claude',
      label: 'Claude 池',
      available: false,
      remainingFraction: null,
      resetTime: null,
      models: [],
    },
  };

  for (const cfg of configs) {
    const modelId = typeof cfg?.modelId === 'string' ? cfg.modelId : '';
    const label = typeof cfg?.label === 'string' ? cfg.label : modelId;
    if (!modelId) continue;

    let poolKey = null;
    if (modelId.startsWith('gemini-')) {
      poolKey = 'gemini';
    } else if (modelId.startsWith('claude-')) {
      poolKey = 'claude';
    }
    if (!poolKey) continue;

    const pool = pools[poolKey];
    pool.models.push({ modelId, label });

    const qi = cfg?.quotaInfo;
    if (qi && typeof qi.remainingFraction === 'number' && Number.isFinite(qi.remainingFraction)) {
      if (!pool.available) {
        pool.available = true;
        pool.remainingFraction = qi.remainingFraction;
        pool.resetTime = typeof qi.resetTime === 'string' && qi.resetTime ? qi.resetTime : null;
      }
    }
  }

  const tierId = userStatus?.userTier?.id || '';
  const tierName = userStatus?.userTier?.name || '';
  const teamsTier = userStatus?.planStatus?.planInfo?.teamsTier || '';
  const supports5hWindow = pools.gemini.available || pools.claude.available;

  return {
    plan: {
      tierId,
      tierName,
      teamsTier,
      supports5hWindow,
    },
    pools,
  };
}

export class LsClient {
  constructor(options = {}) {
    this.getAddress = options.getAddress || (() => process.env.ANTIGRAVITY_LS_ADDRESS || '');
    this.getCsrfToken = options.getCsrfToken || (() => process.env.ANTIGRAVITY_CSRF_TOKEN || '');
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
  }

  getConnectionInfo() {
    const address = this.getAddress();
    const csrfToken = this.getCsrfToken();
    return {
      address: address || null,
      hasAddress: Boolean(address),
      hasCsrfToken: Boolean(csrfToken),
      ready: Boolean(address && csrfToken),
    };
  }

  async _postRpc(servicePath, method, body, csrfHeaderName) {
    const address = this.getAddress();
    const csrfToken = this.getCsrfToken();
    if (!address || !csrfToken) {
      throw new Error(
        'Missing ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN in process environment.',
      );
    }

    const base = address.startsWith('http://') || address.startsWith('https://')
      ? address
      : `http://${address}`;
    const url = `${base}/${servicePath}/${method}`;

    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        [csrfHeaderName]: csrfToken,
      },
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text };
    }

    if (!res.ok) {
      const msg = json?.message || json?.code || `HTTP ${res.status}`;
      const err = new Error(`${method} failed (${res.status}): ${msg}`);
      err.status = res.status;
      err.body = json;
      throw err;
    }

    return json;
  }

  async getUserStatus() {
    const raw = await this._postRpc(
      'exa.language_server_pb.LanguageServerService',
      'GetUserStatus',
      {},
      'x-codeium-csrf-token',
    );
    return parseUserStatus(raw);
  }

  async listConversations(pageSize = 50) {
    const res = await this._postRpc(
      'product.v1.ConversationService',
      'ListConversations',
      { pageSize, includeArchived: false },
      'x-antigravity-csrf-token',
    );
    return Array.isArray(res?.conversations) ? res.conversations : [];
  }

  async createConversation({ title, model, tags, prompt }) {
    const res = await this._postRpc(
      'product.v1.ConversationService',
      'CreateConversation',
      {
        title,
        model,
        tags,
        prompt: [{ text: prompt }],
      },
      'x-antigravity-csrf-token',
    );
    return res?.conversation || res;
  }

  async getConversation(conversationId) {
    return this._postRpc(
      'product.v1.ConversationService',
      'GetConversation',
      { conversationId },
      'x-antigravity-csrf-token',
    );
  }

  async archiveConversation(conversationId) {
    return this._postRpc(
      'product.v1.ConversationService',
      'UpdateConversation',
      {
        conversationId,
        annotations: { archived: true },
      },
      'x-antigravity-csrf-token',
    );
  }

  async deleteConversation(conversationId) {
    return this._postRpc(
      'product.v1.ConversationService',
      'DeleteConversation',
      { conversationId },
      'x-antigravity-csrf-token',
    );
  }
}
