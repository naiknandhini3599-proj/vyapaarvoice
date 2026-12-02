export class ApiRequestError extends Error {
  status: number;
  code?: string;
  contentType?: string;
  bodySnippet?: string;

  constructor(
    message: string,
    opts: { status: number; code?: string; contentType?: string; bodySnippet?: string }
  ) {
    super(message);
    this.name = 'ApiRequestError';
    this.status = opts.status;
    this.code = opts.code;
    this.contentType = opts.contentType;
    this.bodySnippet = opts.bodySnippet;
  }
}

export function getConfiguredApiBaseUrl(apiBaseOverride?: string): string {
  try {
    const metaEnv = (import.meta as unknown as { env?: Record<string, unknown> })?.env;
    const raw =
      typeof apiBaseOverride === 'string'
        ? apiBaseOverride.trim()
        : typeof metaEnv?.VITE_API_BASE_URL === 'string'
          ? metaEnv.VITE_API_BASE_URL.trim()
          : '';
    if (!raw) return '';
    const candidate =
      !/^[a-z][a-z0-9+.-]*:/i.test(raw) && /^[a-z0-9.-]+\.[a-z]{2,}(?::\d+)?(?:\/.*)?$/i.test(raw)
        ? `https://${raw}`
        : raw;
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${cleanPath === '/' ? '' : cleanPath}`;
  } catch {
    return '';
  }
}

export function resolveApiRequestUrl(url: string, apiBaseOverride?: string): string {
  if (/^https?:\/\//i.test(url)) return url;
  const base = getConfiguredApiBaseUrl(apiBaseOverride);
  if (!base) return url;
  const normalizedPath = url.startsWith('/') ? url : `/${url}`;
  return `${base}${normalizedPath}`;
}

export function resolveApiAssetUrl(url: string, apiBaseOverride?: string): string;
export function resolveApiAssetUrl(url?: string | null, apiBaseOverride?: string): string | undefined;
export function resolveApiAssetUrl(url?: string | null, apiBaseOverride?: string): string | undefined {
  if (!url) return undefined;
  const trimmed = url.trim();
  if (!trimmed) return undefined;
  return trimmed.startsWith('/api/') ? resolveApiRequestUrl(trimmed, apiBaseOverride) : trimmed;
}

export function isServerStartingHtml(body: string): boolean {
  const lower = body.toLowerCase();
  return (
    (lower.includes('<html') || lower.includes('<!doctype')) &&
    (lower.includes('starting server') || lower.includes('warming up') || lower.includes('container starting'))
  );
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function apiFetchJson<T = unknown>(
  url: string,
  init: RequestInit = {}
): Promise<T> {
  const targetUrl = resolveApiRequestUrl(url);
  const method = String(init.method || 'GET').toUpperCase();
  const isIdempotentGet = method === 'GET' || method === 'HEAD';
  const maxAttempts = isIdempotentGet ? 3 : 1;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const headers = new Headers(init.headers || {});
    if (!headers.has('Accept')) {
      headers.set('Accept', 'application/json');
    }
    if (!headers.has('X-Requested-With')) {
      headers.set('X-Requested-With', 'fetch');
    }

    const response = await fetch(targetUrl, {
      ...init,
      headers,
    });

    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    const rawBody = await response.text();
    const trimmed = rawBody.trim();

    if (!contentType.includes('application/json')) {
      const snippet = trimmed.slice(0, 180).replace(/\s+/g, ' ');
      const startingHtml = isServerStartingHtml(trimmed);
      if (attempt < maxAttempts && (startingHtml || response.status === 502 || response.status === 503 || response.status === 504)) {
        await delayMs(450 * attempt);
        continue;
      }

      console.error('[VyapaarVoice API Error] Expected JSON but received non-JSON response', {
        url: targetUrl,
        status: response.status,
        redirected: response.redirected,
        responseUrl: response.url,
        contentType: contentType || 'unknown',
        startingHtml,
        snippet,
      });
      const looksLikeHtml = trimmed.startsWith('<!') || trimmed.startsWith('<html');
      throw new ApiRequestError(
        startingHtml
          ? `Server is still starting up (${targetUrl} returned a startup HTML page). Please wait a few seconds and retry.`
          : looksLikeHtml
            ? `Server returned an HTML page instead of JSON (HTTP ${response.status} from ${targetUrl}${response.redirected ? ` -> ${response.url}` : ''}). Please verify the API route and server startup.`
            : `Server returned unexpected content (${contentType || 'unknown'}, HTTP ${response.status}) for ${targetUrl}.`,
        {
          status: response.status,
          code: startingHtml
            ? 'SERVER_STARTING'
            : looksLikeHtml
              ? 'HTML_INSTEAD_OF_JSON'
              : 'NON_JSON_RESPONSE',
          contentType,
          bodySnippet: snippet,
        }
      );
    }

    let parsed: Record<string, unknown> = {};
    if (trimmed.length > 0) {
      try {
        parsed = JSON.parse(trimmed) as Record<string, unknown>;
      } catch (err) {
        const snippet = trimmed.slice(0, 180);
        console.error('[VyapaarVoice API Error] Invalid JSON body', {
          url: targetUrl,
          status: response.status,
          contentType,
          snippet,
        });
        throw new ApiRequestError(
          `Invalid JSON returned from ${targetUrl}: ${err instanceof Error ? err.message : 'Parse error'}`,
          { status: response.status, code: 'INVALID_JSON', contentType, bodySnippet: snippet }
        );
      }
    }

    if (!response.ok) {
      const code = typeof parsed.code === 'string' ? parsed.code : undefined;
      if (attempt < maxAttempts && (response.status === 503 || code === 'SERVER_INITIALIZING')) {
        await delayMs(450 * attempt);
        continue;
      }
      const message =
        typeof parsed.error === 'string' && parsed.error.trim()
          ? parsed.error
          : `Request failed with status ${response.status}`;
      throw new ApiRequestError(message, {
        status: response.status,
        code,
        contentType,
      });
    }

    return parsed as T;
  }

  throw new ApiRequestError(`Unable to reach API endpoint ${targetUrl}`, {
    status: 503,
    code: 'API_UNREACHABLE',
  });
}
