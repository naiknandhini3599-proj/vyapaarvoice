# VyapaarVoice — Multilingual Voice-First Business & Accounting Co-Pilot

VyapaarVoice empowers Indian small businesses (Kirana stores, pharmacies, retail counters, and independent vendors) to manage sales, expenses, customer Udhaar, inventory, returns, profit & loss, GST invoices, payment receipts, reminders, and QR-linked digital storefronts in **7 Indian languages** (English, Hindi, Marathi, Gujarati, Kannada, Telugu, and Tamil).

---

Dashboard Preview

Explore the VyapaarVoice platform through the following dashboard screenshots. These previews highlight its key features, including voice-based interactions, digital business cards, sales, inventory, customer management, storefront orders, and delivery tracking. The platform provides a centralized experience for managing business operations and accessing essential tools.

Main Dashboard

<img width="1895" height="958" alt="image" src="https://github.com/user-attachments/assets/0d28bd72-6ab5-444d-a13a-6ee07a2fc528" />

The main dashboard provides a centralized overview of business operations, analytics, and quick access to essential management features.

Voice Features

<img width="1891" height="957" alt="image" src="https://github.com/user-attachments/assets/5bec7953-01ec-450e-97e2-4adf93758ade" />

VyapaarVoice includes voice-based functionality that enables users to interact with the platform through voice, making business operations more accessible and convenient.

Digital Business Card

<img width="1882" height="885" alt="image" src="https://github.com/user-attachments/assets/64d40344-ac1a-4f84-b422-445c111c6b18" />

The Digital Business Card feature allows users to create and share their digital business identity, making it easier to connect with customers and share business information.

Sales Management

<img width="1891" height="962" alt="image" src="https://github.com/user-attachments/assets/f7fc2ee0-2126-43fa-bdd5-a55e1da08062" />

The sales management interface helps users monitor business transactions, track sales records, and manage sales activities efficiently.

Inventory Management

<img width="1903" height="955" alt="image" src="https://github.com/user-attachments/assets/1fe93ffa-d2aa-4173-ada5-35251c11c10d" />

The inventory management interface provides an overview of products, stock availability, and inventory-related activities.

Customer Management

<img width="1894" height="970" alt="image" src="https://github.com/user-attachments/assets/ce1f4318-44b0-48cb-8e40-721b62d30873" />

The customer management interface helps organize customer information and access customer records.

Storefront Orders

<img width="1913" height="949" alt="image" src="https://github.com/user-attachments/assets/b4441e7e-8994-4ea9-9396-bdb773b9fffb" />

The storefront orders interface displays incoming customer orders and provides tools to manage order details and updates.

Order Delivery Tracking

<img width="1862" height="945" alt="image" src="https://github.com/user-attachments/assets/fd0b4e92-e686-467f-b5dc-c6094dce9651" />

The order delivery tracking interface helps monitor delivery progress, including Out for Delivery and Delivered statuses.

## Quick Start with Docker (`docker compose up`)

No local Node.js installation, manual database commands, or mandatory `.env` secrets are required to evaluate VyapaarVoice locally:

```bash
git clone <repository-url>
cd <project-directory>
docker compose up
```

Once the container reports healthy (`http://localhost:3000/api/health`), open:

- **Application**: `http://localhost:3000`
- **Public Mini Storefront Demo**: `http://localhost:3000/?store=sharma-kirana-pune`
- **Health Check**: `http://localhost:3000/api/health`

In standalone container evaluation without external credentials, VyapaarVoice boots cleanly with persistent local JSON storage mounted on the `vyapaarvoice_data` Docker volume (`/app/data`) so inventory, invoices, Udhaar entries, digital card changes, and support tickets survive container restarts.

---

## Environment Variables (Production & Optional Integrations)

Copy `.env.example` to `.env` when configuring external cloud services:

```bash
cp .env.example .env
```

| Variable | Required? | Recommended Value | Purpose |
| --- | --- | --- | --- |
| `PORT` | Optional | `3000` | HTTP port served by Express + Vite/dist |
| `DATA_DIR` | Optional | `./data` (local dev) / `/app/data` (Docker) | Directory for local standalone/demo workspace persistence (`vyapaarvoice-local-state.json`) |
| `LOCAL_PERSISTENCE` | Optional | `true` | Enables persistent local JSON storage for standalone/Demo mode (does not mix with Supabase user records) |
| `ALLOWED_ORIGINS` | Optional | `http://localhost:3000,http://127.0.0.1:3000` (+ deployed `https://...` URL) | Comma-separated allowed CORS origins for cross-origin browser requests |
| `GEMINI_API_KEY` | Optional (AI features) | Server-side secret | Enables Gemini audio transcription, multilingual voice command parsing, language-aware Business Co-Pilot, TTS audio replies, AI insights, and AI card copy |
| `SUPABASE_URL` | Optional (Cloud DB/Auth) | From Supabase Project Settings → API | Supabase project URL (server & `/api/public-config` runtime config) |
| `SUPABASE_ANON_KEY` | Optional (Cloud Auth) | From Supabase Project Settings → API | Public anon key used by browser auth & RLS |
| `SUPABASE_SERVICE_ROLE_KEY` | Optional (Cloud DB/Admin) | From Supabase Project Settings → API | **Server-side only** service-role key (never exposed to browser) |
| `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY` | Optional | Same as above | Build-time Vite equivalents (optional; frontend auto-loads `/api/public-config` at runtime) |
| `ADMIN_EMAILS` | Optional | Comma-separated emails | Supabase user emails authorized for Support Admin Inbox |
| `ADMIN_SUPPORT_PASSCODE` | Optional | Strong server secret | Server passcode for Support Admin Inbox login (`/api/admin/login`) |

> **Security Note:** Never commit `.env` files, API keys, service-role keys, or passcodes to Git.

---

## Supabase Database & Google OAuth Setup (Production)

1. Open **Supabase Dashboard → Project Settings → API** and copy:
   - **Project URL** → `SUPABASE_URL`
   - **anon / public key** → `SUPABASE_ANON_KEY` (safe for frontend `/api/public-config`)
   - **service_role key** → `SUPABASE_SERVICE_ROLE_KEY` (**strictly server-side only**)
2. Open **Supabase Dashboard → SQL Editor**, paste the complete contents of `supabase/migrations/001_initial_schema.sql`, and click **Run** (safe and idempotent — preserves existing data while adding any new columns, indexes, triggers, and RLS policies).
3. In **Supabase Dashboard → Authentication → URL Configuration**:
   - Set **Site URL** to your deployed production URL (e.g., `https://your-domain.com`).
   - Add **Redirect URLs**:
     - `http://localhost:3000/auth/callback`
     - `https://your-domain.com/auth/callback`
4. In **Google Cloud Console → APIs & Services → Credentials → OAuth 2.0 Client**:
   - Enable Google provider in **Supabase Dashboard → Authentication → Providers → Google**.
   - Add `https://<your-project-ref>.supabase.co/auth/v1/callback` to **Authorized redirect URIs**.
   - Add `http://localhost:3000` and `https://your-domain.com` to **Authorized JavaScript origins**.

---

## API Documentation

All API endpoints are served under `/api/*` with `Cache-Control: no-store`. Authenticated workspace endpoints accept `Authorization: Bearer <supabase_access_token>` (plus optional `X-Business-Id`) or `X-Demo-Mode: true` for isolated demo evaluation.

| Method & Path | Auth | Description |
| --- | --- | --- |
| `GET /api/health` | Public | Health check + non-secret system readiness diagnostics |
| `GET /api/diagnostics` | Public | Detailed non-secret configuration diagnostics (`supabaseConfigured`, `supabaseSchemaReady`, `geminiConfigured`, etc.) |
| `GET /api/public-config` | Public | Non-secret runtime config (`supabaseUrl`, `supabaseAnonKey`, capability booleans) |
| `GET /api/setup/schema-sql` | Public | Returns contents of `supabase/migrations/001_initial_schema.sql` |
| `GET /api/public/store/:slug` | Public | Published business card + storefront-visible products with stock availability |
| `GET /api/workspace` | User / Demo | Full workspace snapshot (business, customers, products, sales, expenses, P&L, health score, forecast, audit issues) |
| `POST /api/business/setup` | User | Completes first-time business onboarding (including Google OAuth first sign-in) |
| `PATCH /api/business` | User / Demo | Updates business profile, GST, location, and language preferences |
| `POST /api/sales` | User / Demo | Records multi-item invoice, deducts stock, logs payment or customer Udhaar |
| `POST /api/sales/:id/cancel` | User / Demo | Cancels invoice and reverses stock, customer credit, and payment entries |
| `POST /api/sales/:id/return` | User / Demo | Processes partial/full sales return, restores stock, prevents over-return |
| `POST /api/expenses` / `DELETE /api/expenses/:id` | User / Demo | Records or cancels an operating expense |
| `POST /api/customers` | User / Demo | Creates or edits a customer profile |
| `POST /api/credit` / `POST /api/payments` | User / Demo | Records Udhaar credit vs incoming repayment separately |
| `POST /api/products` / `PATCH /api/products/:id/adjust` / `DELETE /api/products/:id` | User / Demo | Creates/edits inventory products (including storefront description/image/visibility), adjusts stock, or archives product |
| `POST /api/audit/fix` | User / Demo | Applies confirmed Accounting Error Detector fixes |
| `POST /api/reminders` / `PATCH /api/reminders/:id/toggle` / `DELETE /api/reminders/:id` | User / Demo | Manages business payment/stock/supplier reminders |
| `PUT /api/business-card` / `POST /api/business-card/ai-draft` | User / Demo | Updates digital card/storefront or generates AI card copy (`GEMINI_API_KEY`) |
| `POST /api/voice/transcribe` / `POST /api/voice/command` / `POST /api/voice/speak` | User / Demo | Gemini verbatim audio transcription, command parsing + confirmed execution, and TTS audio (`GEMINI_API_KEY`) |
| `POST /api/copilot` / `POST /api/reports/insights` / `POST /api/reports/briefing` | User / Demo | Language-aware Business Co-Pilot, 7-section insights, and daily briefing (`GEMINI_API_KEY`) |
| `POST /api/feedback` / `POST /api/issues` | User / Demo | Submits feedback or issue report and returns `VV-FB-...` / `VV-ISS-...` reference code |
| `POST /api/admin/login` / `GET /api/admin/support` / `PATCH /api/admin/support/:kind/:id` | Admin | Authenticates Support Admin and lists/updates feedback & issue tickets |

---

## Key Capabilities

- **Voice Assistant + Audio Upload Fallback**: Cross-browser `MediaRecorder` MIME detection, live microphone RMS audio level meter, silence detection, Gemini verbatim spoken-language transcription, confirmation preview card before any write, and manual audio file upload fallback.
- **Language-Aware Business Co-Pilot & TTS**: Responds in the language of your question (`en`, `hi`, `mr`, `gu`, `kn`, `te`, `ta`) with conversation history, verifiable rupee metrics, and per-reply Listen / Stop Speaking voice synthesis.
- **Invoices, Payment Receipts & Digital Business Card PDF/Print**: Isolated target-only printing and pure TypeScript PDF generation (`Save PDF`) for GST-ready invoices (Paid / Partial / Unpaid Udhaar status), payment receipts (previous & remaining Udhaar balance), and QR-linked digital business cards.
- **Live QR Mini Storefront**: Public storefront (`/?store=<slug>`) strictly filters to active, visible, positive-stock items (`availableStock > 0`) with `Cache-Control: no-store`, manual refresh, search, and category filters.
- **Reminders, Alerts & Support Admin Inbox**: Global due-reminder banner with chime (`Web Audio API`), Snooze/Mark Done, foreground/background Service Worker notifications while app/tab is open (note: closed-browser background push requires a server VAPID push subscription service), and an authenticated Support Admin Inbox (`VV-FB-...` / `VV-ISS-...`) for status triage and admin replies.

---

## Local Development

```bash
npm install
npm run dev       # Starts full-stack Express + Vite server on http://localhost:3000
npm test          # Runs deterministic accounting unit tests (tests/finance.test.ts)
npm run lint      # Runs TypeScript strict check (tsc --noEmit)
npm run build     # Builds production frontend into dist/
npm start         # Runs production Node server (NODE_ENV=production recommended)
```

---

## Production Deployment Checklist

1. Build and run with `NODE_ENV=production` (`npm run build && npm start` or `docker compose up -d --build`).
2. Configure `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `GEMINI_API_KEY`, `ADMIN_EMAILS`, `ADMIN_SUPPORT_PASSCODE`, `DATA_DIR=/app/data`, `LOCAL_PERSISTENCE=true`, and `ALLOWED_ORIGINS=<https://your-production-domain>`.
3. Run `supabase/migrations/001_initial_schema.sql` in Supabase SQL Editor.
4. Configure HTTPS reverse proxy (`X-Forwarded-Proto: https`, `X-Forwarded-Host`) and verify `GET /api/health` returns `"status":"ok"` and `"supabaseSchemaReady":true`.
5. Update Supabase Auth **Site URL** / **Redirect URLs** (`/auth/callback`) and Google Cloud OAuth redirect URIs for the live HTTPS domain.

---

## Troubleshooting

- **`supabaseSchemaReady: false` / `Could not find the table 'public.profiles'`**: Run `supabase/migrations/001_initial_schema.sql` in Supabase Dashboard → SQL Editor. The script is idempotent and preserves existing data.
- **Voice or Co-Pilot says `GEMINI_API_KEY is not configured`**: Add a valid `GEMINI_API_KEY` on the server environment and restart the server/container.
- **Google Sign-In blocked in embedded frame**: Open the application directly in a standalone browser tab (`window.top`) and confirm `/auth/callback` is allowlisted in Supabase Redirect URLs.
- **Local Demo changes reset on restart**: Ensure `LOCAL_PERSISTENCE` is `true` and `DATA_DIR` points to a writable persistent path (in Docker, `/app/data` mounted via `vyapaarvoice_data`).
- **CORS error from a custom frontend/domain**: Add the exact origin (`https://your-domain.com`, no trailing slash) to `ALLOWED_ORIGINS` and restart the server.
