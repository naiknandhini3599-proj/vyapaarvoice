import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { VitePWA } from "vite-plugin-pwa";

function preventApiHtmlFallback(): Plugin {
  return {
    name: "vyapaarvoice-api-json-guard",
    configureServer(server) {
      server.middlewares.use("/api", (req, res, next) => {
        // When Vite runs inside server.ts middlewareMode, Express handles /api before Vite.
        // If Vite dev server is ever invoked standalone without Express, return structured JSON instead of index.html.
        if (res.writableEnded) {
          next();
          return;
        }
        res.statusCode = 503;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.end(
          JSON.stringify({
            code: "BACKEND_SERVER_REQUIRED",
            error: `API backend is not mounted for ${req.method || "GET"} /api${req.url || ""}. Start the full-stack server via "npm run dev" (tsx server.ts).`,
          })
        );
      });
    },
  };
}

function normalizeBasePath(raw?: string): string {
  const trimmed = (raw || "/").trim();
  if (!trimmed || trimmed === "/") return "/";
  const withLead = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withLead.endsWith("/") ? withLead : `${withLead}/`;
}

const appBase = normalizeBasePath(process.env.VITE_BASE_PATH || process.env.BASE_PATH);
const enableDevPwa = process.env.VITE_PWA_DEV === "true";

const isProxiedPreviewEnv = Boolean(
  process.env.K_SERVICE ||
    process.env.CLOUD_RUN_JOB ||
    /ais-(?:dev|pre)-[^/]+\.run\.app/i.test(process.env.APP_URL || "")
);
const hmrDisabled =
  process.env.DISABLE_HMR === "true" ||
  (isProxiedPreviewEnv && process.env.ENABLE_HMR !== "true");

export default defineConfig(({ command }) => {
  const isBuild = command === "build";
  return {
    base: appBase,
    define: {
      __VV_IS_PROD_BUILD__: JSON.stringify(isBuild),
    },
    plugins: [
      react(),
      tailwindcss(),
      preventApiHtmlFallback(),
      VitePWA({
        mode: isBuild ? "production" : "development",
        base: appBase,
        scope: appBase,
        strategies: "injectManifest",
        srcDir: "src",
        filename: "sw.ts",
        registerType: "autoUpdate",
        injectRegister: false,
        includeAssets: ["apple-touch-icon.png", "pwa-192x192.png", "pwa-512x512.png", "pwa-maskable-512x512.png"],
        manifest: {
          id: appBase,
          name: "VyapaarVoice — Voice Business Co-Pilot",
          short_name: "VyapaarVoice",
          description:
            "Multilingual voice-first ledger, udhaar, inventory, GST billing, and storefront platform for Indian businesses.",
          theme_color: "#EA580C",
          background_color: "#FDF6E7",
          display: "standalone",
          start_url: appBase,
          scope: appBase,
          icons: [
            {
              src: `${appBase}pwa-192x192.png`,
              sizes: "192x192",
              type: "image/png",
              purpose: "any",
            },
            {
              src: `${appBase}pwa-512x512.png`,
              sizes: "512x512",
              type: "image/png",
              purpose: "any",
            },
            {
              src: `${appBase}pwa-maskable-512x512.png`,
              sizes: "512x512",
              type: "image/png",
              purpose: "maskable",
            },
          ],
        },
        injectManifest: {
          globPatterns: ["**/*.{js,css,html,ico,png,svg,woff,woff2}"],
          maximumFileSizeToCacheInBytes: 6 * 1024 * 1024,
        },
        devOptions: {
          enabled: enableDevPwa,
          type: "module",
        },
      }),
    ],
    build: {
      rollupOptions: {
        output: {
          manualChunks: {
            "vendor-react": ["react", "react-dom"],
            "vendor-supabase": ["@supabase/supabase-js"],
            "vendor-qr": ["qrcode"],
            "vendor-xlsx": ["xlsx"],
          },
        },
      },
    },
    server: {
      host: "0.0.0.0",
      port: 3000,
      allowedHosts: true,
      hmr: hmrDisabled ? false : undefined,
      watch: {
        ignored: ["**/data/**", "**/.git/**", "**/vyapaarvoice-local-state.json*"],
      },
    },
  };
});

