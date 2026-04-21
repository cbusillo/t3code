import type { ProviderKind, ServerProviderCapabilities } from "@t3tools/contracts";

export const DEFAULT_SERVER_PROVIDER_CAPABILITIES: ServerProviderCapabilities = {
  selectableForChat: true,
  sessionModelSwitch: "in-session",
  conversationRollback: "supported",
  interactionModes: ["default", "plan"],
};

export const SERVER_PROVIDER_CAPABILITIES_BY_PROVIDER: Record<
  ProviderKind,
  ServerProviderCapabilities
> = {
  codex: DEFAULT_SERVER_PROVIDER_CAPABILITIES,
  claudeAgent: DEFAULT_SERVER_PROVIDER_CAPABILITIES,
  everyCode: {
    selectableForChat: true,
    sessionModelSwitch: "in-session",
    conversationRollback: "unsupported",
    interactionModes: ["default"],
  },
  cursor: DEFAULT_SERVER_PROVIDER_CAPABILITIES,
  opencode: {
    selectableForChat: true,
    sessionModelSwitch: "in-session",
    conversationRollback: "unsupported",
    interactionModes: ["default"],
  },
};

export function resolveServerProviderCapabilities(
  provider: ProviderKind,
  capabilities?: Partial<ServerProviderCapabilities> | null | undefined,
): ServerProviderCapabilities {
  return {
    ...SERVER_PROVIDER_CAPABILITIES_BY_PROVIDER[provider],
    ...capabilities,
  };
}
