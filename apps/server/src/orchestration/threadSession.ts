import type {
  OrchestrationSession,
  OrchestrationSessionOwnership,
  ProviderSession,
  RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";

import { buildSessionOwnership } from "../provider/sessionOwnership.ts";

export function mapProviderSessionStatusToOrchestrationStatus(
  status: ProviderSession["status"],
): OrchestrationSession["status"] {
  switch (status) {
    case "connecting":
      return "starting";
    case "running":
      return "running";
    case "error":
      return "error";
    case "closed":
      return "stopped";
    default:
      return "ready";
  }
}

export function createOrchestrationThreadSessionFromProviderSession(input: {
  readonly threadId: ThreadId;
  readonly session: ProviderSession;
  readonly runtimeMode: RuntimeMode;
  readonly previousOwnership?: OrchestrationSessionOwnership;
}): OrchestrationSession {
  return {
    threadId: input.threadId,
    status: mapProviderSessionStatusToOrchestrationStatus(input.session.status),
    providerName: input.session.provider,
    runtimeMode: input.runtimeMode,
    ownership: buildSessionOwnership({
      owner: "web",
      provider: input.session.provider,
      ...(input.session.cwd ? { cwd: input.session.cwd } : {}),
      ...(input.session.resumeCursor !== undefined
        ? { resumeCursor: input.session.resumeCursor }
        : {}),
      ...(input.previousOwnership ? { previous: input.previousOwnership } : {}),
    }),
    activeTurnId: null,
    lastError: input.session.lastError ?? null,
    updatedAt: input.session.updatedAt,
  };
}
