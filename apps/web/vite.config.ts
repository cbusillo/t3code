import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import { defineConfig } from "vite";

const port = Number(process.env.PORT ?? 5733);
const host = process.env.HOST ?? "0.0.0.0";
const hmrHost = process.env.T3CODE_VITE_HMR_HOST;

function resolveBackendTarget(): string | undefined {
  const explicitWsUrl = process.env.VITE_WS_URL;
  if (explicitWsUrl && explicitWsUrl.length > 0) {
    try {
      const url = new URL(explicitWsUrl);
      url.protocol = url.protocol === "wss:" ? "https:" : "http:";
      url.pathname = "/";
      url.search = "";
      url.hash = "";
      return url.toString();
    } catch {
      // Fall back to the dev server port when the explicit value is malformed.
    }
  }

  const serverPort = process.env.T3CODE_PORT;
  if (serverPort && serverPort.length > 0) {
    return `http://127.0.0.1:${serverPort}`;
  }

  return undefined;
}

const backendTarget = resolveBackendTarget();

export default defineConfig({
  plugins: [
    tanstackRouter(),
    react({
      babel: {
        plugins: [["babel-plugin-react-compiler", { target: "19" }]],
      },
    }),
    tailwindcss(),
  ],
  optimizeDeps: {
    include: [
      "@pierre/diffs",
      "@pierre/diffs/react",
      "@pierre/diffs/worker/worker.js",
    ],
  },
  define: {
    // In dev mode, tell the web app where the WebSocket server lives
    "import.meta.env.VITE_WS_URL": JSON.stringify(
      process.env.VITE_WS_URL ?? "",
    ),
  },
  experimental: {
    enableNativePlugin: true,
  },
  resolve: {
    tsconfigPaths: true,
  },
  server: {
    host,
    port,
    strictPort: true,
    ...(backendTarget
      ? {
          proxy: {
            "/__t3/ws": {
              target: backendTarget,
              changeOrigin: true,
              ws: true,
            },
            "/api": {
              target: backendTarget,
              changeOrigin: true,
            },
            "/attachments": {
              target: backendTarget,
              changeOrigin: true,
            },
          },
        }
      : {}),
    hmr: {
      // Prefer an explicit host only when the environment provides one.
      // This keeps LAN/browser-harness access working while still allowing
      // desktop-specific overrides when needed.
      protocol: "ws",
      ...(hmrHost ? { host: hmrHost } : {}),
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
});
