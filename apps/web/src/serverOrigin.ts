const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const DEFAULT_WS_PATH = "/__t3/ws";

function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTNAMES.has(hostname.trim().toLowerCase());
}

function normalizeLoopbackHost(url: URL): URL {
  if (typeof window === "undefined") {
    return url;
  }

  const pageHostname = window.location.hostname;
  if (!pageHostname || isLoopbackHostname(pageHostname)) {
    return url;
  }

  if (!isLoopbackHostname(url.hostname)) {
    return url;
  }

  const normalized = new URL(url.toString());
  normalized.hostname = pageHostname;
  return normalized;
}

function toWebSocketUrl(url: URL): URL {
  const normalized = new URL(url.toString());
  normalized.protocol =
    normalized.protocol === "https:" || normalized.protocol === "wss:"
      ? "wss:"
      : "ws:";
  return normalized;
}

export function resolveServerWsUrl(explicitUrl?: string): string {
  if (typeof window === "undefined") {
    return explicitUrl ?? "";
  }

  const bridgeUrl = window.desktopBridge?.getWsUrl();
  const envUrl = import.meta.env.VITE_WS_URL as string | undefined;
  const candidate =
    (explicitUrl && explicitUrl.length > 0 ? explicitUrl : undefined) ??
    (bridgeUrl && bridgeUrl.length > 0
      ? bridgeUrl
      : envUrl && envUrl.length > 0
        ? envUrl
        : DEFAULT_WS_PATH);

  try {
    return toWebSocketUrl(
      normalizeLoopbackHost(new URL(candidate, window.location.origin)),
    ).toString();
  } catch {
    return candidate;
  }
}

export function resolveServerHttpOrigin(explicitUrl?: string): string {
  const wsUrl = resolveServerWsUrl(explicitUrl);
  const httpUrl = wsUrl.replace(/^wss:/, "https:").replace(/^ws:/, "http:");
  try {
    return new URL(httpUrl).origin;
  } catch {
    return httpUrl;
  }
}
