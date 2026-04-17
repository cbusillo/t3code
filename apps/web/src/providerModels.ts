import {
  DEFAULT_MODEL_BY_PROVIDER,
  type ModelCapabilities,
  type ProviderInteractionMode,
  type ProviderKind,
  type ServerProviderCapabilities,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { normalizeModelSlug } from "@t3tools/shared/model";
import { resolveServerProviderCapabilities } from "@t3tools/shared/provider";

const EMPTY_CAPABILITIES: ModelCapabilities = {
  reasoningEffortLevels: [],
  supportsFastMode: false,
  supportsThinkingToggle: false,
  contextWindowOptions: [],
  promptInjectedEffortLevels: [],
};

export function getProviderModels(
  providers: ReadonlyArray<ServerProvider>,
  provider: ProviderKind,
): ReadonlyArray<ServerProviderModel> {
  return providers.find((candidate) => candidate.provider === provider)?.models ?? [];
}

export function getProviderSnapshot(
  providers: ReadonlyArray<ServerProvider>,
  provider: ProviderKind,
): ServerProvider | undefined {
  return providers.find((candidate) => candidate.provider === provider);
}

export function getProviderCapabilities(
  providers: ReadonlyArray<ServerProvider>,
  provider: ProviderKind,
): ServerProviderCapabilities {
  return resolveServerProviderCapabilities(
    provider,
    getProviderSnapshot(providers, provider)?.capabilities,
  );
}

export function isProviderEnabled(
  providers: ReadonlyArray<ServerProvider>,
  provider: ProviderKind,
): boolean {
  return getProviderSnapshot(providers, provider)?.enabled ?? true;
}

export function isProviderSelectableInChat(
  providers: ReadonlyArray<ServerProvider>,
  provider: ProviderKind,
): boolean {
  return getProviderCapabilities(providers, provider).selectableForChat;
}

export function supportsConversationRollback(
  providers: ReadonlyArray<ServerProvider>,
  provider: ProviderKind,
): boolean {
  return getProviderCapabilities(providers, provider).conversationRollback === "supported";
}

export function supportsInteractionMode(
  providers: ReadonlyArray<ServerProvider>,
  provider: ProviderKind,
  interactionMode: ProviderInteractionMode,
): boolean {
  return (
    getProviderCapabilities(providers, provider).interactionModes?.includes(interactionMode) ??
    false
  );
}

export function resolveSelectableProvider(
  providers: ReadonlyArray<ServerProvider>,
  provider: ProviderKind | null | undefined,
): ProviderKind {
  const requested = provider ?? "codex";
  if (isProviderEnabled(providers, requested) && isProviderSelectableInChat(providers, requested)) {
    return requested;
  }
  return (
    providers.find(
      (candidate) => candidate.enabled && isProviderSelectableInChat(providers, candidate.provider),
    )?.provider ?? requested
  );
}

export function getProviderModelCapabilities(
  models: ReadonlyArray<ServerProviderModel>,
  model: string | null | undefined,
  provider: ProviderKind,
): ModelCapabilities {
  const slug = normalizeModelSlug(model, provider);
  return models.find((candidate) => candidate.slug === slug)?.capabilities ?? EMPTY_CAPABILITIES;
}

export function getDefaultServerModel(
  providers: ReadonlyArray<ServerProvider>,
  provider: ProviderKind,
): string {
  const models = getProviderModels(providers, provider);
  return (
    models.find((model) => !model.isCustom)?.slug ??
    models[0]?.slug ??
    DEFAULT_MODEL_BY_PROVIDER[provider]
  );
}
