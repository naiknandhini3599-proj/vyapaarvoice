import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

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

export default defineConfig({
  plugins: [react(), tailwindcss(), preventApiHtmlFallback()],
  server: {
    host: "0.0.0.0",
    port: 3000,
    allowedHosts: true,
    hmr: process.env.DISABLE_HMR === "true" ? false : undefined,
  },
});
