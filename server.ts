import dns from 'node:dns';
import express, { type Request, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

try {
  dns.setDefaultResultOrder?.('ipv4first');
} catch {
  // Ignore on runtimes where DNS result order cannot be configured
}
import { createApp, isViteHmrDisabled } from './server/app.ts';
import { getDemoWorkspaceSnapshot } from './server/demoStore.ts';
import { getDatabaseBackendSafe } from './server/db/backend.ts';
import {
  closeMongoConnection,
  dbListDuePushJobs,
  getActiveRepository,
  isActiveDatabaseConfigured,
} from './server/db/index.ts';
import {
  getPushDiagnostics,
  initPushService,
  listLocalPushSubscriptions,
  removeLocalPushSubscription,
  startReminderPushScheduler,
  stopReminderPushScheduler,
} from './server/push.ts';
import { createNotificationHub } from './server/notifications.ts';
import { getServerSupabaseConfig, resolvePublicStorefrontOrigin } from './server/supabase.ts';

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

const app = createApp({ rootDir: __dirname });

function ensureDataDirectory() {
  const dataDir = process.env.DATA_DIR?.trim();
  if (!dataDir || process.env.LOCAL_PERSISTENCE === 'false') return;
  try {
    fs.mkdirSync(path.resolve(dataDir), { recursive: true });
  } catch (err) {
    console.warn(
      `[startup] Unable to prepare DATA_DIR (${dataDir}):`,
      err instanceof Error ? err.message : 'Unknown error'
    );
  }
}

function logStartupDiagnostics(params: { isProd: boolean; port: number; appBase: string }) {
  const backendCheck = getDatabaseBackendSafe();
  const dbReady = !backendCheck.error && isActiveDatabaseConfigured(backendCheck.backend);
  const supa = getServerSupabaseConfig();
  const pushDiag = getPushDiagnostics();
  const publicOrigin = resolvePublicStorefrontOrigin();
  const geminiConfigured = Boolean((process.env.GEMINI_API_KEY || '').trim());

  console.log(
    `[startup] mode=${params.isProd ? 'production' : 'development'} port=${params.port} base=${params.appBase} dbBackend=${backendCheck.backend} dbConfigured=${dbReady} supabaseAuth=${Boolean(supa.url && supa.anonKey)} gemini=${geminiConfigured} dnsOrder=${dns.getDefaultResultOrder()} push=${pushDiag.status} publicUrl=${publicOrigin.isPublicHost ? publicOrigin.source : 'unset'}`
  );

  if (backendCheck.error) {
    console.error(`[startup] Invalid DB_BACKEND configuration: ${backendCheck.error.message}`);
  } else if (params.isProd && !dbReady) {
    console.warn(
      `[startup] Production notice: active backend "${backendCheck.backend}" is not configured yet. Configure ${backendCheck.backend === 'mongodb' ? 'MONGODB_URI' : 'SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY'} for persistent multi-user workspaces (Demo Mode remains available).`
    );
  }
  if (params.isProd && !publicOrigin.isPublicHost) {
    console.warn(
      `[startup] Public QR storefront URL note: set PUBLIC_APP_URL=https://your-domain.com for verified public customer QR links (${publicOrigin.reason}).`
    );
  }
}

async function startServer() {
  const port = Number(process.env.PORT || 3000);
  const rawBase = (process.env.VITE_BASE_PATH || process.env.BASE_PATH || '/').trim();
  const appBase = (() => {
    if (!rawBase || rawBase === '/') return '/';
    const withLead = rawBase.startsWith('/') ? rawBase : `/${rawBase}`;
    return withLead.endsWith('/') ? withLead : `${withLead}/`;
  })();
  const basePrefix = appBase === '/' ? '' : appBase.slice(0, -1);

  ensureDataDirectory();

  const distDir = path.join(__dirname, 'dist');
  const distIndexPath = path.join(distDir, 'index.html');
  const distSwPath = path.join(distDir, 'sw.js');
  const distManifestPath = path.join(distDir, 'manifest.webmanifest');

  const isRunningUnderTsx = process.execArgv.some((arg) => arg.includes('tsx'));
  const hasProductionBundle = fs.existsSync(distIndexPath) && fs.existsSync(distSwPath);
  const isProd =
    process.env.NODE_ENV === 'production' ||
    process.env.npm_lifecycle_event === 'start' ||
    (!isRunningUnderTsx && hasProductionBundle);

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

  const apiFallbackGuard = (req: Request, res: Response, next: express.NextFunction) => {
    const reqPath = req.path || '';
    if (
      reqPath === '/api' ||
      reqPath.startsWith('/api/') ||
      (basePrefix && (reqPath === `${basePrefix}/api` || reqPath.startsWith(`${basePrefix}/api/`)))
    ) {
      res.status(404).json({
        code: 'API_NOT_FOUND',
        error: `API endpoint not found: ${req.method} ${req.originalUrl}`,
      });
      return;
    }
    next();
  };

  if (!isProd) {
    // Serve valid Web App Manifest in development without triggering dev-sw.js redirects
    app.get([`${basePrefix}/manifest.webmanifest`, '/manifest.webmanifest'], (_req, res) => {
      res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      if (fs.existsSync(distManifestPath)) {
        res.status(200).sendFile(distManifestPath);
        return;
      }
      res.status(200).json({
        id: appBase,
        name: 'VyapaarVoice — Voice Business Co-Pilot',
        short_name: 'VyapaarVoice',
        description:
          'Multilingual voice-first ledger, udhaar, inventory, GST billing, and storefront platform for Indian businesses.',
        theme_color: '#EA580C',
        background_color: '#FDF6E7',
        display: 'standalone',
        start_url: appBase,
        scope: appBase,
        icons: [
          { src: `${appBase}pwa-192x192.png`, sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: `${appBase}pwa-512x512.png`, sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: `${appBase}pwa-maskable-512x512.png`, sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      });
    });

    if (process.env.VITE_PWA_DEV !== 'true') {
      app.get(
        [`${basePrefix}/sw.js`, '/sw.js', `${basePrefix}/dev-sw.js`, '/dev-sw.js'],
        (_req, res) => {
          res
            .status(404)
            .setHeader('Content-Type', 'application/javascript; charset=utf-8')
            .setHeader('Cache-Control', 'no-store')
            .send('// Service worker is disabled in development mode. Build & run npm start for /sw.js.');
        }
      );
    }

    app.use(apiFallbackGuard);

    const hmrDisabled = isViteHmrDisabled();
    if (hmrDisabled) {
      const noWsViteClient = `
const sheetsMap = new Map();
if ("document" in globalThis) {
  document.querySelectorAll("style[data-vite-dev-id]").forEach((el) => {
    sheetsMap.set(el.getAttribute("data-vite-dev-id"), el);
  });
}
const cspNonce = "document" in globalThis ? document.querySelector("meta[property=csp-nonce]")?.nonce : void 0;
let lastInsertedStyle;
export function updateStyle(id, content) {
  let style = sheetsMap.get(id);
  if (!style) {
    style = document.createElement("style");
    style.setAttribute("type", "text/css");
    style.setAttribute("data-vite-dev-id", id);
    style.textContent = content;
    if (cspNonce) style.setAttribute("nonce", cspNonce);
    if (!lastInsertedStyle) {
      document.head.appendChild(style);
      setTimeout(() => { lastInsertedStyle = void 0; }, 0);
    } else {
      lastInsertedStyle.insertAdjacentElement("afterend", style);
    }
    lastInsertedStyle = style;
  } else {
    style.textContent = content;
  }
  sheetsMap.set(id, style);
}
export function removeStyle(id) {
  const style = sheetsMap.get(id);
  if (style) {
    document.head.removeChild(style);
    sheetsMap.delete(id);
  }
}
export function createHotContext() {
  return {
    data: {},
    accept() {},
    dispose() {},
    prune() {},
    invalidate() {},
    decline() {},
    on() {},
    off() {},
    send() {},
  };
}
export function injectQuery(url, queryToInject) {
  if (url[0] !== "." && url[0] !== "/") return url;
  const pathname = url.replace(/[?#].*$/, "");
  const { search, hash } = new URL(url, "http://vite.dev");
  return \`\${pathname}?\${queryToInject}\${search ? "&" + search.slice(1) : ""}\${hash || ""}\`;
}
export class ErrorOverlay {
  close() {}
}
`;
      app.get([`${basePrefix}/@vite/client`, '/@vite/client'], (_req, res) => {
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.status(200).send(noWsViteClient);
      });
    }

    let viteMiddleware: express.RequestHandler | null = null;
    const viteInitPromise = import('vite')
      .then(({ createServer: createViteServer }) =>
        createViteServer({
          server: {
            middlewareMode: true,
            hmr: hmrDisabled ? false : { server: httpServer },
            watch: {
              ignored: ['**/data/**', '**/.git/**', '**/vyapaarvoice-local-state.json*'],
            },
          },
          appType: 'spa',
        })
      )
      .then((vite) => {
        viteServer = vite;
        viteMiddleware = vite.middlewares;
      });

    app.use(async (req, res, next) => {
      if (!viteMiddleware) {
        try {
          await viteInitPromise;
        } catch (err) {
          next(err);
          return;
        }
      }
      if (viteMiddleware) {
        viteMiddleware(req, res, next);
        return;
      }
      next();
    });
  } else {
    if (!fs.existsSync(distIndexPath)) {
      throw new Error(
        `Production frontend bundle not found at ${distIndexPath}. Run "npm run build" before starting the production server.`
      );
    }

    app.use(apiFallbackGuard);

    app.get([`${basePrefix}/sw.js`, '/sw.js'], (_req, res) => {
      if (!fs.existsSync(distSwPath)) {
        res
          .status(404)
          .setHeader('Content-Type', 'application/javascript; charset=utf-8')
          .setHeader('Cache-Control', 'no-store')
          .send('// Production /sw.js not found. Run npm run build.');
        return;
      }
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Service-Worker-Allowed', appBase);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.status(200).sendFile(distSwPath);
    });

    app.get([`${basePrefix}/dev-sw.js`, '/dev-sw.js'], (_req, res) => {
      res
        .status(404)
        .setHeader('Content-Type', 'application/javascript; charset=utf-8')
        .setHeader('Cache-Control', 'no-store')
        .send('// Development service worker is not served in production. Use /sw.js.');
    });

    app.get([`${basePrefix}/manifest.webmanifest`, '/manifest.webmanifest'], (_req, res) => {
      if (!fs.existsSync(distManifestPath)) {
        res.status(404).json({ error: 'manifest.webmanifest not found in production build.' });
        return;
      }
      res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.status(200).sendFile(distManifestPath);
    });

    const staticGzipCache = new Map<string, { gz: Buffer; contentType: string; cacheControl: string }>();
    const COMPRESSIBLE_EXT_MIME: Record<string, string> = {
      '.js': 'application/javascript; charset=utf-8',
      '.mjs': 'application/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.html': 'text/html; charset=utf-8',
      '.svg': 'image/svg+xml; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.webmanifest': 'application/manifest+json; charset=utf-8',
    };

    const staticGzipMiddleware: express.RequestHandler = (req, res, next) => {
      if (req.method !== 'GET' || req.headers.range) {
        next();
        return;
      }
      const acceptEnc = String(req.headers['accept-encoding'] || '').toLowerCase();
      if (!acceptEnc.includes('gzip')) {
        next();
        return;
      }
      const relPath = (req.path || '/').replace(/^\/+/, '');
      if (!relPath || relPath.includes('..')) {
        next();
        return;
      }
      const ext = path.extname(relPath).toLowerCase();
      const contentType = COMPRESSIBLE_EXT_MIME[ext];
      if (!contentType) {
        next();
        return;
      }
      const fullPath = path.resolve(distDir, relPath);
      if (!fullPath.startsWith(distDir + path.sep)) {
        next();
        return;
      }
      let cached = staticGzipCache.get(fullPath);
      if (!cached) {
        if (!fs.existsSync(fullPath)) {
          next();
          return;
        }
        try {
          const stat = fs.statSync(fullPath);
          if (!stat.isFile() || stat.size < 1024 || stat.size > 6 * 1024 * 1024) {
            next();
            return;
          }
          const raw = fs.readFileSync(fullPath);
          const gz = zlib.gzipSync(raw, { level: 6 });
          const cacheControl = fullPath.includes(`${path.sep}assets${path.sep}`)
            ? 'public, max-age=31536000, immutable'
            : fullPath.endsWith('index.html') || fullPath.endsWith('sw.js')
              ? 'no-cache, must-revalidate'
              : 'public, max-age=3600';
          cached = { gz, contentType, cacheControl };
          if (staticGzipCache.size < 120) {
            staticGzipCache.set(fullPath, cached);
          }
        } catch {
          next();
          return;
        }
      }
      res.setHeader('Content-Type', cached.contentType);
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.setHeader('Cache-Control', cached.cacheControl);
      res.setHeader('Content-Length', String(cached.gz.length));
      res.status(200).send(cached.gz);
    };

    const staticMiddleware = express.static(distDir, {
      redirect: false,
      index: false,
      fallthrough: true,
      setHeaders: (res, filePath) => {
        if (filePath.endsWith('index.html')) {
          res.setHeader('Cache-Control', 'no-cache, must-revalidate');
        } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
      },
    });
    if (basePrefix) {
      app.use(basePrefix, staticGzipMiddleware, staticMiddleware);
    }
    app.use(staticGzipMiddleware, staticMiddleware);

    app.get('/{*splat}', (req, res) => {
      const reqPath = req.path || '/';
      if (
        reqPath.startsWith('/api/') ||
        reqPath === '/api' ||
        (basePrefix && (reqPath === `${basePrefix}/api` || reqPath.startsWith(`${basePrefix}/api/`))) ||
        reqPath.startsWith(`${basePrefix}/assets/`) ||
        reqPath.startsWith('/assets/') ||
        /\/workbox-[^/]+\.js$/i.test(reqPath) ||
        /\.(?:js|mjs|css|map|png|jpe?g|webp|svg|ico|woff2?|webmanifest|json|txt)$/i.test(reqPath)
      ) {
        res.status(404).json({ error: `Resource not found: ${reqPath}` });
        return;
      }
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
      res.sendFile(distIndexPath);
    });
  }

  let isShuttingDown = false;
  const shutdown = async () => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    stopReminderPushScheduler();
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
      await closeMongoConnection();
    } catch {
      // Ignore shutdown errors
    }
    process.exit(0);
  };

  process.once('SIGTERM', () => void shutdown());
  process.once('SIGINT', () => void shutdown());

  httpServer.listen(port, '0.0.0.0', () => {
    logStartupDiagnostics({ isProd, port, appBase });
    console.log(`VyapaarVoice server running on http://0.0.0.0:${port}`);

    setImmediate(() => {
      try {
        initPushService();
        const notifHub = createNotificationHub(getActiveRepository());
        startReminderPushScheduler(
          async () => {
            const jobs = [];
            const demoSnap = getDemoWorkspaceSnapshot();
            const demoSubs = listLocalPushSubscriptions(demoSnap.business.id);
            if (demoSubs.length > 0) {
              jobs.push({
                businessId: demoSnap.business.id,
                businessName: demoSnap.business.name,
                reminders: demoSnap.reminders,
                subscriptions: demoSubs,
                onExpired: removeLocalPushSubscription,
              });
            }
            const dbJobs = await dbListDuePushJobs();
            jobs.push(...dbJobs);
            return jobs;
          },
          async ({ businessId, businessName }, reminder) => {
            const demoSnap = getDemoWorkspaceSnapshot();
            const mode = businessId === demoSnap.business.id ? 'demo' : 'supabase';
            await notifHub.notifyReminderDue({
              mode,
              businessId,
              businessName,
              reminder,
            });
          }
        );
      } catch (pushErr) {
        console.warn(
          '[push] Push initialization skipped:',
          pushErr instanceof Error ? pushErr.message : 'Unknown error'
        );
      }
    });
  });
}

startServer().catch((err) => {
  console.error('Failed to start VyapaarVoice server:', err);
  process.exit(1);
});
