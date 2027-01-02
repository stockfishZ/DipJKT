import type {
  ApiErrorBody,
  HealthResponse,
  LiveContext,
  PlaceSearchResponse,
  PlacesPayload,
  ReportCountResponse,
  ReportCreateRequest,
  ReportCreateResponse,
  RouteRequest,
  RouteResponse,
  TransitNetworkPayload,
  WeatherOverride,
  WeatherVoteRequest,
  WeatherVoteResponse,
} from '../types';

const API_BASE = '/api';
const DEFAULT_TIMEOUT_MS = 5000;

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly isNetworkError: boolean;
  readonly isAborted: boolean;

  constructor(
    message: string,
    options: {
      status?: number;
      code?: string;
      isNetworkError?: boolean;
      isAborted?: boolean;
    } = {},
  ) {
    super(message);
    this.name = 'ApiClientError';
    this.status = options.status ?? 0;
    this.code = options.code ?? 'API_ERROR';
    this.isNetworkError = options.isNetworkError ?? false;
    this.isAborted = options.isAborted ?? false;
  }
}

interface RequestOptions {
  method?: 'GET' | 'POST';
  body?: unknown;
  signal?: AbortSignal;
  timeoutMs?: number;
}

async function fetchJson<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { method = 'GET', body, signal, timeoutMs = DEFAULT_TIMEOUT_MS } = options;

  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => {
    controller.abort(signal?.reason);
  };

  if (signal) {
    if (signal.aborted) {
      throw new ApiClientError('Request aborted', {
        code: 'ABORTED',
        isAborted: true,
      });
    }
    signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const timer = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
  } catch (err) {
    if (signal?.aborted) {
      throw new ApiClientError('Request aborted', {
        code: 'ABORTED',
        isAborted: true,
      });
    }
    if (timedOut) {
      throw new ApiClientError('Backend request timed out', {
        code: 'TIMEOUT',
        isNetworkError: true,
      });
    }
    const detail = err instanceof Error ? err.message : 'Network error';
    throw new ApiClientError(detail, {
      code: 'NETWORK_ERROR',
      isNetworkError: true,
    });
  } finally {
    window.clearTimeout(timer);
    if (signal) {
      signal.removeEventListener('abort', onExternalAbort);
    }
  }

  const contentType = response.headers.get('content-type') ?? '';
  const isJson = contentType.toLowerCase().includes('application/json');

  if (!response.ok) {
    if (isJson) {
      try {
        const errBody = (await response.json()) as Partial<ApiErrorBody>;
        const message =
          typeof errBody.error === 'string' && errBody.error.trim()
            ? errBody.error
            : `HTTP ${response.status}`;
        const code =
          typeof errBody.code === 'string' && errBody.code.trim()
            ? errBody.code
            : `HTTP_${response.status}`;
        throw new ApiClientError(message, {
          status: response.status,
          code,
          isNetworkError: response.status >= 502 && response.status <= 504,
        });
      } catch (parseErr) {
        if (parseErr instanceof ApiClientError) throw parseErr;
      }
    }
    throw new ApiClientError(`HTTP ${response.status}`, {
      status: response.status,
      code: `HTTP_${response.status}`,
      isNetworkError: response.status >= 502 && response.status <= 504,
    });
  }

  if (!isJson) {
    throw new ApiClientError('Unexpected non-JSON response from backend', {
      status: response.status,
      code: 'INVALID_CONTENT_TYPE',
      isNetworkError: true,
    });
  }

  try {
    return (await response.json()) as T;
  } catch {
    throw new ApiClientError('Failed to parse backend JSON response', {
      status: response.status,
      code: 'INVALID_JSON',
      isNetworkError: false,
    });
  }
}

export function fetchHealth(signal?: AbortSignal): Promise<HealthResponse> {
  return fetchJson<HealthResponse>('/health', { signal, timeoutMs: 3500 });
}

export function fetchNetwork(signal?: AbortSignal): Promise<TransitNetworkPayload> {
  return fetchJson<TransitNetworkPayload>('/network', { signal, timeoutMs: 6000 });
}

export function fetchPlaces(signal?: AbortSignal): Promise<PlacesPayload> {
  return fetchJson<PlacesPayload>('/places', { signal, timeoutMs: 6000 });
}

export function searchPlacesApi(
  query: string,
  limit = 8,
  signal?: AbortSignal,
): Promise<PlaceSearchResponse> {
  const params = new URLSearchParams({
    q: query,
    limit: String(limit),
  });
  return fetchJson<PlaceSearchResponse>(`/places/search?${params.toString()}`, {
    signal,
    timeoutMs: 4000,
  });
}

export function fetchContextApi(signal?: AbortSignal): Promise<LiveContext> {
  return fetchJson<LiveContext>('/context', { signal, timeoutMs: 6000 });
}

export function fetchContextWithRouteApi(
  opts: {
    refresh?: boolean;
    origLat?: number;
    origLng?: number;
    destLat?: number;
    destLng?: number;
    kecamatan?: string[];
  },
  signal?: AbortSignal,
): Promise<LiveContext> {
  const params = new URLSearchParams();
  if (opts.refresh) params.set('refresh', 'true');
  if (opts.origLat !== undefined && Number.isFinite(opts.origLat)) {
    params.set('origLat', opts.origLat.toFixed(5));
  }
  if (opts.origLng !== undefined && Number.isFinite(opts.origLng)) {
    params.set('origLng', opts.origLng.toFixed(5));
  }
  if (opts.destLat !== undefined && Number.isFinite(opts.destLat)) {
    params.set('destLat', opts.destLat.toFixed(5));
  }
  if (opts.destLng !== undefined && Number.isFinite(opts.destLng)) {
    params.set('destLng', opts.destLng.toFixed(5));
  }
  if (Array.isArray(opts.kecamatan) && opts.kecamatan.length > 0) {
    params.set('kecamatan', opts.kecamatan.slice(0, 5).join(','));
  }
  const qs = params.toString();
  return fetchJson<LiveContext>(qs ? `/context?${qs}` : '/context', {
    signal,
    timeoutMs: 6000,
  });
}

function buildRouteRequestBody(request: RouteRequest): RouteRequest {
  const body: RouteRequest = {
    origin: request.origin,
    destination: request.destination,
    preferences: request.preferences,
    conditions: request.conditions,
  };
  if (request.dayOfWeek !== undefined && Number.isFinite(request.dayOfWeek)) {
    body.dayOfWeek = ((Math.floor(request.dayOfWeek) % 7) + 7) % 7;
  }
  if (request.departureHour !== undefined && Number.isFinite(request.departureHour)) {
    body.departureHour = ((request.departureHour % 24) + 24) % 24;
  }
  if (request.useLiveContext !== undefined) {
    body.useLiveContext = request.useLiveContext;
  }
  if (request.liveRain !== undefined) {
    body.liveRain = request.liveRain;
  }
  if (request.liveHeavyRain !== undefined) {
    body.liveHeavyRain = request.liveHeavyRain;
  }
  if (Array.isArray(request.floodZones) && request.floodZones.length > 0) {
    body.floodZones = request.floodZones;
  }
  if (request.regions && Object.keys(request.regions).length > 0) {
    body.regions = request.regions;
  }
  if (request.kecamatanWeather && Object.keys(request.kecamatanWeather).length > 0) {
    body.kecamatanWeather = request.kecamatanWeather;
  }
  if (Array.isArray(request.alerts) && request.alerts.length > 0) {
    body.alerts = request.alerts;
  }
  if (request.weatherOverrides && Object.keys(request.weatherOverrides).length > 0) {
    const nowMs = Date.now();
    const validOverrides: Record<string, WeatherOverride> = {};
    let count = 0;
    for (const [id, ov] of Object.entries(request.weatherOverrides)) {
      if (count >= 5) break;
      if (!ov || typeof ov.kecamatanId !== 'string' || !ov.kecamatanId.trim()) continue;
      const expMs = Date.parse(ov.expiresAt);
      if (!Number.isFinite(expMs) || expMs <= nowMs) continue;
      validOverrides[id] = ov;
      count += 1;
    }
    if (count > 0) {
      body.weatherOverrides = validOverrides;
    }
  }
  return body;
}

export function routeTripApi(
  request: RouteRequest,
  signal?: AbortSignal,
): Promise<RouteResponse> {
  return fetchJson<RouteResponse>('/route', {
    method: 'POST',
    body: buildRouteRequestBody(request),
    signal,
    timeoutMs: 6000,
  });
}

export function submitMistakeReport(
  input: ReportCreateRequest,
  signal?: AbortSignal,
): Promise<ReportCreateResponse> {
  return fetchJson<ReportCreateResponse>('/reports', {
    method: 'POST',
    body: input,
    signal,
    timeoutMs: 5000,
  });
}

export function fetchReportCount(signal?: AbortSignal): Promise<ReportCountResponse> {
  return fetchJson<ReportCountResponse>('/reports/count', {
    signal,
    timeoutMs: 3500,
  });
}

/**
 * Submit or withdraw a per-kecamatan weather vote (`POST /api/weather-votes`).
 * Returns `null` cleanly on offline, 404 (static GitHub Pages), non-2xx, or invalid responses
 * so callers can degrade honestly to local-only routing.
 */
export async function submitWeatherVote(
  payload: WeatherVoteRequest,
  signal?: AbortSignal,
): Promise<WeatherVoteResponse | null> {
  try {
    const res = await fetchJson<WeatherVoteResponse>('/weather-votes', {
      method: 'POST',
      body: payload,
      signal,
      timeoutMs: 5000,
    });
    if (
      !res ||
      typeof res.saved !== 'boolean' ||
      typeof res.kecamatanId !== 'string' ||
      !res.consensus ||
      typeof res.consensus.kecamatanId !== 'string'
    ) {
      return null;
    }
    return res;
  } catch {
    return null;
  }
}
