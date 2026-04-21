import type { ServerTuiSessionCatalog, ServerTuiSessionTakeoverResult } from "@t3tools/contracts";
import {
  ServerTuiSessionCatalog as ServerTuiSessionCatalogSchema,
  ServerTuiSessionTakeoverResult as ServerTuiSessionTakeoverResultSchema,
} from "@t3tools/contracts";
import { Schema } from "effect";

import { resolvePrimaryEnvironmentHttpUrl } from "./target";

const decodeServerTuiSessionCatalog = Schema.decodeUnknownSync(ServerTuiSessionCatalogSchema);
const decodeServerTuiSessionTakeoverResult = Schema.decodeUnknownSync(
  ServerTuiSessionTakeoverResultSchema,
);

export async function fetchPrimaryEnvironmentTuiSessions(): Promise<ServerTuiSessionCatalog> {
  const response = await fetch(resolvePrimaryEnvironmentHttpUrl("/api/tui-sessions"), {
    credentials: "include",
  });
  if (!response.ok) {
    throw new Error(`Failed to load TUI sessions (${response.status}).`);
  }

  return decodeServerTuiSessionCatalog(await response.json());
}

export async function takeOverPrimaryEnvironmentTuiSession(
  sessionId: string,
): Promise<ServerTuiSessionTakeoverResult> {
  const response = await fetch(resolvePrimaryEnvironmentHttpUrl("/api/tui-sessions/takeover"), {
    method: "POST",
    credentials: "include",
    headers: {
      "content-type": "application/json",
    },
    body: JSON.stringify({ sessionId }),
  });
  if (!response.ok) {
    const errorBody = (await response.json().catch(() => null)) as {
      error?: { message?: string };
    } | null;
    throw new Error(
      errorBody?.error?.message ?? `Failed to take over TUI session (${response.status}).`,
    );
  }

  return decodeServerTuiSessionTakeoverResult(await response.json());
}
