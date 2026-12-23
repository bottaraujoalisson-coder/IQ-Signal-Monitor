import type {
  AccountBalanceResponse,
  AccountMode,
  AccountModeResponse,
  AvailableAssetsResponse,
  Candle,
  ConnectRequest,
  ConnectResponse,
  MonitorActionResponse,
  MonitorStartRequest,
  ScriptEvaluationResult,
  SignalItem,
  StatusResponse,
  TelegramDetectResponse,
  TelegramSendRequest,
  TelegramTestRequest,
  TelegramTestResponse,
} from '../types';
import { formatNetworkError, normalizeBackendUrl } from './strategy';

const DEFAULT_TIMEOUT_MS = 18000;

export class ApiRequestError extends Error {
  public readonly status?: number;
  public readonly suggestedChatId?: string;

  constructor(message: string, status?: number, suggestedChatId?: string) {
    super(message);
    this.name = 'ApiRequestError';
    this.status = status;
    this.suggestedChatId = suggestedChatId;
  }
}

export interface ScriptValidateResponse {
  ok: boolean;
  result: ScriptEvaluationResult;
  bars_used: number;
  source: 'live_session' | 'custom_candles' | 'synthetic_backtest';
}

export interface HealthResponse {
  ok: boolean;
  status: string;
  read_only: boolean;
  max_monitors: number;
  active_sessions: number;
  uptime_seconds: number;
}

async function requestJson<T>(
  rawBackendUrl: string,
  endpoint: string,
  options: RequestInit = {},
  sessionToken?: string | null,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<T> {
  const normalized = normalizeBackendUrl(rawBackendUrl);
  if (!normalized.ok) {
    throw new ApiRequestError(normalized.error);
  }

  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(), timeoutMs);
  const fullUrl = `${normalized.url}${endpoint}`;

  const authHeader: Record<string, string> = sessionToken
    ? { Authorization: `Bearer ${sessionToken}` }
    : {};

  try {
    const response = await fetch(fullUrl, {
      ...options,
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...authHeader,
        ...(options.headers ?? {}),
      },
    });

    const contentType = response.headers.get('content-type') ?? '';
    let payload: unknown = null;
    if (contentType.includes('application/json')) {
      payload = await response.json().catch(() => null);
    } else {
      const text = await response.text().catch(() => '');
      payload = text ? { message: text } : null;
    }

    if (!response.ok) {
      const obj = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null;
      const detail =
        (typeof obj?.message === 'string' && obj.message) ||
        (typeof obj?.detail === 'string' && obj.detail) ||
        (typeof obj?.error === 'string' && obj.error) ||
        null;
      const suggestedChatId =
        typeof obj?.suggested_chat_id === 'string' ? obj.suggested_chat_id : undefined;

      throw new ApiRequestError(
        detail
          ? detail
          : `Falha HTTP ${response.status} ao acessar ${endpoint} em ${normalized.url}.`,
        response.status,
        suggestedChatId,
      );
    }

    return payload as T;
  } catch (err) {
    if (err instanceof ApiRequestError) {
      throw err;
    }
    throw new ApiRequestError(formatNetworkError(err, normalized.url, endpoint));
  } finally {
    globalThis.clearTimeout(timer);
  }
}

export const backendApi = {
  getHealth(backendUrl: string): Promise<HealthResponse> {
    return requestJson<HealthResponse>(backendUrl, '/api/health', { method: 'GET' }, null, 6000);
  },

  connect(
    backendUrl: string,
    body: ConnectRequest,
    sessionToken?: string | null,
  ): Promise<ConnectResponse> {
    const cleanBody: ConnectRequest = {
      email: body.email,
      password: body.password,
      telegram_token: body.telegram_token,
      telegram_chat_id: body.telegram_chat_id,
      ...(body.two_fa_code?.trim() ? { two_fa_code: body.two_fa_code.trim() } : {}),
    };

    return requestJson<ConnectResponse>(
      backendUrl,
      '/api/connect',
      {
        method: 'POST',
        body: JSON.stringify(cleanBody),
      },
      sessionToken,
    );
  },

  disconnect(backendUrl: string, sessionToken?: string | null): Promise<{ ok?: boolean }> {
    return requestJson<{ ok?: boolean }>(
      backendUrl,
      '/api/disconnect',
      { method: 'POST' },
      sessionToken,
    );
  },

  setAccountMode(
    backendUrl: string,
    mode: AccountMode,
    sessionToken?: string | null,
  ): Promise<AccountModeResponse> {
    return requestJson<AccountModeResponse>(
      backendUrl,
      '/api/account/mode',
      {
        method: 'POST',
        body: JSON.stringify({ mode }),
      },
      sessionToken,
    );
  },

  getAccountBalance(
    backendUrl: string,
    sessionToken?: string | null,
  ): Promise<AccountBalanceResponse> {
    return requestJson<AccountBalanceResponse>(
      backendUrl,
      '/api/account/balance',
      { method: 'GET' },
      sessionToken,
    );
  },

  getStatus(
    backendUrl: string,
    sessionToken?: string | null,
    timeoutMs: number = 8000,
  ): Promise<StatusResponse> {
    return requestJson<StatusResponse>(
      backendUrl,
      '/api/status',
      { method: 'GET' },
      sessionToken,
      timeoutMs,
    );
  },

  async getCandles(
    backendUrl: string,
    limit = 310,
    sessionToken?: string | null,
    timeoutMs: number = 8000,
    options?: { asset?: string; timeframe?: number },
  ): Promise<{ candles: Candle[]; asset?: string }> {
    const params = new URLSearchParams();
    params.set('limit', String(Math.max(1, Math.floor(limit))));
    if (options?.asset && options.asset.trim()) {
      params.set('asset', options.asset.trim().toUpperCase());
    }
    if (typeof options?.timeframe === 'number' && options.timeframe > 0) {
      params.set('timeframe', String(Math.floor(options.timeframe)));
    }
    const data = await requestJson<
      Candle[] | { candles?: Candle[]; asset?: string; symbol?: string }
    >(
      backendUrl,
      `/api/candles?${params.toString()}`,
      { method: 'GET' },
      sessionToken,
      timeoutMs,
    );
    if (Array.isArray(data)) {
      return { candles: data };
    }
    if (data && Array.isArray(data.candles)) {
      const returnedAsset =
        typeof data.asset === 'string' && data.asset.trim()
          ? data.asset.trim().toUpperCase()
          : typeof data.symbol === 'string' && data.symbol.trim()
            ? data.symbol.trim().toUpperCase()
            : undefined;
      return { candles: data.candles, asset: returnedAsset };
    }
    return { candles: [] };
  },

  getAssets(
    backendUrl: string,
    sessionToken?: string | null,
    refresh = false,
  ): Promise<AvailableAssetsResponse> {
    const query = refresh ? '?refresh=1' : '';
    return requestJson<AvailableAssetsResponse>(
      backendUrl,
      `/api/assets${query}`,
      { method: 'GET' },
      sessionToken,
    );
  },

  startMonitor(
    backendUrl: string,
    body: MonitorStartRequest,
    sessionToken?: string | null,
  ): Promise<MonitorActionResponse> {
    return requestJson<MonitorActionResponse>(
      backendUrl,
      '/api/monitor/start',
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
      sessionToken,
      35000,
    );
  },

  stopMonitor(backendUrl: string, sessionToken?: string | null): Promise<MonitorActionResponse> {
    return requestJson<MonitorActionResponse>(
      backendUrl,
      '/api/monitor/stop',
      { method: 'POST' },
      sessionToken,
    );
  },

  validateScript(
    backendUrl: string,
    body: { code: string; asset?: string; timeframe?: number; candles?: Candle[] },
    sessionToken?: string | null,
  ): Promise<ScriptValidateResponse> {
    return requestJson<ScriptValidateResponse>(
      backendUrl,
      '/api/script/validate',
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
      sessionToken,
      15000,
    );
  },

  testTelegram(
    backendUrl: string,
    body: TelegramTestRequest,
    sessionToken?: string | null,
  ): Promise<TelegramTestResponse> {
    return requestJson<TelegramTestResponse>(
      backendUrl,
      '/api/telegram/test',
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
      sessionToken,
    );
  },

  sendTelegram(
    backendUrl: string,
    body: TelegramSendRequest,
    sessionToken?: string | null,
  ): Promise<TelegramTestResponse> {
    return requestJson<TelegramTestResponse>(
      backendUrl,
      '/api/telegram/send',
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
      sessionToken,
    );
  },

  detectTelegramChat(backendUrl: string, telegramToken: string): Promise<TelegramDetectResponse> {
    return requestJson<TelegramDetectResponse>(backendUrl, '/api/telegram/detect-chat', {
      method: 'POST',
      body: JSON.stringify({ telegram_token: telegramToken }),
    });
  },

  async getSignals(
    backendUrl: string,
    sessionToken?: string | null,
    timeoutMs: number = 8000,
  ): Promise<SignalItem[]> {
    const data = await requestJson<SignalItem[] | { signals?: SignalItem[] }>(
      backendUrl,
      '/api/signals',
      { method: 'GET' },
      sessionToken,
      timeoutMs,
    );
    if (Array.isArray(data)) {
      return data;
    }
    if (data && Array.isArray(data.signals)) {
      return data.signals;
    }
    return [];
  },
};
