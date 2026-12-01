# VyapaarVoice — Production Deployment & Operations Guide

## 1. Architecture Overview

VyapaarVoice ships as a unified single-service full-stack TypeScript web application powered by Node 22 and Express:

- **Backend API & Runtime Entrypoint (`server.ts`, `server/app.ts`)**: Serves all `/api/*` endpoints (workspaces, sales, expenses, udhaar, inventory, public storefront `/api/public/store/:slug`, authenticated private owner preview `/api/storefront/preview/:slug`, orders, real-time SSE notifications `/api/notifications/stream`, Web Push subscriptions, Gemini AI Co-Pilot, and runtime public config `/api/public-config`).
- **Frontend SPA & PWA (`src/`, built to `dist/`)**: Built with Vite, React 19, Tailwind CSS v4, and `vite-plugin-pwa` (custom service worker `src/sw.ts` compiled to `/sw.js` + `/manifest.webmanifest`).
- **Production Serving**: In production (`NODE_ENV=production` or `npm start`), `server.ts` serves `dist/` directly on port `3000` (with `/sw.js` served with `Cache-Control: no-cache, no-store, must-revalidate` and `Service-Worker-Allowed`), keeps all unknown `/api/*` routes returning JSON `404`, and falls back non-asset client routes (such as `/store/:slug`, `/auth/callback`, and `/reset-password`) to `dist/index.html`.
- **Database Abstraction (`server/db/index.ts`)**: Selects strictly one primary datastore at runtime via `DB_BACKEND` (`postgres` via Supabase PostgreSQL by default, or `mongodb` via MongoDB Atlas) alongside optional `DATA_DIR` JSON/upload persistence (`LOCAL_PERSISTENCE=true`) for Demo Mode and local media uploads.

---

## 2. Prerequisites

- **Node.js `22.x` or higher** (Node 22 native TypeScript type-stripping runs `node server.ts` in production without needing `tsx`).
- **npm `10.x`+** (or matching npm distributed with Node 22).
- **Database** (choose one for authenticated workspaces):
  - **Supabase Project** (required for user Authentication, plus PostgreSQL database when `DB_BACKEND=postgres`), or
  - **MongoDB Atlas / MongoDB 7+** (`DB_BACKEND=mongodb` + `MONGODB_URI`, alongside Supabase Auth for user sign-in).
- **Optional Services**:
  - **Google Gemini API Key** (`GEMINI_API_KEY`) for Voice Co-Pilot, bill OCR, and AI insights.
  - **Docker & Docker Compose v2** if deploying via containers.
  - **HTTPS Reverse Proxy** (Cloudflare, Nginx, Caddy, Cloud Run, Render, Railway, Fly.io) for public Mini Storefronts, QR links, Web Push, and browser notification permissions.

---

## 3. Required Environment Variables

Use `.env.example` as the authoritative template. Never commit `.env` or secret keys.

| Group | Variable | Required? | Purpose |
| --- | --- | --- | --- |
| Server | `PORT` | Optional (default `3000`) | HTTP listen port (`0.0.0.0:$PORT`). |
| Server | `NODE_ENV` | `production` in prod | Enables static `dist/` serving and production `/sw.js`. |
| URLs / Proxy | `PUBLIC_APP_URL` | Recommended in prod | Canonical public HTTPS origin for customer storefront QR links and CORS (e.g. `https://shop.example.com`). |
| URLs / Proxy | `APP_URL`, `VITE_APP_URL`, `VITE_PUBLIC_APP_URL` | Optional | Fallback origin aliases; `/api/public-config` exposes the resolved origin at runtime without rebuilding Docker images. |
| URLs / Proxy | `ALLOWED_ORIGINS` | Optional | Comma-separated extra CORS origins allowed to call `/api/*`. |
| URLs / Proxy | `VITE_BASE_PATH` | Optional (default `/`) | Subpath mount if deployed under a path prefix (must be set at build time). |
| Database | `DB_BACKEND` | Optional (`postgres` \| `mongodb`) | Selects active repository (`postgres` default). |
| Supabase | `SUPABASE_URL`, `SUPABASE_ANON_KEY` | Required for real user login | Also exposed safely at runtime via `/api/public-config` (or `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY`). |
| Supabase | `SUPABASE_SERVICE_ROLE_KEY` | Required when `DB_BACKEND=postgres` | Server-only admin key used for PostgreSQL access & user provisioning. Keep strictly server-side. |
| MongoDB | `MONGODB_URI`, `MONGODB_DB_NAME` | Required when `DB_BACKEND=mongodb` | Connection string and database name (default `vyapaarvoice`). |
| Local Store | `DATA_DIR`, `LOCAL_PERSISTENCE` | Optional | Directory (`/app/data` in Docker) and flag (`true` default) for Demo workspace state and fallback uploads. |
| AI | `GEMINI_API_KEY` | Optional | Enables Voice Co-Pilot, audio transcription, receipt OCR, and AI briefings. |
| Web Push | `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | Optional (needed for closed-tab Push) | VAPID keypair + `mailto:`/`https:` subject generated via `npm run vapid:generate`. |
| Admin | `ADMIN_EMAILS`, `ADMIN_SUPPORT_PASSCODE` | Optional | Grants access to the Support Tickets admin inbox. |

---

## 4. Local Development

1. Copy `.env.example` to `.env` and fill in your credentials (`SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, optional `GEMINI_API_KEY`).
2. Install dependencies:
   ```bash
   npm install
   ```
3. Run the unified Express + Vite middleware dev server on port `3000`:
   ```bash
   npm run dev
   ```
4. Open `http://localhost:3000`. Note: Web Push service worker `/sw.js` is disabled in dev unless `VITE_PWA_DEV=true`.

---

## 5. Local Production Build

Verify TypeScript types, run tests, build the Vite + PWA production bundle (`dist/`), and launch the Node 22 production server:

```bash
npm run lint
npm test
npm run build
NODE_ENV=production npm start
```

Verify locally:
- `http://127.0.0.1:3000/api/health` returns JSON (`200`).
- `http://127.0.0.1:3000/sw.js` serves the compiled service worker with `Content-Type: application/javascript`.
- `http://127.0.0.1:3000/store/<any-slug>` serves `dist/index.html` cleanly (SPA routing).

---

## 6. Docker Build & Run

The `Dockerfile` uses a two-stage build (`builder` -> `runner` on `node:22-slim`), drops root privileges (`USER node`, UID `1000`), prepares `/app/data` with `node:node` ownership, and includes a built-in `/api/health` `HEALTHCHECK`.

### Single Container (`docker build` + `docker run`)

```bash
docker build -t vyapaarvoice:latest .

docker run -d \
  --name vyapaarvoice \
  -p 3000:3000 \
  --env-file .env \
  -e NODE_ENV=production \
  -e DATA_DIR=/app/data \
  -v vyapaarvoice_data:/app/data \
  --restart unless-stopped \
  vyapaarvoice:latest
```

### Docker Compose (`docker-compose.yml`)

```bash
docker compose up --build -d
docker compose logs -f vyapaarvoice
```

> **Host bind-mount permission note**: Because the container runs as non-root `node` (UID/GID `1000`), prefer the named volume `vyapaarvoice_data:/app/data`. If you bind-mount a host directory instead, ensure UID `1000` owns it (`chown -R 1000:1000 ./data`).

---

## 7. Database Setup (PostgreSQL / Supabase & MongoDB Atlas)

### Option A: Supabase PostgreSQL (`DB_BACKEND=postgres`, default)

1. Open your Supabase project SQL Editor and apply the schema in `supabase/migrations/001_initial_schema.sql` (and any subsequent migration files in `supabase/migrations/` in numeric order).
2. Confirm RLS policies and tables exist, then set `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY`.

### Option B: MongoDB Atlas (`DB_BACKEND=mongodb`)

1. Set `DB_BACKEND=mongodb`, `MONGODB_URI`, and `MONGODB_DB_NAME=vyapaarvoice` (keep `SUPABASE_URL` and `SUPABASE_ANON_KEY` configured for user authentication).
2. On startup / first request, `ensureMongoCollectionsAndIndexes()` automatically initializes collections and indexes.
3. If migrating existing workspaces from Postgres to MongoDB, run and verify:
   ```bash
   npm run migrate:mongo
   npm run verify:mongo
   ```

---

## 8. Supabase Authentication Redirect & URL Configuration

In the Supabase Dashboard under **Authentication → URL Configuration**:

1. Set **Site URL** to your production HTTPS URL (e.g., `https://vyapaarvoice.example.com`).
2. Add the following **Redirect URLs**:
   - `https://vyapaarvoice.example.com/auth/callback`
   - `https://vyapaarvoice.example.com/reset-password`
   - (For local dev testing) `http://localhost:3000/auth/callback` and `http://localhost:3000/reset-password`
3. Ensure Email/Password and Google OAuth providers (if enabled) match these redirect paths.

---

## 9. Public Storefront URL, Reverse Proxy & CORS

VyapaarVoice generates customer-facing Mini Store links (`/store/:slug`), WhatsApp links, and QR codes that phones scan externally:

- Set `PUBLIC_APP_URL=https://shop.example.com` (and optionally `VITE_PUBLIC_APP_URL` if baking at build time). Never leave `PUBLIC_APP_URL` pointing to `localhost`, private LAN IPs, or `aistudio.google.com` preview links.
- Express configures `app.set('trust proxy', 1)` and checks `x-forwarded-proto` + `x-forwarded-host` when validating same-origin requests and CORS. Ensure your Nginx / Caddy / Load Balancer forwards:
  - `Host` / `X-Forwarded-Host`
  - `X-Forwarded-Proto https`
  - Long-lived connections / buffering disabled for `/api/notifications/stream` (SSE).
- If hosting the frontend on a separate domain (such as Vercel) while keeping the Express API backend on Render:
  1. **Vercel (Frontend SPA)**:
     - `vercel.json` is included at the repository root (`npm run build` -> `dist/`, SPA rewrites excluding `/api/*`).
     - Set **Vercel Environment Variables** (NEVER add `SUPABASE_SERVICE_ROLE_KEY`, `GEMINI_API_KEY`, or `VAPID_PRIVATE_KEY` to Vercel):
       - `VITE_API_BASE_URL=https://<your-render-service>.onrender.com`
       - `VITE_SUPABASE_URL=https://<your-project>.supabase.co`
       - `VITE_SUPABASE_ANON_KEY=<your-supabase-anon-key>`
       - `VITE_PUBLIC_APP_URL=https://<your-vercel-domain>.vercel.app`
     - Trigger a fresh Vercel deployment after setting `VITE_*` variables so Vite bakes them into `dist/`.
  2. **Render (Express Backend API)**:
     - Preserve all existing Render server environment variables (`PORT`, `NODE_ENV=production`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `GEMINI_API_KEY`, `DB_BACKEND=postgres`).
     - Set `ALLOWED_ORIGINS=https://<your-vercel-domain>.vercel.app` (comma-separated if using custom domains too) and optionally `ALLOWED_ORIGIN_PATTERNS=https://<your-vercel-project>-*.vercel.app` for Vercel preview deployments.
     - Set `PUBLIC_APP_URL=https://<your-vercel-domain>.vercel.app` (or your primary public storefront domain).
  3. **Supabase Auth Redirect URLs**:
     - Under **Authentication → URL Configuration**, keep both your Render and Vercel origins (`https://<your-vercel-domain>.vercel.app/auth/callback`, `https://<your-vercel-domain>.vercel.app/reset-password`, and your Render URLs).

---

## 10. Web Push VAPID Keys & Service Worker (`/sw.js`)

For closed-tab / background Web Push notifications:

1. Generate a valid VAPID keypair once:
   ```bash
   npm run vapid:generate
   ```
2. Copy the printed `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, and `VAPID_SUBJECT` (e.g. `mailto:ops@example.com` or `https://shop.example.com`) into your production environment variables.
3. Verify `/api/public-config` returns `"pushStatus": "configured"` and non-empty `vapidPublicKey`.
4. Confirm HTTPS is active in production—browsers only allow Service Worker registration (`/sw.js`) and `Notification.requestPermission()` over HTTPS (or `localhost`).

---

## 11. Production Verification & Health Checklist

Run these checks right after deploying:

- [ ] `GET /api/health` returns `200` with `"status": "ok"` (and expected `"databaseBackend"`).
- [ ] `GET /api/public-config` returns `"supabaseConfigured": true`, expected `"activeDatabaseBackend"`, and your HTTPS `"publicAppUrl"`.
- [ ] `GET /store/<published-slug>` renders the customer storefront directly (no 404 on deep link refresh).
- [ ] `GET /api/public/store/<draft-slug>` returns `503` (Draft stores stay hidden from customers), while an authenticated owner opening **Preview Mini Store** reaches `/store/<draft-slug>?preview=1` via `GET /api/storefront/preview/<draft-slug>` cleanly.
- [ ] `GET /sw.js` returns `200` with `Content-Type: application/javascript` and `GET /manifest.webmanifest` returns `200`.
- [ ] `GET /api/notifications/stream` stays open cleanly without reverse-proxy buffering timeouts.
- [ ] `GET /api/does-not-exist` returns JSON `404` (`API_NOT_FOUND`), never `index.html`.
