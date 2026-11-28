import express, { type Request, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { User } from '@supabase/supabase-js';
import type {
  BusinessWorkspaceSnapshot,
  LanguageCode,
  ParsedVoiceCommand,
  PaymentMode,
  VoiceActionResult,
} from './shared/types.ts';
import {
  getSystemDiagnostics,
  verifySupabaseUser,
} from './server/supabase.ts';
import {
  createDemoUndoSnapshot,
  demoAdjustStock,
  demoApplyAccountingFix,
  demoCancelSale,
  demoCreateExpense,
  demoCreateFeedback,
  demoCreateIssueReport,
  demoCreateReminder,
  demoCreateSale,
  demoDeleteExpense,
  demoDeleteProduct,
  demoDeleteReminder,
  demoFindProduct,
  demoRecordCredit,
  demoRecordPayment,
  demoRecordSalesReturn,
  demoToggleReminder,
  demoUpdateBusiness,
  demoUpsertBusinessCard,
  demoUpsertCustomer,
  demoUpsertProduct,
  getDemoPublicStorefront,
  getDemoWorkspaceSnapshot,
  restoreDemoUndoSnapshot,
  type CreateSaleInput,
} from './server/demoStore.ts';
import {
  BusinessOnboardingRequiredError,
  ForbiddenBusinessError,
  dbAdjustStock,
  dbApplyAccountingFix,
  dbCancelSale,
  dbCompleteBusinessSetup,
  dbCreateExpense,
  dbCreateFeedback,
  dbCreateIssueReport,
  dbCreateReminder,
  dbCreateSale,
  dbDeleteExpense,
  dbDeleteProduct,
  dbDeleteReminder,
  dbFetchPublicStorefront,
  dbRecordCredit,
  dbRecordPayment,
  dbRecordSalesReturn,
  dbToggleReminder,
  dbUpdateBusiness,
  dbUpsertBusinessCard,
  dbUpsertCustomer,
  dbUpsertProduct,
  fetchWorkspaceSnapshot,
} from './server/db.ts';
import {
  GeminiApiError,
  askBusinessCopilotWithGemini,
  designBusinessCardWithGemini,
  generateBusinessInsightsWithGemini,
  generateDailyBriefingWithGemini,
  parseVoiceCommandWithGemini,
  synthesizeSpeechWithGemini,
  transcribeAudioWithGemini,
} from './server/gemini.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load local .env file if present when running standalone via node/tsx
try {
  const envFile = path.join(__dirname, '.env');
  if (fs.existsSync(envFile) && typeof process.loadEnvFile === 'function') {
    process.loadEnvFile(envFile);
  }
} catch {
  // Ignore missing or unreadable .env
}

const VALID_LANGS: LanguageCode[] = ['en', 'hi', 'mr', 'gu', 'kn', 'te', 'ta'];

const app = express();
app.use(express.json({ limit: '15mb' }));

type WorkspaceContext =
  | { mode: 'demo'; user: null; businessId?: string }
  | { mode: 'supabase'; user: User; businessId?: string };

async function resolveContext(req: Request, res: Response): Promise<WorkspaceContext | null> {
  const isDemoHeader = req.headers['x-demo-mode'] === 'true';
  const authHeader = req.headers.authorization || '';
  const requestedBizHeader = typeof req.headers['x-business-id'] === 'string'
    ? req.headers['x-business-id'].trim() || undefined
    : undefined;

  if (authHeader.startsWith('Bearer ')) {
    const user = await verifySupabaseUser(req);
    if (!user) {
      res.status(401).json({
        code: 'INVALID_SESSION',
        error: 'Invalid or expired authentication session. Please sign in again.',
      });
      return null;
    }
    return { mode: 'supabase', user, businessId: requestedBizHeader };
  }

  if (isDemoHeader) {
    return { mode: 'demo', user: null };
  }

  res.status(401).json({
    code: 'AUTH_REQUIRED',
    error: 'Authentication required. Sign in with your account or switch to Demo Mode.',
  });
  return null;
}

function sendRouteError(res: Response, err: unknown, defaultStatus: number, fallbackMessage: string) {
  if (err instanceof ForbiddenBusinessError) {
    res.status(403).json({ code: err.code, error: err.message });
    return;
  }
  const msg = err instanceof Error ? err.message : fallbackMessage;
  const isSchemaMissing = /schema cache|could not find the table|relation .* does not exist/i.test(msg);
  res.status(isSchemaMissing ? 503 : defaultStatus).json({
    code: isSchemaMissing ? 'SCHEMA_NOT_READY' : undefined,
    error: msg,
  });
}

async function getSnapshotForContext(ctx: WorkspaceContext): Promise<BusinessWorkspaceSnapshot> {
  if (ctx.mode === 'demo') return getDemoWorkspaceSnapshot();
  return fetchWorkspaceSnapshot(ctx.user, ctx.businessId);
}

// Health & system diagnostics (exposes booleans only, never secrets)
app.get('/api/health', async (_req, res) => {
  const diagnostics = await getSystemDiagnostics();
  res.json({ status: 'ok', service: 'vyapaarvoice', diagnostics });
});

app.get('/api/diagnostics', async (_req, res) => {
  res.json(await getSystemDiagnostics());
});

app.get('/api/setup/schema-sql', (_req, res) => {
  try {
    const sqlPath = path.join(__dirname, 'supabase', 'migrations', '001_initial_schema.sql');
    const sql = fs.readFileSync(sqlPath, 'utf8');
    res.json({ sql });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Unable to read SQL migration file.' });
  }
});

// Public Mini Storefront / Digital Business Card endpoint (published data only)
app.get('/api/public/store/:slug', async (req, res) => {
  try {
    const slug = String(req.params.slug || '').trim();
    if (!slug) {
      res.status(400).json({ error: 'Store slug is required.' });
      return;
    }
    const dbStore = await dbFetchPublicStorefront(slug);
    if (dbStore) {
      res.json(dbStore);
      return;
    }
    const demoStore = getDemoPublicStorefront(slug);
    if (demoStore) {
      res.json(demoStore);
      return;
    }
    res.status(404).json({ error: 'Published storefront not found for this link.' });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Unable to load public storefront.' });
  }
});

// Workspace Snapshot
app.get('/api/workspace', async (req, res) => {
  try {
    const ctx = await resolveContext(req, res);
    if (!ctx) return;
    const snapshot = await getSnapshotForContext(ctx);
    res.json({ snapshot });
  } catch (err) {
    if (err instanceof BusinessOnboardingRequiredError) {
      res.json({
        needsBusinessSetup: true,
        suggestedProfile: err.suggestedProfile,
      });
      return;
    }
    sendRouteError(res, err, 500, 'Failed to load workspace.');
  }
});

// Complete Business Setup (First-time Google OAuth onboarding or incomplete-profile recovery)
app.post('/api/business/setup', async (req, res) => {
  try {
    const ctx = await resolveContext(req, res);
    if (!ctx) return;
    if (ctx.mode === 'demo') {
      res.json({ snapshot: getDemoWorkspaceSnapshot() });
      return;
    }
    const { ownerName, mobileNumber, businessName, businessType, businessLocation, preferredLanguage } = req.body as {
      ownerName?: string;
      mobileNumber?: string;
      businessName?: string;
      businessType?: string;
      businessLocation?: string;
      preferredLanguage?: LanguageCode;
    };
    if (!ownerName?.trim() || !businessName?.trim() || !businessLocation?.trim()) {
      res.status(400).json({ error: 'Owner name, business name, and location are required.' });
      return;
    }
    const snapshot = await dbCompleteBusinessSetup(ctx.user, {
      ownerName: ownerName.trim(),
      mobileNumber: (mobileNumber || '').trim(),
      businessName: businessName.trim(),
      businessType: (businessType || 'Kirana & General Store').trim(),
      businessLocation: businessLocation.trim(),
      preferredLanguage,
    });
    res.status(201).json({ snapshot });
  } catch (err) {
    sendRouteError(res, err, 400, 'Failed to complete business setup.');
  }
});

// Update Business Profile & Preferences
app.patch('/api/business', async (req, res) => {
  try {
    const ctx = await resolveContext(req, res);
    if (!ctx) return;
    const patch = req.body as Record<string, unknown>;
    const snapshot =
      ctx.mode === 'demo'
        ? demoUpdateBusiness(patch)
        : await dbUpdateBusiness(ctx.user, patch, ctx.businessId);
    res.json({ snapshot });
  } catch (err) {
    sendRouteError(res, err, 500, 'Failed to update business profile.');
  }
});

// Sales CRUD
app.post('/api/sales', async (req, res) => {
  try {
    const ctx = await resolveContext(req, res);
    if (!ctx) return;
    const body = req.body as CreateSaleInput;
    if (!Array.isArray(body.items) || body.items.length === 0) {
      res.status(400).json({ error: 'At least one item line is required to create a sale.' });
      return;
    }
    if (body.paymentMode === 'Udhaar' && !body.customerId && !body.customerName?.trim()) {
      res.status(400).json({ error: 'Customer name or selection is required for Udhaar sales.' });
      return;
    }
    const snapshot =
      ctx.mode === 'demo'
        ? demoCreateSale(body).snapshot
        : await dbCreateSale(ctx.user, body, ctx.businessId);
    res.status(201).json({ snapshot });
  } catch (err) {
    sendRouteError(res, err, 400, 'Failed to record sale.');
  }
});

app.post('/api/sales/:id/cancel', async (req, res) => {
  try {
    const ctx = await resolveContext(req, res);
    if (!ctx) return;
    const snapshot =
      ctx.mode === 'demo'
        ? demoCancelSale(req.params.id)
        : await dbCancelSale(ctx.user, req.params.id, ctx.businessId);
    if (!snapshot) {
      res.status(404).json({ error: 'Sale invoice not found or already cancelled.' });
      return;
    }
    res.json({ snapshot });
  } catch (err) {
    sendRouteError(res, err, 500, 'Failed to cancel sale.');
  }
});

app.post('/api/sales/:id/return', async (req, res) => {
  try {
    const ctx = await resolveContext(req, res);
    if (!ctx) return;
    const { saleItemId, returnedQuantity, refundMode, reason } = req.body as {
      saleItemId: string;
      returnedQuantity: number;
      refundMode: 'Cash' | 'UPI' | 'CreditAdjustment';
      reason?: string;
    };
    if (!saleItemId || !returnedQuantity || Number(returnedQuantity) <= 0) {
      res.status(400).json({ error: 'Valid invoice line item and positive return quantity are required.' });
      return;
    }
    const payload = {
      saleId: req.params.id,
      saleItemId,
      returnedQuantity: Number(returnedQuantity),
      refundMode: refundMode || 'Cash',
      reason: reason || '',
    };
    const snapshot =
      ctx.mode === 'demo'
        ? demoRecordSalesReturn(payload).snapshot
        : await dbRecordSalesReturn(ctx.user, payload, ctx.businessId);
    res.status(201).json({ snapshot });
  } catch (err) {
    sendRouteError(res, err, 400, 'Failed to process sales return.');
  }
});

// Expenses CRUD
app.post('/api/expenses', async (req, res) => {
  try {
    const ctx = await resolveContext(req, res);
    if (!ctx) return;
    const { title, category, amount, paymentMode, expenseDate, notes } = req.body as {
      title: string;
      category?: string;
      amount: number;
      paymentMode?: 'Cash' | 'UPI' | 'Bank';
      expenseDate?: string;
      notes?: string;
    };
    if (!title?.trim() || !amount || Number(amount) <= 0) {
      res.status(400).json({ error: 'Expense title and positive amount are required.' });
      return;
    }
    const payload = {
      title,
      category: category || 'Operating Expense',
      amount: Number(amount),
      paymentMode: paymentMode || 'Cash',
      expenseDate,
      notes,
      source: 'manual' as const,
    };
    const snapshot =
      ctx.mode === 'demo'
        ? demoCreateExpense(payload).snapshot
        : await dbCreateExpense(ctx.user, payload, ctx.businessId);
    res.status(201).json({ snapshot });
  } catch (err) {
    sendRouteError(res, err, 400, 'Failed to record expense.');
  }
});

app.delete('/api/expenses/:id', async (req, res) => {
  try {
    const ctx = await resolveContext(req, res);
    if (!ctx) return;
    const snapshot =
      ctx.mode === 'demo'
        ? demoDeleteExpense(req.params.id)
        : await dbDeleteExpense(ctx.user, req.params.id, ctx.businessId);
    if (!snapshot) {
      res.status(404).json({ error: 'Expense record not found.' });
      return;
    }
    res.json({ snapshot });
  } catch (err) {
    sendRouteError(res, err, 500, 'Failed to cancel expense.');
  }
});

// Customers, Udhaar & Payments
app.post('/api/customers', async (req, res) => {
  try {
    const ctx = await resolveContext(req, res);
    if (!ctx) return;
    const { id, name, phone, address, notes } = req.body as {
      id?: string;
      name: string;
      phone?: string;
      address?: string;
      notes?: string;
    };
    if (!name?.trim()) {
      res.status(400).json({ error: 'Customer name is required.' });
      return;
    }
    const snapshot =
      ctx.mode === 'demo'
        ? demoUpsertCustomer({ id, name, phone, address, notes }).snapshot
        : await dbUpsertCustomer(ctx.user, { id, name, phone, address, notes }, ctx.businessId);
    res.status(201).json({ snapshot });
  } catch (err) {
    sendRouteError(res, err, 400, 'Failed to save customer.');
  }
});

app.post('/api/credit', async (req, res) => {
  try {
    const ctx = await resolveContext(req, res);
    if (!ctx) return;
    const { customerId, customerName, phone, entryType, amount, note, createSale } = req.body as {
      customerId?: string;
      customerName: string;
      phone?: string;
      entryType?: 'credit_given' | 'adjustment';
      amount: number;
      note?: string;
      createSale?: boolean;
    };
    if (!customerName?.trim() || !amount || Number(amount) <= 0) {
      res.status(400).json({ error: 'Customer name and positive Rupee amount are required.' });
      return;
    }
    const payload = {
      customerId,
      customerName,
      phone,
      entryType,
      amount: Number(amount),
      note,
      createSale,
      source: 'manual' as const,
    };
    const snapshot =
      ctx.mode === 'demo'
        ? demoRecordCredit(payload).snapshot
        : await dbRecordCredit(ctx.user, payload, ctx.businessId);
    res.status(201).json({ snapshot });
  } catch (err) {
    sendRouteError(res, err, 400, 'Failed to record credit.');
  }
});

app.post('/api/payments', async (req, res) => {
  try {
    const ctx = await resolveContext(req, res);
    if (!ctx) return;
    const { customerId, customerName, saleId, amount, paymentMode, paymentDate, referenceNumber, note } = req.body as {
      customerId?: string;
      customerName?: string;
      saleId?: string;
      amount: number;
      paymentMode?: 'Cash' | 'UPI' | 'Bank';
      paymentDate?: string;
      referenceNumber?: string;
      note?: string;
    };
    if (!amount || Number(amount) <= 0) {
      res.status(400).json({ error: 'Positive payment amount is required.' });
      return;
    }
    const payload = {
      customerId,
      customerName,
      saleId,
      amount: Number(amount),
      paymentMode: paymentMode || 'Cash',
      paymentDate,
      referenceNumber,
      note,
      source: 'manual' as const,
    };
    const snapshot =
      ctx.mode === 'demo'
        ? demoRecordPayment(payload).snapshot
        : await dbRecordPayment(ctx.user, payload, ctx.businessId);
    res.status(201).json({ snapshot });
  } catch (err) {
    sendRouteError(res, err, 400, 'Failed to record payment.');
  }
});

// Inventory Products & Stock Movements
app.post('/api/products', async (req, res) => {
  try {
    const ctx = await resolveContext(req, res);
    if (!ctx) return;
    const { id, name, category, unit, purchasePrice, sellingPrice, availableStock, minStockLevel, mode } = req.body as {
      id?: string;
      name: string;
      category?: string;
      unit?: string;
      purchasePrice?: number;
      sellingPrice?: number;
      availableStock: number;
      minStockLevel?: number;
      mode?: 'set' | 'add' | 'subtract';
    };
    if (!name?.trim() || availableStock === undefined || Number(availableStock) < 0) {
      res.status(400).json({ error: 'Product name and non-negative stock quantity are required.' });
      return;
    }
    const payload = {
      id,
      name,
      category,
      unit,
      purchasePrice: purchasePrice !== undefined ? Number(purchasePrice) : undefined,
      sellingPrice: sellingPrice !== undefined ? Number(sellingPrice) : undefined,
      availableStock: Number(availableStock),
      minStockLevel: minStockLevel !== undefined ? Number(minStockLevel) : undefined,
      mode,
    };
    const snapshot =
      ctx.mode === 'demo'
        ? demoUpsertProduct(payload).snapshot
        : await dbUpsertProduct(ctx.user, payload, ctx.businessId);
    res.status(201).json({ snapshot });
  } catch (err) {
    sendRouteError(res, err, 400, 'Failed to save product.');
  }
});

app.patch('/api/products/:id/adjust', async (req, res) => {
  try {
    const ctx = await resolveContext(req, res);
    if (!ctx) return;
    const delta = Number((req.body as { delta: number }).delta || 0);
    const snapshot =
      ctx.mode === 'demo'
        ? demoAdjustStock(req.params.id, delta)?.snapshot
        : await dbAdjustStock(ctx.user, req.params.id, delta, ctx.businessId);
    if (!snapshot) {
      res.status(404).json({ error: 'Product not found.' });
      return;
    }
    res.json({ snapshot });
  } catch (err) {
    sendRouteError(res, err, 400, 'Failed to adjust stock.');
  }
});

app.delete('/api/products/:id', async (req, res) => {
  try {
    const ctx = await resolveContext(req, res);
    if (!ctx) return;
    const snapshot =
      ctx.mode === 'demo'
        ? demoDeleteProduct(req.params.id)
        : await dbDeleteProduct(ctx.user, req.params.id, ctx.businessId);
    if (!snapshot) {
      res.status(404).json({ error: 'Product not found.' });
      return;
    }
    res.json({ snapshot });
  } catch (err) {
    sendRouteError(res, err, 500, 'Failed to delete product.');
  }
});

// Accounting Error Detector Confirmed Fix
app.post('/api/audit/fix', async (req, res) => {
  try {
    const ctx = await resolveContext(req, res);
    if (!ctx) return;
    const { issueId } = req.body as { issueId: string };
    if (!issueId) {
      res.status(400).json({ error: 'Issue ID is required.' });
      return;
    }
    const snapshot =
      ctx.mode === 'demo'
        ? demoApplyAccountingFix(issueId)
        : await dbApplyAccountingFix(ctx.user, issueId, ctx.businessId);
    res.json({ snapshot });
  } catch (err) {
    sendRouteError(res, err, 400, 'Unable to apply accounting fix.');
  }
});

// Reminders
app.post('/api/reminders', async (req, res) => {
  try {
    const ctx = await resolveContext(req, res);
    if (!ctx) return;
    const { title, category, dueDate, dueTime, customerId } = req.body as {
      title: string;
      category?: 'Payment' | 'Supplier' | 'Stock' | 'General';
      dueDate: string;
      dueTime?: string;
      customerId?: string;
    };
    if (!title?.trim()) {
      res.status(400).json({ error: 'Reminder title is required.' });
      return;
    }
    const payload = {
      title,
      category: category || 'General',
      dueDate: dueDate || new Date().toISOString().slice(0, 10),
      dueTime,
      customerId,
      source: 'manual' as const,
    };
    const snapshot =
      ctx.mode === 'demo'
        ? demoCreateReminder(payload).snapshot
        : await dbCreateReminder(ctx.user, payload, ctx.businessId);
    res.status(201).json({ snapshot });
  } catch (err) {
    sendRouteError(res, err, 400, 'Failed to create reminder.');
  }
});

app.patch('/api/reminders/:id/toggle', async (req, res) => {
  try {
    const ctx = await resolveContext(req, res);
    if (!ctx) return;
    const snapshot =
      ctx.mode === 'demo'
        ? demoToggleReminder(req.params.id)
        : await dbToggleReminder(ctx.user, req.params.id, ctx.businessId);
    if (!snapshot) {
      res.status(404).json({ error: 'Reminder not found.' });
      return;
    }
    res.json({ snapshot });
  } catch (err) {
    sendRouteError(res, err, 500, 'Failed to update reminder.');
  }
});

app.delete('/api/reminders/:id', async (req, res) => {
  try {
    const ctx = await resolveContext(req, res);
    if (!ctx) return;
    const snapshot =
      ctx.mode === 'demo'
        ? demoDeleteReminder(req.params.id)
        : await dbDeleteReminder(ctx.user, req.params.id, ctx.businessId);
    if (!snapshot) {
      res.status(404).json({ error: 'Reminder not found.' });
      return;
    }
    res.json({ snapshot });
  } catch (err) {
    sendRouteError(res, err, 500, 'Failed to delete reminder.');
  }
});

// Business Card & Mini Storefront
app.put('/api/business-card', async (req, res) => {
  try {
    const ctx = await resolveContext(req, res);
    if (!ctx) return;
    const snapshot =
      ctx.mode === 'demo'
        ? demoUpsertBusinessCard(req.body)
        : await dbUpsertBusinessCard(ctx.user, req.body, ctx.businessId);
    res.json({ snapshot });
  } catch (err) {
    sendRouteError(res, err, 400, 'Failed to update digital business card.');
  }
});

app.post('/api/business-card/ai-draft', async (req, res) => {
  try {
    const ctx = await resolveContext(req, res);
    if (!ctx) return;
    const { promptText, language } = req.body as { promptText: string; language?: LanguageCode };
    if (!promptText?.trim()) {
      res.status(400).json({ error: 'Please describe your shop style or message.' });
      return;
    }
    const lang: LanguageCode = language && VALID_LANGS.includes(language) ? language : 'en';
    const snapshot = await getSnapshotForContext(ctx);
    const draft = await designBusinessCardWithGemini(promptText.trim(), snapshot, lang);
    res.json({ draft });
  } catch (err) {
    const status = err instanceof GeminiApiError ? err.statusCode : 500;
    res.status(status).json({ error: err instanceof Error ? err.message : 'AI card designer failed.' });
  }
});

// Feedback & Issue Reports
app.post('/api/feedback', async (req, res) => {
  try {
    const ctx = await resolveContext(req, res);
    if (!ctx) return;
    const { title, description } = req.body as { title: string; description: string };
    if (!title?.trim() || !description?.trim()) {
      res.status(400).json({ error: 'Title and description are required.' });
      return;
    }
    const snapshot =
      ctx.mode === 'demo'
        ? demoCreateFeedback({ title, description }).snapshot
        : await dbCreateFeedback(ctx.user, { title, description }, ctx.businessId);
    res.status(201).json({ snapshot });
  } catch (err) {
    sendRouteError(res, err, 400, 'Failed to submit feedback.');
  }
});

app.post('/api/issues', async (req, res) => {
  try {
    const ctx = await resolveContext(req, res);
    if (!ctx) return;
    const { title, severity, description } = req.body as {
      title: string;
      severity?: 'low' | 'medium' | 'high';
      description: string;
    };
    if (!title?.trim() || !description?.trim()) {
      res.status(400).json({ error: 'Title and issue description are required.' });
      return;
    }
    const payload = { title, severity: severity || 'medium', description };
    const snapshot =
      ctx.mode === 'demo'
        ? demoCreateIssueReport(payload).snapshot
        : await dbCreateIssueReport(ctx.user, payload, ctx.businessId);
    res.status(201).json({ snapshot });
  } catch (err) {
    sendRouteError(res, err, 400, 'Failed to submit issue report.');
  }
});

// Voice Transcription (Gemini 3.5 Transcribe)
app.post('/api/voice/transcribe', async (req, res) => {
  try {
    const ctx = await resolveContext(req, res);
    if (!ctx) return;
    const { audioBase64, mimeType, language } = req.body as {
      audioBase64: string;
      mimeType?: string;
      language?: LanguageCode;
    };
    if (!audioBase64) {
      res.status(400).json({ error: 'Audio data is required.' });
      return;
    }
    const lang: LanguageCode = language && VALID_LANGS.includes(language) ? language : 'en';
    const transcript = await transcribeAudioWithGemini(audioBase64, mimeType || 'audio/webm', lang);
    res.json({ transcript });
  } catch (err) {
    const status = err instanceof GeminiApiError ? err.statusCode : 500;
    res.status(status).json({ error: err instanceof Error ? err.message : 'Failed to transcribe audio.' });
  }
});

// Voice Command Analysis + Confirmed Execution
app.post('/api/voice/command', async (req, res) => {
  try {
    const ctx = await resolveContext(req, res);
    if (!ctx) return;
    const { transcript, language, previewOnly, confirmedCommand } = req.body as {
      transcript: string;
      language?: LanguageCode;
      previewOnly?: boolean;
      confirmedCommand?: ParsedVoiceCommand;
    };
    if (!transcript?.trim() && !confirmedCommand) {
      res.status(400).json({ error: 'Voice or text command cannot be empty.' });
      return;
    }

    const prefLang: LanguageCode = language && VALID_LANGS.includes(language) ? language : 'en';
    const currentSnap = await getSnapshotForContext(ctx);
    const parsed: ParsedVoiceCommand =
      !previewOnly && confirmedCommand && confirmedCommand.intent
        ? {
            ...confirmedCommand,
            needsClarification: false,
            detectedLanguage: confirmedCommand.detectedLanguage || prefLang,
            replyText:
              confirmedCommand.replyText ||
              `Confirmed ${confirmedCommand.intent} entry.`,
          }
        : await parseVoiceCommandWithGemini(transcript.trim(), prefLang, currentSnap);

    if (parsed.needsClarification || previewOnly) {
      res.json({
        preview: parsed,
        requiresConfirmation: true,
        snapshot: currentSnap,
      });
      return;
    }

    let undoToken: string | undefined;
    let actionSummary = '';
    let queryReport: VoiceActionResult['queryReport'];
    let updatedSnap = currentSnap;

    if (ctx.mode === 'demo') {
      undoToken = createDemoUndoSnapshot();
    }

    if (parsed.intent === 'RECORD_SALE') {
      const matched =
        ctx.mode === 'demo'
          ? demoFindProduct(parsed.itemName)
          : currentSnap.products.find(
              (p) =>
                p.name.toLowerCase() === (parsed.itemName || '').toLowerCase() ||
                p.name.toLowerCase().includes((parsed.itemName || '').toLowerCase())
            );
      const qty = parsed.quantity && parsed.quantity > 0 ? parsed.quantity : 1;
      const computedAmount =
        parsed.amount && parsed.amount > 0
          ? parsed.amount
          : matched && qty
            ? matched.sellingPrice * qty
            : 0;

      if (computedAmount > 0) {
        const paymentMode: PaymentMode =
          parsed.paymentMode === 'UPI' || parsed.paymentMode === 'Udhaar' || parsed.paymentMode === 'Mixed'
            ? parsed.paymentMode
            : 'Cash';
        if ((paymentMode === 'Udhaar' || paymentMode === 'Mixed') && !parsed.customerName?.trim()) {
          res.status(400).json({
            error: 'Customer name is required for Udhaar or Mixed credit sales.',
          });
          return;
        }
        const unitPrice = parsed.unitPrice && parsed.unitPrice > 0 ? parsed.unitPrice : computedAmount / qty;
        const saleInput: CreateSaleInput = {
          customerName: parsed.customerName?.trim() || undefined,
          paymentMode,
          discountAmount: parsed.discountAmount || 0,
          source: 'voice',
          voiceTranscript: transcript.trim(),
          notes: parsed.title || 'Voice recorded sale',
          items: [
            {
              productId: matched?.id,
              productName: matched?.name || parsed.itemName || parsed.title || 'Counter Sale',
              quantity: qty,
              unit: matched?.unit || parsed.unit || 'pcs',
              unitPrice,
            },
          ],
        };
        updatedSnap =
          ctx.mode === 'demo'
            ? demoCreateSale(saleInput).snapshot
            : await dbCreateSale(ctx.user, saleInput, ctx.businessId);
        actionSummary = `Recorded Sale: ${saleInput.items[0].productName} · ₹${computedAmount.toLocaleString('en-IN')} (${paymentMode})`;
      } else {
        res.status(400).json({ error: 'A positive Rupee amount is needed before saving this sale.' });
        return;
      }
    } else if (parsed.intent === 'RECORD_EXPENSE') {
      if (parsed.amount && parsed.amount > 0) {
        const expInput = {
          title: parsed.title || parsed.itemName || 'Shop Expense',
          category: parsed.category || 'Operating Expense',
          amount: parsed.amount,
          paymentMode: (parsed.paymentMode === 'UPI' ? 'UPI' : 'Cash') as 'Cash' | 'UPI',
          source: 'voice' as const,
        };
        updatedSnap =
          ctx.mode === 'demo'
            ? demoCreateExpense(expInput).snapshot
            : await dbCreateExpense(ctx.user, expInput, ctx.businessId);
        actionSummary = `Recorded Expense: ${expInput.title} · ₹${expInput.amount.toLocaleString('en-IN')}`;
      } else {
        actionSummary = 'Amount is needed before saving this expense.';
      }
    } else if (parsed.intent === 'RECORD_UDHAAR_GIVE') {
      if (parsed.customerName && parsed.amount && parsed.amount > 0) {
        const crInput = {
          customerName: parsed.customerName,
          entryType: 'credit_given' as const,
          amount: parsed.amount,
          note: parsed.title || parsed.itemName || 'Credit purchase (Voice)',
          source: 'voice' as const,
          createSale: true,
        };
        updatedSnap =
          ctx.mode === 'demo'
            ? demoRecordCredit(crInput).snapshot
            : await dbRecordCredit(ctx.user, crInput, ctx.businessId);
        actionSummary = `Recorded Udhaar: ${parsed.customerName} · +₹${parsed.amount.toLocaleString('en-IN')}`;
      } else {
        actionSummary = 'Customer name and amount are needed for Udhaar.';
      }
    } else if (parsed.intent === 'RECORD_UDHAAR_PAYMENT') {
      if (parsed.customerName && parsed.amount && parsed.amount > 0) {
        const payInput = {
          customerName: parsed.customerName,
          amount: parsed.amount,
          paymentMode: (parsed.paymentMode === 'UPI' ? 'UPI' : 'Cash') as 'Cash' | 'UPI',
          note: parsed.title || 'Udhaar payment received (Voice)',
          source: 'voice' as const,
        };
        updatedSnap =
          ctx.mode === 'demo'
            ? demoRecordPayment(payInput).snapshot
            : await dbRecordPayment(ctx.user, payInput, ctx.businessId);
        actionSummary = `Payment Received: ${parsed.customerName} · ₹${parsed.amount.toLocaleString('en-IN')}`;
      } else {
        actionSummary = 'Customer name and amount are needed for payment.';
      }
    } else if (parsed.intent === 'UPDATE_INVENTORY') {
      if (parsed.itemName && parsed.quantity !== undefined) {
        const op =
          parsed.stockOperation === 'set' || parsed.stockOperation === 'subtract' ? parsed.stockOperation : 'add';
        const prodInput = {
          name: parsed.itemName,
          availableStock: Math.abs(parsed.quantity),
          unit: parsed.unit,
          sellingPrice: parsed.unitPrice,
          category: parsed.category,
          mode: op as 'set' | 'add' | 'subtract',
        };
        updatedSnap =
          ctx.mode === 'demo'
            ? demoUpsertProduct(prodInput).snapshot
            : await dbUpsertProduct(ctx.user, prodInput, ctx.businessId);
        actionSummary = `Updated Inventory: ${parsed.itemName} (${op} ${parsed.quantity})`;
      } else {
        actionSummary = 'Product name and quantity are needed to update inventory.';
      }
    } else if (parsed.intent === 'CREATE_REMINDER') {
      const remInput = {
        title: parsed.title || transcript.trim(),
        category: parsed.reminderCategory || 'General',
        dueDate: parsed.reminderDate || new Date().toISOString().slice(0, 10),
        dueTime: parsed.reminderTime,
        source: 'voice' as const,
      };
      updatedSnap =
        ctx.mode === 'demo'
          ? demoCreateReminder(remInput).snapshot
          : await dbCreateReminder(ctx.user, remInput, ctx.businessId);
      actionSummary = `Reminder Created: ${remInput.title} (${remInput.dueDate})`;
    } else if (parsed.intent === 'QUERY_REPORT') {
      queryReport = {
        salesToday: currentSnap.todayMetrics.sales,
        expensesToday: currentSnap.todayMetrics.expenses,
        profitToday: currentSnap.todayMetrics.profit,
        pendingUdhaar: currentSnap.pendingUdhaarTotal,
        lowStockItems: currentSnap.lowStockProducts.map((p) => `${p.name} (${p.availableStock} ${p.unit})`),
      };
      actionSummary = `Summary: Today's Sales ₹${currentSnap.todayMetrics.sales.toLocaleString('en-IN')} · Pending Udhaar ₹${currentSnap.pendingUdhaarTotal.toLocaleString('en-IN')}`;
    } else {
      actionSummary = 'Analyzed query — no ledger mutation performed.';
    }

    const result: VoiceActionResult = {
      intent: parsed.intent,
      transcript: transcript.trim(),
      replyText: parsed.replyText,
      language: parsed.detectedLanguage || prefLang,
      actionSummary,
      undoToken,
      queryReport,
    };

    res.json({ result, snapshot: updatedSnap });
  } catch (err) {
    if (err instanceof GeminiApiError) {
      res.status(err.statusCode).json({ error: err.message });
      return;
    }
    sendRouteError(res, err, 500, 'Failed to process voice command.');
  }
});

// Undo Demo Voice Command
app.post('/api/voice/undo', async (req, res) => {
  const ctx = await resolveContext(req, res);
  if (!ctx) return;
  const { undoToken } = req.body as { undoToken: string };
  if (ctx.mode !== 'demo' || !undoToken || !restoreDemoUndoSnapshot(undoToken)) {
    res.status(400).json({ error: 'Undo is available for recent Demo Mode voice actions only.' });
    return;
  }
  res.json({ snapshot: getDemoWorkspaceSnapshot() });
});

// Speech Synthesis (Gemini 3.8 Flash Lite TTS)
app.post('/api/voice/speak', async (req, res) => {
  try {
    const ctx = await resolveContext(req, res);
    if (!ctx) return;
    const { text } = req.body as { text: string };
    if (!text?.trim()) {
      res.status(400).json({ error: 'Text is required.' });
      return;
    }
    const { audioBase64, mimeType } = await synthesizeSpeechWithGemini(text.trim());
    res.json({ audioBase64, mimeType });
  } catch (err) {
    const status = err instanceof GeminiApiError ? err.statusCode : 500;
    res.status(status).json({ error: err instanceof Error ? err.message : 'Failed to synthesize speech.' });
  }
});

// AI Business Co-Pilot Q&A
app.post('/api/copilot', async (req, res) => {
  try {
    const ctx = await resolveContext(req, res);
    if (!ctx) return;
    const { question, language } = req.body as { question: string; language?: LanguageCode };
    if (!question?.trim()) {
      res.status(400).json({ error: 'Question cannot be empty.' });
      return;
    }
    const lang: LanguageCode = language && VALID_LANGS.includes(language) ? language : 'en';
    const snapshot = await getSnapshotForContext(ctx);
    const answer = await askBusinessCopilotWithGemini(question.trim(), snapshot, lang);
    res.json({ answer });
  } catch (err) {
    const status = err instanceof GeminiApiError ? err.statusCode : 500;
    res.status(status).json({ error: err instanceof Error ? err.message : 'AI Co-Pilot error.' });
  }
});

// AI Business Insights (7-Area Structured Advice)
app.post('/api/reports/insights', async (req, res) => {
  try {
    const ctx = await resolveContext(req, res);
    if (!ctx) return;
    const { language } = req.body as { language?: LanguageCode };
    const lang: LanguageCode = language && VALID_LANGS.includes(language) ? language : 'en';
    const snapshot = await getSnapshotForContext(ctx);
    const insights = await generateBusinessInsightsWithGemini(snapshot, lang);
    res.json({ insights });
  } catch (err) {
    const status = err instanceof GeminiApiError ? err.statusCode : 500;
    res.status(status).json({ error: err instanceof Error ? err.message : 'Failed to generate AI advice.' });
  }
});

// AI Daily Briefing
app.post('/api/reports/briefing', async (req, res) => {
  try {
    const ctx = await resolveContext(req, res);
    if (!ctx) return;
    const { language } = req.body as { language?: LanguageCode };
    const lang: LanguageCode = language && VALID_LANGS.includes(language) ? language : 'en';
    const snapshot = await getSnapshotForContext(ctx);
    const briefing = await generateDailyBriefingWithGemini(snapshot, lang);
    res.json({ briefing });
  } catch (err) {
    const status = err instanceof GeminiApiError ? err.statusCode : 500;
    res.status(status).json({ error: err instanceof Error ? err.message : 'Failed to generate daily briefing.' });
  }
});

// Ensure unknown /api/* routes always return JSON (never fall through to SPA HTML)
app.use('/api', (req, res) => {
  res.status(404).json({
    code: 'API_NOT_FOUND',
    error: `API endpoint not found: ${req.method} ${req.originalUrl}`,
  });
});

// Express JSON error middleware (handles invalid JSON bodies, oversized payloads, or unhandled errors cleanly)
app.use((err: unknown, req: Request, res: Response, next: express.NextFunction) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  const errObj = err as { status?: number; statusCode?: number; type?: string; message?: string };
  const status = errObj?.status || errObj?.statusCode || (errObj?.type === 'entity.parse.failed' ? 400 : 500);
  const message =
    errObj?.type === 'entity.parse.failed'
      ? 'Invalid JSON request payload.'
      : errObj?.message || 'Unexpected internal server error.';

  if (req.originalUrl.startsWith('/api') || req.accepts('json')) {
    res.status(status).json({
      code: errObj?.type === 'entity.parse.failed' ? 'INVALID_JSON_BODY' : 'SERVER_ERROR',
      error: message,
    });
    return;
  }
  res.status(status).json({ error: message });
});

async function startServer() {
  const port = Number(process.env.PORT || 3000);
  const isProd = process.env.NODE_ENV === 'production';
  const http = await import('node:http');
  const httpServer = http.createServer(app);
  let viteServer: { close: () => Promise<void> } | null = null;

  httpServer.on('clientError', (err, socket) => {
    if (socket.writable && !(err as NodeJS.ErrnoException)?.code?.includes('ECONNRESET')) {
      socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    } else {
      socket.destroy();
    }
  });

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: {
          server: httpServer,
        },
      },
      appType: 'spa',
    });
    viteServer = vite;
    app.use(vite.middlewares);
  } else {
    const distDir = path.join(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('/{*splat}', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  let isShuttingDown = false;
  const shutdown = async () => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    try {
      if (viteServer) {
        await viteServer.close();
      }
      if (typeof httpServer.closeAllConnections === 'function') {
        httpServer.closeAllConnections();
      }
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        setTimeout(resolve, 1500);
      });
    } catch {
      // Ignore shutdown errors
    }
    process.exit(0);
  };

  process.once('SIGTERM', () => void shutdown());
  process.once('SIGINT', () => void shutdown());

  httpServer.listen(port, '0.0.0.0', () => {
    console.log(`VyapaarVoice server running on http://0.0.0.0:${port}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start VyapaarVoice server:', err);
  process.exit(1);
});
