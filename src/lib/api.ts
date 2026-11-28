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

export async function apiFetchJson<T = unknown>(
  url: string,
  init: RequestInit = {}
): Promise<T> {
  const headers = new Headers(init.headers || {});
  if (!headers.has('Accept')) {
    headers.set('Accept', 'application/json');
  }
  if (!headers.has('X-Requested-With')) {
    headers.set('X-Requested-With', 'fetch');
  }

  const response = await fetch(url, {
    ...init,
    headers,
  });

  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  const rawBody = await response.text();
  const trimmed = rawBody.trim();

  if (!contentType.includes('application/json')) {
    const snippet = trimmed.slice(0, 180).replace(/\s+/g, ' ');
    console.error('[VyapaarVoice API Error] Expected JSON but received non-JSON response', {
      url,
      status: response.status,
      redirected: response.redirected,
      responseUrl: response.url,
      contentType: contentType || 'unknown',
      snippet,
    });
    const looksLikeHtml = trimmed.startsWith('<!') || trimmed.startsWith('<html');
    throw new ApiRequestError(
      looksLikeHtml
        ? `Server returned an HTML page instead of JSON (HTTP ${response.status} from ${url}${response.redirected ? ` -> ${response.url}` : ''}). Please verify the API route and restart the server.`
        : `Server returned unexpected content (${contentType || 'unknown'}, HTTP ${response.status}) for ${url}.`,
      {
        status: response.status,
        code: looksLikeHtml ? 'HTML_INSTEAD_OF_JSON' : 'NON_JSON_RESPONSE',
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
        url,
        status: response.status,
        contentType,
        snippet,
      });
      throw new ApiRequestError(
        `Invalid JSON returned from ${url}: ${err instanceof Error ? err.message : 'Parse error'}`,
        { status: response.status, code: 'INVALID_JSON', contentType, bodySnippet: snippet }
      );
    }
  }

  if (!response.ok) {
    const message =
      typeof parsed.error === 'string' && parsed.error.trim()
        ? parsed.error
        : `Request failed with status ${response.status}`;
    const code = typeof parsed.code === 'string' ? parsed.code : undefined;
    throw new ApiRequestError(message, {
      status: response.status,
      code,
      contentType,
    });
  }

  return parsed as T;
}
