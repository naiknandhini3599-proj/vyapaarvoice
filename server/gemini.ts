import { GoogleGenAI, ThinkingLevel, Type, type GenerateContentParameters } from '@google/genai';
import type {
  BulkProductImportRow,
  BusinessWorkspaceSnapshot,
  LanguageCode,
  ParsedBillResult,
  ParsedVoiceCommand,
  PaymentMode,
  VoiceIntent,
} from '../shared/types.ts';

const LANGUAGE_LABELS: Record<LanguageCode, string> = {
  en: 'English',
  hi: 'Hindi (Devanagari)',
  hinglish: 'Hinglish (natural Romanized Hindi mixed with everyday English words)',
  mr: 'Marathi (Devanagari)',
  gu: 'Gujarati (ગુજરાતી)',
  kn: 'Kannada (ಕನ್ನಡ)',
  te: 'Telugu (తెలుగు)',
  ta: 'Tamil (தமிழ்)',
};

const PRIMARY_TEXT_MODEL = 'gemini-4-hydrogen';
const FALLBACK_TEXT_MODEL = 'gemini-3.1-flash-lite';

export class GeminiApiError extends Error {
  statusCode: number;
  code?: string;
  constructor(message: string, statusCode = 500, code?: string) {
    super(message);
    this.name = 'GeminiApiError';
    this.statusCode = statusCode;
    if (code) {
      this.code = code;
    }
  }
}

type AiClientFactory = (apiVersion?: 'v1beta') => GoogleGenAI;
let testAiClientFactory: AiClientFactory | null = null;

export function setGeminiClientFactoryForTests(factory: AiClientFactory | null) {
  testAiClientFactory = factory;
}

function getConfiguredGeminiBaseUrl(): string | undefined {
  const raw = process.env.GEMINI_API_BASE_URL?.trim();
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return undefined;
    }
    return raw.replace(/\/+$/, '');
  } catch {
    return undefined;
  }
}

const DEFAULT_GEMINI_TIMEOUT_MS = 25_000;

export const VALID_VOICE_INTENTS: readonly VoiceIntent[] = [
  'RECORD_SALE',
  'RECORD_EXPENSE',
  'RECORD_UDHAAR_GIVE',
  'RECORD_UDHAAR_PAYMENT',
  'UPDATE_INVENTORY',
  'CREATE_REMINDER',
  'QUERY_REPORT',
  'UNKNOWN',
] as const;

const VALID_VOICE_LANGS: readonly LanguageCode[] = [
  'en',
  'hi',
  'mr',
  'gu',
  'kn',
  'te',
  'ta',
  'hinglish',
] as const;

const VALID_PAYMENT_MODES: readonly PaymentMode[] = ['Cash', 'UPI', 'Udhaar', 'Mixed'] as const;

function sanitizeErrorSnippet(text: string): string {
  return text
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, '[REDACTED_KEY]')
    .replace(/([?&](?:key|api_key|token|access_token|secret)=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(/(Bearer\s+)[0-9A-Za-z._-]+/gi, '$1[REDACTED]')
    .replace(/((?:x-goog-api-key|authorization|x-admin-token)\s*[:=]\s*)[^\s,;]+/gi, '$1[REDACTED]')
    .replace(/\beyJ[0-9A-Za-z_-]+\.[0-9A-Za-z_-]+\.[0-9A-Za-z_-]+\b/g, '[REDACTED_JWT]')
    .slice(0, 400);
}

function getAiClient(apiVersion?: 'v1beta'): GoogleGenAI {
  if (testAiClientFactory) {
    return testAiClientFactory(apiVersion);
  }
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error(
      'GEMINI_API_KEY is not configured. Add GEMINI_API_KEY in Settings > Secrets and restart the server. Manual ledger and accounting features remain available.'
    );
  }
  const baseUrl = getConfiguredGeminiBaseUrl();
  return new GoogleGenAI({
    apiKey,
    ...(apiVersion ? { apiVersion } : {}),
    httpOptions: {
      ...(baseUrl ? { baseUrl } : {}),
      timeout: DEFAULT_GEMINI_TIMEOUT_MS,
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function parseRawGeminiErrorDetails(err: unknown): {
  raw: string;
  httpStatus?: number;
  parsedCode?: number;
  parsedStatus?: string;
  parsedMessage?: string;
} {
  const raw = err instanceof Error ? err.message : String(err || 'Gemini request failed');
  const sdkStatus =
    err && typeof err === 'object' && 'status' in err && typeof (err as { status?: unknown }).status === 'number'
      ? (err as { status: number }).status
      : undefined;
  let parsedCode: number | undefined;
  let parsedStatus: string | undefined;
  let parsedMessage: string | undefined;

  try {
    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      const obj = JSON.parse(jsonMatch[0]) as {
        error?: { code?: number; message?: string; status?: string };
        code?: number;
        message?: string;
        status?: string;
      };
      const inner = obj.error || obj;
      if (typeof inner.code === 'number') parsedCode = inner.code;
      if (typeof inner.status === 'string') parsedStatus = inner.status;
      if (typeof inner.message === 'string') parsedMessage = inner.message;
    }
  } catch {
    // Keep raw message if not JSON
  }

  const httpStatus = sdkStatus ?? parsedCode;
  return { raw, httpStatus, parsedCode: parsedCode ?? sdkStatus, parsedStatus, parsedMessage };
}

export function buildSafeGeminiLogEntry(
  operation: string,
  model: string,
  err: unknown,
  info: ReturnType<typeof formatGeminiError>
) {
  const details = parseRawGeminiErrorDetails(err);
  const errName = err instanceof Error ? err.name : 'UnknownError';
  return {
    operation,
    model,
    errName,
    httpStatus: details.httpStatus ?? null,
    googleStatus: details.parsedStatus ?? null,
    upstreamMessage: sanitizeErrorSnippet(details.parsedMessage || details.raw),
    mappedStatus: info.status,
    mappedCode: info.code || null,
  };
}

function logGeminiErrorSafe(
  operation: string,
  model: string,
  err: unknown,
  info: ReturnType<typeof formatGeminiError>
) {
  console.error('[gemini] upstream request failed', buildSafeGeminiLogEntry(operation, model, err, info));
}

export function formatGeminiError(err: unknown): {
  status: number;
  code?: string;
  message: string;
  retryable: boolean;
  modelUnavailable: boolean;
} {
  const { raw, parsedCode, parsedStatus, parsedMessage } = parseRawGeminiErrorDetails(err);
  const errName = err instanceof Error ? err.name : '';
  const errCodeProp =
    err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code || '') : '';
  const lower = `${errName} ${errCodeProp} ${raw} ${parsedMessage || ''} ${parsedStatus || ''}`.toLowerCase();

  if (parsedCode === 400 && lower.includes('api_key')) {
    return {
      status: 400,
      code: 'GEMINI_INVALID_API_KEY',
      message: 'Invalid Gemini API key. Check GEMINI_API_KEY in Settings > Secrets.',
      retryable: false,
      modelUnavailable: false,
    };
  }
  if (
    (parsedCode === 400 || lower.includes('failed_precondition')) &&
    (lower.includes('location is not supported') ||
      lower.includes('unsupported location') ||
      lower.includes('region is not supported'))
  ) {
    return {
      status: 503,
      code: 'GEMINI_LOCATION_UNSUPPORTED',
      message:
        'AI voice service is unavailable from the backend server hosting region (Gemini API rejected the server location). Move the backend server to a supported region (e.g., US or Singapore), enable Gemini API billing, or configure GEMINI_API_BASE_URL. Manual entry remains available.',
      retryable: false,
      modelUnavailable: true,
    };
  }
  if (parsedCode === 403 || lower.includes('permission_denied')) {
    return {
      status: 403,
      code: 'GEMINI_PERMISSION_DENIED',
      message: 'Gemini API permission denied. Verify GEMINI_API_KEY in Settings > Secrets.',
      retryable: false,
      modelUnavailable: false,
    };
  }
  if (parsedCode === 429 || lower.includes('resource_exhausted') || lower.includes('quota')) {
    return {
      status: 429,
      code: 'GEMINI_RATE_LIMITED',
      message: 'Gemini API rate limit reached temporarily. Please wait a moment and try again.',
      retryable: true,
      modelUnavailable: true,
    };
  }
  if (
    parsedCode === 504 ||
    errName === 'APIConnectionTimeoutError' ||
    errName === 'RequestTimeoutError' ||
    errName === 'TimeoutError' ||
    lower.includes('timed out') ||
    lower.includes('timeout') ||
    lower.includes('etimedout') ||
    lower.includes('econnaborted')
  ) {
    return {
      status: 504,
      code: 'GEMINI_TIMEOUT',
      message: 'AI service timed out while processing your request. Please try again.',
      retryable: true,
      modelUnavailable: true,
    };
  }
  if (
    parsedCode === 503 ||
    parsedCode === 502 ||
    lower.includes('unavailable') ||
    lower.includes('high demand') ||
    lower.includes('overloaded') ||
    lower.includes('fetch failed')
  ) {
    return {
      status: 503,
      code: 'GEMINI_UNAVAILABLE',
      message:
        'AI service is temporarily unavailable due to high demand. Please wait a moment and try again. Manual entry remains available.',
      retryable: true,
      modelUnavailable: true,
    };
  }

  if (parsedCode === 404 || lower.includes('not_found') || lower.includes('is not found')) {
    return {
      status: 404,
      code: 'GEMINI_MODEL_NOT_FOUND',
      message: parsedMessage || raw,
      retryable: true,
      modelUnavailable: true,
    };
  }

  return {
    status: parsedCode && parsedCode >= 400 && parsedCode < 600 ? parsedCode : 500,
    message: parsedMessage || raw,
    retryable: false,
    modelUnavailable: false,
  };
}

async function sleep(ms: number) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function generateTextWithResilience(
  buildParams: (model: string, thinkingLevel: ThinkingLevel) => GenerateContentParameters,
  operation = 'generateText'
) {
  const ai = getAiClient();
  const attempts: { model: string; thinking: ThinkingLevel; delayMs: number }[] = [
    { model: PRIMARY_TEXT_MODEL, thinking: ThinkingLevel.LOW, delayMs: 0 },
    { model: PRIMARY_TEXT_MODEL, thinking: ThinkingLevel.LOW, delayMs: 600 },
    { model: FALLBACK_TEXT_MODEL, thinking: ThinkingLevel.MINIMAL, delayMs: 300 },
  ];

  let lastError: unknown;
  let primaryRateLimitInfo: ReturnType<typeof formatGeminiError> | null = null;
  const skippedModels = new Set<string>();
  for (const attempt of attempts) {
    if (skippedModels.has(attempt.model)) {
      continue;
    }
    if (attempt.delayMs > 0) {
      await sleep(attempt.delayMs);
    }
    try {
      const params = buildParams(attempt.model, attempt.thinking);
      return await ai.models.generateContent({
        ...params,
        config: {
          ...params.config,
          thinkingConfig: { thinkingLevel: attempt.thinking },
        },
      });
    } catch (err) {
      lastError = err;
      const info = formatGeminiError(err);
      logGeminiErrorSafe(operation, attempt.model, err, info);
      if (info.code === 'GEMINI_RATE_LIMITED') {
        if (attempt.model === PRIMARY_TEXT_MODEL && !primaryRateLimitInfo) {
          primaryRateLimitInfo = info;
        }
        skippedModels.add(attempt.model);
        continue;
      }
      if (info.code === 'GEMINI_UNAVAILABLE') {
        skippedModels.add(attempt.model);
        continue;
      }
      if (!info.retryable) {
        if (info.modelUnavailable) {
          skippedModels.add(attempt.model);
          continue;
        }
        throw new GeminiApiError(info.message, info.status, info.code);
      }
    }
  }

  const lastInfo = formatGeminiError(lastError);
  const finalInfo =
    primaryRateLimitInfo && lastInfo.code === 'GEMINI_LOCATION_UNSUPPORTED'
      ? primaryRateLimitInfo
      : lastInfo;
  throw new GeminiApiError(finalInfo.message, finalInfo.status, finalInfo.code);
}

function summarizeSnapshotForPrompt(snap: BusinessWorkspaceSnapshot): string {
  const topProducts = snap.products
    .slice(0, 15)
    .map(
      (p) =>
        `${p.name} (${p.availableStock} ${p.unit} in stock, buy ₹${p.purchasePrice}, sell ₹${p.sellingPrice}, min ${p.minStockLevel})`
    )
    .join('; ');

  const topCustomers = snap.customers
    .slice(0, 15)
    .map((c) => `${c.name} (due ₹${c.outstandingBalance}, credit ₹${c.totalCredit}, paid ₹${c.totalPaid})`)
    .join('; ');

  const recentSales = snap.sales
    .filter((s) => s.status !== 'cancelled')
    .slice(0, 10)
    .map((s) => `${s.invoiceNumber} [${s.saleDate}] ₹${s.netAmount} via ${s.paymentMode} (${s.customerName || 'Walk-in'})`)
    .join('; ');

  const recentExpenses = snap.expenses
    .filter((e) => e.status === 'active')
    .slice(0, 8)
    .map((e) => `${e.title} [${e.expenseDate}] ₹${e.amount} (${e.category})`)
    .join('; ');

  return `Business: ${snap.business.name} (${snap.business.businessType}, ${snap.business.location || 'India'})
Today's Sales: ₹${snap.todayMetrics.sales}, Today's Expenses: ₹${snap.todayMetrics.expenses}, Today's Net Flow: ₹${snap.todayMetrics.profit}
P&L Summary: Gross Sales ₹${snap.pnl.grossSales}, Returns ₹${snap.pnl.salesReturns}, Discounts ₹${snap.pnl.discounts}, Net Sales ₹${snap.pnl.netSales}, COGS ₹${snap.pnl.costOfGoodsSold}${snap.pnl.isEstimated ? ' (Estimated: missing cost on ' + snap.pnl.missingCostItemCount + ' items)' : ''}, Gross Profit ₹${snap.pnl.grossProfit}, Operating Expenses ₹${snap.pnl.operatingExpenses}, Net Profit ₹${snap.pnl.netProfit} (${snap.pnl.netMarginPct}% margin)
Pending Customer Udhaar: ₹${snap.pendingUdhaarTotal}
Low Stock Products (${snap.lowStockProducts.length}): ${snap.lowStockProducts.map((p) => `${p.name} (${p.availableStock} ${p.unit})`).join(', ') || 'None'}
Health Score: ${snap.healthScore.hasEnoughData ? `${snap.healthScore.overallScore}/100 (${snap.healthScore.grade})` : 'Insufficient Data'}
30-Day Cash Flow Projection: ${snap.cashFlowForecast.hasEnoughData ? `Est. Cash Balance ₹${snap.cashFlowForecast.estimatedCashBalance}, Projected 30d Net ₹${snap.cashFlowForecast.projected30DayNetCash}` : 'Insufficient Data'}
Accounting Audit Alerts: ${snap.accountingIssues.length}
Products: ${topProducts || 'None recorded'}
Customers: ${topCustomers || 'None recorded'}
Recent Sales: ${recentSales || 'None recorded'}
Recent Expenses: ${recentExpenses || 'None recorded'}`;
}

export async function transcribeAudioWithGemini(
  base64Audio: string,
  mimeType: string,
  languageHint: LanguageCode
): Promise<string> {
  const langLabel = LANGUAGE_LABELS[languageHint] || 'English';
  const normalizedMime = (mimeType || 'audio/webm').split(';')[0].trim() || 'audio/webm';
  const promptText = `Transcribe the spoken audio verbatim in the exact language spoken by the user (which may be English, Hindi, Marathi, Gujarati, Kannada, Telugu, Tamil, or natural Indian retail Hinglish).
CRITICAL RULES:
- Do NOT translate English speech into Hindi/Marathi/etc., and do NOT translate Indian-language speech into English.
- Interface hint (only if audio script is genuinely ambiguous): ${langLabel}.
- Preserve numbers, Rupee amounts, customer names, and product names faithfully.
- If the audio contains only silence, background noise, or no intelligible speech, return exactly an empty string ("").
- Return only the clean transcription text without quotes or extra commentary.`;

  const attempts: Array<{
    apiVersion?: 'v1beta';
    model: string;
    thinking?: ThinkingLevel;
    delayMs?: number;
  }> = [
    { model: 'gemini-3.5-transcribe', delayMs: 0 },
    { apiVersion: 'v1beta', model: 'gemini-3.5-transcribe', delayMs: 500 },
    { model: PRIMARY_TEXT_MODEL, thinking: ThinkingLevel.LOW, delayMs: 300 },
    { model: FALLBACK_TEXT_MODEL, thinking: ThinkingLevel.MINIMAL, delayMs: 300 },
  ];

  let lastErr: unknown;
  let sawEmptySuccess = false;
  for (const attempt of attempts) {
    if (attempt.delayMs) {
      await sleep(attempt.delayMs);
    }
    const ai = getAiClient(attempt.apiVersion);
    try {
      const response = await ai.models.generateContent({
        model: attempt.model,
        contents: {
          parts: [
            {
              inlineData: {
                mimeType: normalizedMime,
                data: base64Audio,
              },
            },
            { text: promptText },
          ],
        },
        ...(attempt.thinking
          ? {
              config: {
                thinkingConfig: { thinkingLevel: attempt.thinking },
              },
            }
          : {}),
      });
      const rawText = (response.text ?? '').trim();
      const cleaned = rawText.replace(/^["']|["']$/g, '').trim();
      if (!cleaned || /^\[?(silence|no speech|inaudible|noise|blank audio|empty)\]?$/i.test(cleaned)) {
        sawEmptySuccess = true;
        return '';
      }
      return cleaned;
    } catch (err) {
      lastErr = err;
      const info = formatGeminiError(err);
      logGeminiErrorSafe('transcribeAudio', attempt.model, err, info);
      const isModelNotFound =
        info.status === 404 ||
        /not found|not supported for generatecontent/i.test(info.message);
      if (!info.retryable && !isModelNotFound && !info.modelUnavailable) {
        throw new GeminiApiError(info.message, info.status, info.code);
      }
    }
  }

  if (sawEmptySuccess && !lastErr) {
    return '';
  }
  const finalInfo = formatGeminiError(lastErr);
  throw new GeminiApiError(finalInfo.message, finalInfo.status, finalInfo.code);
}

function parseModelJson<T>(rawText: string, contextLabel: string): T {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();
  if (!cleaned || (!cleaned.startsWith('{') && !cleaned.startsWith('['))) {
    throw new GeminiApiError(`${contextLabel} returned a non-JSON response.`, 502, 'GEMINI_INVALID_RESPONSE');
  }
  try {
    return JSON.parse(cleaned) as T;
  } catch (err) {
    throw new GeminiApiError(
      `${contextLabel} returned invalid JSON: ${err instanceof Error ? err.message : 'Parse error'}`,
      502,
      'GEMINI_INVALID_RESPONSE'
    );
  }
}

function parseOptionalFiniteNumber(val: unknown, fieldName: string): number | undefined {
  if (val === undefined || val === null || val === '') return undefined;
  const n = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(n) || n < 0) {
    throw new GeminiApiError(
      `AI returned an invalid ${fieldName} value. Please edit your command or enter the transaction manually.`,
      502,
      'GEMINI_INVALID_RESPONSE'
    );
  }
  return Math.round(n * 100) / 100;
}

export function validateAndNormalizeParsedVoiceCommand(
  rawObj: unknown,
  fallbackLanguage: LanguageCode = 'en'
): ParsedVoiceCommand {
  if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) {
    throw new GeminiApiError(
      'AI returned an unexpected voice analysis structure.',
      502,
      'GEMINI_INVALID_RESPONSE'
    );
  }
  const rec = rawObj as Record<string, unknown>;
  const rawIntent = typeof rec.intent === 'string' ? rec.intent.trim() : '';
  if (!VALID_VOICE_INTENTS.includes(rawIntent as VoiceIntent)) {
    throw new GeminiApiError(
      'AI returned an unrecognized command intent. Please rephrase or try again.',
      502,
      'GEMINI_INVALID_RESPONSE'
    );
  }
  const intent = rawIntent as VoiceIntent;

  const quantity = parseOptionalFiniteNumber(rec.quantity, 'quantity');
  const unitPrice = parseOptionalFiniteNumber(rec.unitPrice, 'unitPrice');
  const amount = parseOptionalFiniteNumber(rec.amount, 'amount');
  const discountAmount = parseOptionalFiniteNumber(rec.discountAmount, 'discountAmount');
  let paidAmount = parseOptionalFiniteNumber(rec.paidAmount, 'paidAmount');
  let creditAmount = parseOptionalFiniteNumber(rec.creditAmount, 'creditAmount');

  const rawPaymentMode = typeof rec.paymentMode === 'string' ? rec.paymentMode.trim() : undefined;
  let paymentMode: PaymentMode | undefined = VALID_PAYMENT_MODES.includes(rawPaymentMode as PaymentMode)
    ? (rawPaymentMode as PaymentMode)
    : undefined;

  if (intent === 'RECORD_SALE' && amount !== undefined && amount > 0) {
    if (!paymentMode && creditAmount !== undefined && creditAmount > 0 && creditAmount < amount) {
      paymentMode = 'Mixed';
    }
    if (paymentMode === 'Mixed') {
      if (creditAmount !== undefined && creditAmount > amount) {
        throw new GeminiApiError(
          'Credit due amount cannot exceed total sale amount.',
          400,
          'INVALID_VOICE_COMMAND'
        );
      }
      if (paidAmount !== undefined && paidAmount > amount) {
        throw new GeminiApiError(
          'Paid amount cannot exceed total sale amount.',
          400,
          'INVALID_VOICE_COMMAND'
        );
      }
      if (creditAmount !== undefined && paidAmount === undefined) {
        paidAmount = Math.round(Math.max(0, amount - creditAmount) * 100) / 100;
      } else if (paidAmount !== undefined && creditAmount === undefined) {
        creditAmount = Math.round(Math.max(0, amount - paidAmount) * 100) / 100;
      }
    }
  }

  const rawLang = typeof rec.detectedLanguage === 'string' ? rec.detectedLanguage.trim() : '';
  const detectedLanguage: LanguageCode = VALID_VOICE_LANGS.includes(rawLang as LanguageCode)
    ? (rawLang as LanguageCode)
    : fallbackLanguage;

  const cleanStr = (v: unknown, maxLen = 200): string | undefined => {
    if (typeof v !== 'string') return undefined;
    const trimmed = v.trim();
    return trimmed ? trimmed.slice(0, maxLen) : undefined;
  };

  const stockOpRaw = typeof rec.stockOperation === 'string' ? rec.stockOperation.trim() : '';
  const stockOperation =
    stockOpRaw === 'add' || stockOpRaw === 'set' || stockOpRaw === 'subtract'
      ? stockOpRaw
      : undefined;

  const remCatRaw = typeof rec.reminderCategory === 'string' ? rec.reminderCategory.trim() : '';
  const reminderCategory =
    remCatRaw === 'Payment' ||
    remCatRaw === 'Supplier' ||
    remCatRaw === 'Stock' ||
    remCatRaw === 'General'
      ? remCatRaw
      : undefined;

  const replyText =
    cleanStr(rec.replyText, 1000) ||
    `Analyzed ${intent.replace(/_/g, ' ').toLowerCase()} command.`;

  return {
    intent,
    ...(cleanStr(rec.itemName) ? { itemName: cleanStr(rec.itemName) } : {}),
    ...(quantity !== undefined ? { quantity } : {}),
    ...(cleanStr(rec.unit, 32) ? { unit: cleanStr(rec.unit, 32) } : {}),
    ...(unitPrice !== undefined ? { unitPrice } : {}),
    ...(amount !== undefined ? { amount } : {}),
    ...(discountAmount !== undefined ? { discountAmount } : {}),
    ...(paidAmount !== undefined ? { paidAmount } : {}),
    ...(creditAmount !== undefined ? { creditAmount } : {}),
    ...(paymentMode ? { paymentMode } : {}),
    ...(cleanStr(rec.customerName) ? { customerName: cleanStr(rec.customerName) } : {}),
    ...(cleanStr(rec.title) ? { title: cleanStr(rec.title) } : {}),
    ...(cleanStr(rec.category) ? { category: cleanStr(rec.category) } : {}),
    ...(stockOperation ? { stockOperation } : {}),
    ...(cleanStr(rec.reminderDate, 20) ? { reminderDate: cleanStr(rec.reminderDate, 20) } : {}),
    ...(cleanStr(rec.reminderTime, 10) ? { reminderTime: cleanStr(rec.reminderTime, 10) } : {}),
    ...(reminderCategory ? { reminderCategory } : {}),
    ...(typeof rec.needsClarification === 'boolean'
      ? { needsClarification: rec.needsClarification }
      : {}),
    ...(cleanStr(rec.clarificationQuestion, 400)
      ? { clarificationQuestion: cleanStr(rec.clarificationQuestion, 400) }
      : {}),
    detectedLanguage,
    replyText,
  };
}

export async function parseVoiceCommandWithGemini(
  transcript: string,
  preferredLanguage: LanguageCode,
  snapshot: BusinessWorkspaceSnapshot
): Promise<ParsedVoiceCommand> {
  const langName = LANGUAGE_LABELS[preferredLanguage] || 'English';
  const todayIso = new Date().toISOString().slice(0, 10);

  const systemInstruction = `You are VyapaarVoice, an expert AI accounting & store assistant for Indian small businesses.
Understand commands spoken or typed in all supported languages (native script or Romanized): English (en), Hindi (hi), Hinglish (hinglish), Marathi (mr), Gujarati (gu), Kannada (kn), Telugu (te), and Tamil (ta).
Today's date is ${todayIso}.

Classify the user's command into exactly one intent:
- RECORD_SALE: Shopkeeper sold items or received sale revenue.
- RECORD_EXPENSE: Shopkeeper spent money.
- RECORD_UDHAAR_GIVE: Shopkeeper gave credit / udhaar to a customer without mentioning a cash/total split.
- RECORD_UDHAAR_PAYMENT: Customer paid back udhaar / jama.
- UPDATE_INVENTORY: Add/restock/set/subtract inventory items.
- CREATE_REMINDER: Create a payment, supplier, stock, or general reminder (include reminderDate in YYYY-MM-DD format if mentioned or default to today/tomorrow).
- QUERY_REPORT: Asking about today's sales, profit, expenses, udhaar total, or low stock.
- UNKNOWN: Unrelated or unclear.

Split / Partial Payment Rule (VERY IMPORTANT):
- When a sale includes BOTH a total sale value and partial credit/udhaar (for example: "Today I sold groceries worth ₹2,500, and Ramesh owes me ₹500."), classify it as RECORD_SALE with paymentMode = "Mixed", amount = 2500, creditAmount = 500, paidAmount = 2000 (amount minus creditAmount), customerName = "Ramesh", itemName = "Groceries".
- If full amount is Cash/UPI, set paymentMode = "Cash" or "UPI" and paidAmount = amount, creditAmount = 0.
- If full sale is on Udhaar/credit, set paymentMode = "Udhaar", paidAmount = 0, creditAmount = amount.

If a critical financial detail is missing or ambiguous (e.g., sale/expense/udhaar with no Rupee amount and no matching product price, or udhaar/payment without a customer name), set needsClarification = true and write clarificationQuestion in ${langName}. Never invent missing amounts.

Live Store Context:
${summarizeSnapshotForPrompt(snapshot)}

Write "replyText" in natural, warm ${langName} confirming the extracted entry or answering the report question with exact ₹ numbers.`;

  const response = await generateTextWithResilience(
    (model) => ({
      model,
      contents: `Command: "${transcript}"`,
      config: {
        systemInstruction,
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            intent: {
              type: Type.STRING,
              description:
                'One of: RECORD_SALE, RECORD_EXPENSE, RECORD_UDHAAR_GIVE, RECORD_UDHAAR_PAYMENT, UPDATE_INVENTORY, CREATE_REMINDER, QUERY_REPORT, UNKNOWN',
            },
            itemName: { type: Type.STRING },
            quantity: { type: Type.NUMBER },
            unit: { type: Type.STRING },
            unitPrice: { type: Type.NUMBER },
            amount: { type: Type.NUMBER },
            discountAmount: { type: Type.NUMBER },
            paidAmount: { type: Type.NUMBER, description: 'Amount paid immediately in INR (for Cash/UPI/Mixed sales)' },
            creditAmount: { type: Type.NUMBER, description: 'Udhaar/credit amount owed by customer in INR (for Mixed/Udhaar)' },
            paymentMode: { type: Type.STRING, description: 'One of Cash, UPI, Udhaar, Mixed' },
            customerName: { type: Type.STRING },
            title: { type: Type.STRING },
            category: { type: Type.STRING },
            stockOperation: { type: Type.STRING, description: 'add, set, or subtract' },
            reminderDate: { type: Type.STRING, description: 'YYYY-MM-DD' },
            reminderTime: { type: Type.STRING, description: 'HH:MM' },
            reminderCategory: { type: Type.STRING, description: 'Payment, Supplier, Stock, or General' },
            needsClarification: { type: Type.BOOLEAN },
            clarificationQuestion: { type: Type.STRING },
            detectedLanguage: { type: Type.STRING, description: 'en, hi, hinglish, mr, gu, kn, te, or ta' },
            replyText: { type: Type.STRING },
          },
          required: ['intent', 'detectedLanguage', 'replyText'],
        },
      },
    }),
    'parseVoiceCommand'
  );

  const raw = response.text ?? '{}';
  const parsed = parseModelJson<unknown>(raw, 'Voice command parser');
  return validateAndNormalizeParsedVoiceCommand(parsed, preferredLanguage);
}

export function detectQuestionLanguage(
  text: string,
  mode: 'auto' | 'manual' = 'auto',
  manualLanguage?: LanguageCode
): LanguageCode {
  if (mode === 'manual' && manualLanguage) {
    return manualLanguage;
  }
  const clean = (text || '').trim();
  if (!clean) return 'en';

  // Native Indic scripts are strictly scoped to the current message
  if (/[\u0A80-\u0AFF]/.test(clean)) return 'gu';
  if (/[\u0C80-\u0CFF]/.test(clean)) return 'kn';
  if (/[\u0C00-\u0C7F]/.test(clean)) return 'te';
  if (/[\u0B80-\u0BFF]/.test(clean)) return 'ta';
  if (/[\u0900-\u097F]/.test(clean)) {
    if (
      clean.includes('ळ') ||
      /(आहे|आहेत|नाही|माझा|माझी|माझे|किती|काय|आजचा|आजची|आजचे|सांगा|विक्री|नफा|ठेवा|द्या|झाले|झाला|कसे|तुमचा|दुकानाचा)/.test(
        clean
      )
    ) {
      return 'mr';
    }
    return 'hi';
  }

  // Romanized / Hinglish vs regional Romanized vs pure English
  const lower = clean.toLowerCase();
  if (
    /\b(kya|kitna|kitne|kitni|aaj|kal|munafa|udhaar|udhar|bikri|becha|bechi|kharcha|batao|bataye|bataiye|hisab|hisaab|dukaan|dukan|kamai|maal|baaki|baki|bhai|yaar|chahiye|dikhao|samjhao|kaise|kaisa|kaisi|kaun|sabse|zyada|jyada|kam|haan|nahi|karo|likho|mera|meri|mere|hamara|aapka|rupaye|paisa|paise|mein|hain|tha|thi|the|kyu|kyun|kisko|kiska|bech|kharch)\b/.test(
      lower
    )
  ) {
    return 'hinglish';
  }
  if (/\b(aahe|ahe|kiti|aajcha|aajchi|napha|vikri|kharch|sanga|udhari|maza|mazi|maze|kasa|kase|kay)\b/.test(lower)) {
    return 'mr';
  }
  if (/\b(ketlu|ketla|aajnu|nafo|vechan|kharcho|baki|chhe)\b/.test(lower)) return 'gu';
  if (/\b(eshtu|ivattu|laabha|kharchu|saala|hege|beku)\b/.test(lower)) return 'kn';
  if (/\b(entha|eroju|laabham|appu|cheppu)\b/.test(lower)) return 'te';
  if (/\b(evvalavu|inru|laabam|selavu|kadan|sollu)\b/.test(lower)) return 'ta';

  return 'en';
}

export async function askBusinessCopilotWithGemini(
  question: string,
  snapshot: BusinessWorkspaceSnapshot,
  language: LanguageCode,
  history: Array<{ role: 'user' | 'assistant'; text: string }> = [],
  languageMode: 'auto' | 'manual' = 'auto'
): Promise<{ answer: string; detectedLanguage: LanguageCode }> {
  const detectedLang = detectQuestionLanguage(question, languageMode, language);
  const langName = LANGUAGE_LABELS[detectedLang] || 'English';
  const recentHistory = history
    .slice(-8)
    .map((turn) => `${turn.role === 'user' ? 'User' : 'Assistant'}: ${turn.text}`)
    .join('\n');

  const systemInstruction = `You are the VyapaarVoice AI Business Co-Pilot for "${snapshot.business.name}".
Language Policy:
- Respond STRICTLY in ${langName} based on the user's current question (unless manual override was chosen).
- Do NOT inherit the language of older messages in conversation history if the current question uses a different language or script.
- If the target language is Hinglish, write naturally in Romanized Hindi mixed with clear English business words (e.g., "Aaj ki total bikri ₹1,770 hai aur ₹920 Udhaar par hai.").
- If the target language is English, reply in clean English.
- If Hindi, reply in Devanagari Hindi; if Marathi, reply in Devanagari Marathi; if Gujarati, Kannada, Telugu, or Tamil, reply in that script/language.
- Maintain conversational context (topics/entities) across history turns.
Grounding Policy:
- Rely strictly on the verified database figures provided below.
- Never invent numbers, fake transactions, or unsupported estimates. If data is absent, clearly say so and explain what to record. Keep the answer concise, structured, and actionable.`;

  const response = await generateTextWithResilience((model) => ({
    model,
    contents: `Verified Business Snapshot:\n${summarizeSnapshotForPrompt(snapshot)}${
      recentHistory ? `\n\nRecent Conversation:\n${recentHistory}` : ''
    }\n\nCurrent User Question: ${question}`,
    config: {
      systemInstruction,
    },
  }));

  return {
    answer: (response.text ?? '').trim(),
    detectedLanguage: detectedLang,
  };
}

export async function generateBusinessInsightsWithGemini(
  snapshot: BusinessWorkspaceSnapshot,
  language: LanguageCode
): Promise<string> {
  const langName = LANGUAGE_LABELS[language] || 'English';

  const prompt = `Analyze this Indian business's live financial snapshot and provide structured Business Insights in ${langName}.
Cover all 7 required areas clearly with headings:
1. Sales Growth
2. Profit Improvement
3. Expense Control
4. Inventory Optimization
5. Customer Credit Management
6. Risk Detection
7. Recommended Next Actions

Strict rule: Only cite figures present in the snapshot below. Clearly distinguish recorded figures from estimates. If a section has no recorded records yet (e.g. 0 sales or 0 products), state that data is not yet recorded and give the practical next step.

Snapshot:
${summarizeSnapshotForPrompt(snapshot)}`;

  const response = await generateTextWithResilience((model) => ({
    model,
    contents: prompt,
  }));

  return (response.text ?? '').trim();
}

export async function generateDailyBriefingWithGemini(
  snapshot: BusinessWorkspaceSnapshot,
  language: LanguageCode
): Promise<string> {
  const langName = LANGUAGE_LABELS[language] || 'English';

  const prompt = `Write a concise, practical daily shop briefing in ${langName} (4-5 bullet points max) for "${snapshot.business.name}" using ONLY the verified snapshot below. Highlight today's sales/profit, pending customer credit follow-ups, low stock alerts, and any urgent reminders or audit alerts.

${summarizeSnapshotForPrompt(snapshot)}`;

  const response = await generateTextWithResilience((model) => ({
    model,
    contents: prompt,
  }));

  return (response.text ?? '').trim();
}

export async function designBusinessCardWithGemini(
  promptText: string,
  snapshot: BusinessWorkspaceSnapshot,
  language: LanguageCode
): Promise<{
  tagline: string;
  description: string;
  openingHours: string;
  categories: string[];
  primaryColor: string;
  accentColor: string;
  templateId: 'golden-3d' | 'saffron-classic' | 'charcoal-amber';
}> {
  const langName = LANGUAGE_LABELS[language] || 'English';

  const response = await generateTextWithResilience((model) => ({
    model,
    contents: `Create a professional digital business card & mini storefront profile for "${snapshot.business.name}" (${snapshot.business.businessType}, ${snapshot.business.location}).
User's design instructions: "${promptText}"
Write tagline and description in ${langName}. Suggest golden-yellow, warm-orange, amber, or deep-charcoal hex colors matching the brand.`,
    config: {
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          tagline: { type: Type.STRING },
          description: { type: Type.STRING },
          openingHours: { type: Type.STRING },
          categories: { type: Type.ARRAY, items: { type: Type.STRING } },
          primaryColor: { type: Type.STRING },
          accentColor: { type: Type.STRING },
          templateId: { type: Type.STRING, description: 'golden-3d, saffron-classic, or charcoal-amber' },
        },
        required: ['tagline', 'description', 'openingHours', 'categories', 'primaryColor', 'accentColor', 'templateId'],
      },
    },
  }));

  return parseModelJson<{
    tagline: string;
    description: string;
    openingHours: string;
    categories: string[];
    primaryColor: string;
    accentColor: string;
    templateId: 'golden-3d' | 'saffron-classic' | 'charcoal-amber';
  }>(response.text ?? '{}', 'Business card designer');
}

export async function synthesizeSpeechWithGemini(
  text: string,
  language?: LanguageCode
): Promise<{ audioBase64: string; mimeType: string }> {
  const langLabel = language ? LANGUAGE_LABELS[language] : undefined;
  const ai = getAiClient('v1beta');
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await sleep(500);
    try {
      const response = await ai.models.generateContent({
        model: 'gemini-3.8-flash-lite-tts',
        contents: [
          {
            role: 'user',
            parts: [
              {
                text,
                speechMetadata: {
                  style: langLabel
                    ? `Warm, clear, helpful Indian business assistant speaking ${langLabel}`
                    : 'Warm, clear, helpful Indian business assistant',
                },
              },
            ],
          },
        ],
        config: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: 'Kore' },
            },
          },
        },
      });

      const inline = response.candidates?.[0]?.content?.parts?.[0]?.inlineData;
      const base64Audio = inline?.data;
      if (!base64Audio) {
        throw new Error('Speech synthesis did not return audio data.');
      }
      return {
        audioBase64: base64Audio,
        mimeType: inline?.mimeType || 'audio/wav',
      };
    } catch (err) {
      lastErr = err;
      const info = formatGeminiError(err);
      logGeminiErrorSafe('synthesizeSpeech', 'gemini-3.8-flash-lite-tts', err, info);
      if (!info.retryable) {
        throw new GeminiApiError(info.message, info.status, info.code);
      }
    }
  }
  const finalInfo = formatGeminiError(lastErr);
  throw new GeminiApiError(finalInfo.message, finalInfo.status, finalInfo.code);
}

export async function parsePurchaseBillWithGemini(
  base64Data: string,
  mimeType: string,
  language: LanguageCode = 'en'
): Promise<ParsedBillResult> {
  const normalizedMime = (mimeType || 'image/jpeg').split(';')[0].trim() || 'image/jpeg';
  const promptText = `You are an Indian retail inventory OCR parser for VyapaarVoice (${LANGUAGE_LABELS[language] || 'English'}).
Inspect this purchase bill / supplier invoice image or PDF carefully and extract every line item into clean structured JSON.
Rules:
- Extract product name, brand (if visible), barcode/SKU (if visible), category (e.g. Grains & Staples, Oils & Ghee, Dairy & Beverages, Spices & Condiments, Snacks & Packaged, General Groceries), unit (kg, ltr, pkt, pcs, box, dozen), quantity (positive number), purchasePrice (unit cost rate in INR), sellingPrice (MRP or suggested retail rate if shown, else estimate slightly above purchasePrice or 0), and minStockLevel (default 5).
- Never invent fake items that are not visible on the bill. If unclear, omit or set 0 for unknown prices.`;

  const ai = getAiClient();
  const attempts = [PRIMARY_TEXT_MODEL, FALLBACK_TEXT_MODEL];
  let lastErr: unknown;
  for (const model of attempts) {
    try {
      const response = await ai.models.generateContent({
        model,
        contents: {
          parts: [
            { inlineData: { mimeType: normalizedMime, data: base64Data } },
            { text: promptText },
          ],
        },
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              supplierName: { type: Type.STRING },
              billDate: { type: Type.STRING },
              notes: { type: Type.STRING },
              items: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    name: { type: Type.STRING },
                    brand: { type: Type.STRING },
                    sku: { type: Type.STRING },
                    barcode: { type: Type.STRING },
                    category: { type: Type.STRING },
                    unit: { type: Type.STRING },
                    quantity: { type: Type.NUMBER },
                    purchasePrice: { type: Type.NUMBER },
                    sellingPrice: { type: Type.NUMBER },
                    minStockLevel: { type: Type.NUMBER },
                  },
                  required: ['name', 'quantity'],
                },
              },
            },
            required: ['items'],
          },
        },
      });
      return parseModelJson<ParsedBillResult>(response.text ?? '{"items":[]}', 'Purchase bill scanner');
    } catch (err) {
      lastErr = err;
      const info = formatGeminiError(err);
      logGeminiErrorSafe('parsePurchaseBill', model, err, info);
      if (!info.retryable && !info.modelUnavailable) {
        throw new GeminiApiError(info.message, info.status, info.code);
      }
    }
  }
  const finalInfo = formatGeminiError(lastErr);
  throw new GeminiApiError(finalInfo.message, finalInfo.status, finalInfo.code);
}

export async function parseBulkInventoryVoiceWithGemini(
  transcript: string,
  language: LanguageCode = 'en'
): Promise<BulkProductImportRow[]> {
  const response = await generateTextWithResilience((model) => ({
    model,
    contents: `Extract ALL inventory restock / new products mentioned in this spoken or typed shopkeeper list (${LANGUAGE_LABELS[language] || 'English'}).
Text: "${transcript}"
Return JSON { items: [...] } with name, brand, category, unit (kg, ltr, pkt, pcs, box), quantity, purchasePrice (unit cost if mentioned else 0), sellingPrice (selling price if mentioned else 0), minStockLevel (default 5).`,
    config: {
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          items: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                name: { type: Type.STRING },
                brand: { type: Type.STRING },
                category: { type: Type.STRING },
                unit: { type: Type.STRING },
                quantity: { type: Type.NUMBER },
                purchasePrice: { type: Type.NUMBER },
                sellingPrice: { type: Type.NUMBER },
                minStockLevel: { type: Type.NUMBER },
              },
              required: ['name', 'quantity'],
            },
          },
        },
        required: ['items'],
      },
    },
  }));
  const parsed = parseModelJson<{ items?: BulkProductImportRow[] }>(
    response.text ?? '{"items":[]}',
    'Bulk inventory voice parser'
  );
  return Array.isArray(parsed.items) ? parsed.items : [];
}

export async function generateProductIllustrationWithGemini(
  productName: string,
  category?: string
): Promise<{ imageUrl: string; modelUsed: string } | null> {
  const cleanName = (productName || '').trim();
  if (!cleanName || !process.env.GEMINI_API_KEY?.trim()) {
    return null;
  }
  try {
    const ai = getAiClient();
    const catHint = category?.trim() ? ` (${category.trim()})` : '';
    const response = await ai.models.generateContent({
      model: 'gemini-3.1-flash-lite-image',
      contents: {
        parts: [
          {
            text: `Clean flat studio product illustration of ${cleanName}${catHint} for an Indian neighborhood grocery/retail digital catalog, centered on a soft warm cream background, no text overlays, sharp simple packaging silhouette.`,
          },
        ],
      },
      config: {
        imageConfig: {
          aspectRatio: '1:1',
        },
      },
    });
    for (const part of response.candidates?.[0]?.content?.parts ?? []) {
      if (part.inlineData?.data) {
        const mime = part.inlineData.mimeType || 'image/png';
        if (/^image\/(png|jpeg|jpg|webp)$/i.test(mime)) {
          return {
            imageUrl: `data:${mime};base64,${part.inlineData.data}`,
            modelUsed: 'gemini-3.1-flash-lite-image',
          };
        }
      }
    }
    return null;
  } catch (err) {
    const info = formatGeminiError(err);
    logGeminiErrorSafe('generateProductIllustration', 'gemini-3.1-flash-lite-image', err, info);
    return null;
  }
}

