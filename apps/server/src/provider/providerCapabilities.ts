import type { ProviderKind, ServerProviderCapabilities } from "@t3tools/contracts";
import { resolveServerProviderCapabilities } from "@t3tools/shared/provider";

import type { ProviderAdapterCapabilities } from "./Services/ProviderAdapter.ts";

export function getServerProviderCapabilities(
  provider: ProviderKind,
  capabilities?: Partial<ServerProviderCapabilities> | null | undefined,
): ServerProviderCapabilities {
  return resolveServerProviderCapabilities(provider, capabilities);
}

export function getProviderAdapterCapabilities(
  provider: ProviderKind,
): ProviderAdapterCapabilities {
  const capabilities = getServerProviderCapabilities(provider);
  return {
    sessionModelSwitch: capabilities.sessionModelSwitch,
    conversationRollback: capabilities.conversationRollback,
  };
}
