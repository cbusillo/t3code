import http from "node:http";
import https from "node:https";
import tailwindcss from "@tailwindcss/vite";
import react, { reactCompilerPreset } from "@vitejs/plugin-react";
import babel from "@rolldown/plugin-babel";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import { defineConfig } from "vite";
import pkg from "./package.json" with { type: "json" };

const port = Number(process.env.PORT ?? 5733);
const host = process.env.HOST?.trim() || "localhost";
const configuredHttpUrl = process.env.VITE_HTTP_URL?.trim();
const configuredWsUrl = process.env.VITE_WS_URL?.trim();
const sourcemapEnv = process.env.T3CODE_WEB_SOURCEMAP?.trim().toLowerCase();

function isLoopbackHostname(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "[::1]" ||
    hostname === "::1"
  );
}

function normalizeHostname(hostname: string): string {
  return hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
}

function swapProtocol(rawUrl: string, nextProtocol: "http:" | "https:" | "ws:" | "wss:") {
  const url = new URL(rawUrl);
  url.protocol = nextProtocol;
  url.pathname = "";
  url.search = "";
  url.hash = "";
  return url.toString();
}

const buildSourcemap =
  sourcemapEnv === "0" || sourcemapEnv === "false"
    ? false
    : sourcemapEnv === "hidden"
      ? "hidden"
      : true;

function resolveDevHttpProxyTarget(
  httpUrl: string | undefined,
  wsUrl: string | undefined,
): string | undefined {
  if (httpUrl) {
    try {
      return swapProtocol(httpUrl, httpUrl.startsWith("https:") ? "https:" : "http:");
    } catch {
      return undefined;
    }
  }

  if (!wsUrl) {
    return undefined;
  }

  try {
    return swapProtocol(wsUrl, wsUrl.startsWith("wss:") ? "https:" : "http:");
  } catch {
    return undefined;
  }
}

function resolveDevWsProxyTarget(
  httpUrl: string | undefined,
  wsUrl: string | undefined,
): string | undefined {
  if (wsUrl) {
    try {
      return swapProtocol(wsUrl, wsUrl.startsWith("wss:") ? "wss:" : "ws:");
    } catch {
      return undefined;
    }
  }

  if (!httpUrl) {
    return undefined;
  }

  try {
    return swapProtocol(httpUrl, httpUrl.startsWith("https:") ? "wss:" : "ws:");
  } catch {
    return undefined;
  }
}

function resolveProxyAgent(target: string): http.Agent | https.Agent | undefined {
  const url = new URL(target);
  if (!isLoopbackHostname(url.hostname) || normalizeHostname(url.hostname) !== "localhost") {
    return undefined;
  }

  return url.protocol === "https:"
    ? new https.Agent({ autoSelectFamily: true })
    : new http.Agent({ autoSelectFamily: true });
}

const devHttpProxyTarget = resolveDevHttpProxyTarget(configuredHttpUrl, configuredWsUrl);
const devWsProxyTarget = resolveDevWsProxyTarget(configuredHttpUrl, configuredWsUrl);
const devProxyAgent = devHttpProxyTarget ? resolveProxyAgent(devHttpProxyTarget) : undefined;
const devWsProxyAgent = devWsProxyTarget ? resolveProxyAgent(devWsProxyTarget) : undefined;
const devProxyEntries = {
  ...(devHttpProxyTarget
    ? {
        "/.well-known": {
          target: devHttpProxyTarget,
          ...(devProxyAgent ? { agent: devProxyAgent } : {}),
          changeOrigin: true,
        },
        "/api": {
          target: devHttpProxyTarget,
          ...(devProxyAgent ? { agent: devProxyAgent } : {}),
          changeOrigin: true,
        },
        "/attachments": {
          target: devHttpProxyTarget,
          ...(devProxyAgent ? { agent: devProxyAgent } : {}),
          changeOrigin: true,
        },
      }
    : {}),
  ...(devWsProxyTarget
    ? {
        "/ws": {
          target: devWsProxyTarget,
          ...(devWsProxyAgent ? { agent: devWsProxyAgent } : {}),
          changeOrigin: true,
          ws: true,
        },
      }
    : {}),
};
const devProxy = Object.keys(devProxyEntries).length > 0 ? devProxyEntries : undefined;

export default defineConfig({
  plugins: [
    tanstackRouter(),
    react(),
    babel({
      // We need to be explicit about the parser options after moving to @vitejs/plugin-react v6.0.0
      // This is because the babel plugin only automatically parses typescript and jsx based on relative paths (e.g. "**/*.ts")
      // whereas the previous version of the plugin parsed all files with a .ts extension.
      // This is causing our packages/ directory to fail to parse, as they are not relative to the CWD.
      parserOpts: { plugins: ["typescript", "jsx"] },
      presets: [reactCompilerPreset()],
    }),
    tailwindcss(),
  ],
  optimizeDeps: {
    include: ["@pierre/diffs", "@pierre/diffs/react", "@pierre/diffs/worker/worker.js"],
  },
  define: {
    "import.meta.env.VITE_HTTP_URL": JSON.stringify(configuredHttpUrl ?? ""),
    // In dev mode, tell the web app where the WebSocket server lives
    "import.meta.env.VITE_WS_URL": JSON.stringify(configuredWsUrl ?? ""),
    "import.meta.env.APP_VERSION": JSON.stringify(pkg.version),
  },
  resolve: {
    tsconfigPaths: true,
  },
  server: {
    host,
    port,
    strictPort: true,
    ...(devProxy
      ? {
          proxy: devProxy,
        }
      : {}),
    hmr: {
      // Explicit config so Vite's HMR WebSocket connects reliably
      // inside Electron's BrowserWindow. Vite 8 uses console.debug for
      // connection logs — enable "Verbose" in DevTools to see them.
      protocol: "ws",
      host,
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: buildSourcemap,
  },
});
