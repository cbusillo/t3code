import type { ModelCapabilities, ServerProviderModel } from "@t3tools/contracts";

import { readCodexAccountSnapshot, type CodexAccountSnapshot } from "./codexAccount.ts";
import { type AppServerClient, withInitializedAppServerClient } from "./appServerClient.ts";

export interface EveryCodeDiscoverySnapshot {
  readonly account: CodexAccountSnapshot;
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly supportsTurnStart: boolean;
}

const EMPTY_MODEL_CAPABILITIES: ModelCapabilities = {
  reasoningEffortLevels: [],
  supportsFastMode: false,
  supportsThinkingToggle: false,
  contextWindowOptions: [],
  promptInjectedEffortLevels: [],
};

function readObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

function readArray(value: unknown): ReadonlyArray<unknown> | undefined {
  return Array.isArray(value) ? value : undefined;
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function nonEmptyTrimmed(value: unknown): string | undefined {
  const candidate = readString(value)?.trim();
  return candidate ? candidate : undefined;
}

function parseModelCapabilities(model: Record<string, unknown>): ModelCapabilities {
  const reasoningEfforts = readArray(model.supportedReasoningEfforts) ?? [];
  const defaultReasoningEffort = nonEmptyTrimmed(model.defaultReasoningEffort);
  if (reasoningEfforts.length === 0) {
    return EMPTY_MODEL_CAPABILITIES;
  }

  return {
    reasoningEffortLevels: reasoningEfforts.flatMap((entry) => {
      const option = readObject(entry);
      const value = nonEmptyTrimmed(option?.reasoningEffort);
      const label = nonEmptyTrimmed(option?.description) ?? value;
      if (!value || !label) {
        return [];
      }
      return [
        {
          value,
          label,
          ...(defaultReasoningEffort === value ? { isDefault: true } : {}),
        },
      ];
    }),
    supportsFastMode: false,
    supportsThinkingToggle: false,
    contextWindowOptions: [],
    promptInjectedEffortLevels: [],
  };
}

function parseEveryCodeModelsResult(result: unknown): ReadonlyArray<ServerProviderModel> {
  const resultRecord = readObject(result);
  const models = readArray(resultRecord?.data) ?? [];

  return models.flatMap((entry) => {
    const model = readObject(entry);
    const slug = nonEmptyTrimmed(model?.model) ?? nonEmptyTrimmed(model?.id);
    const name = nonEmptyTrimmed(model?.displayName) ?? slug;
    const hidden = model?.hidden === true;
    if (!model || !slug || !name || hidden) {
      return [];
    }

    return [
      {
        slug,
        name,
        isCustom: false,
        capabilities: parseModelCapabilities(model),
      } satisfies ServerProviderModel,
    ];
  });
}

export async function probeEveryCodeTurnStartSupport(
  client: Pick<AppServerClient, "request">,
): Promise<boolean> {
  try {
    await client.request("turn/start", {}, 2_000);
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return message.includes("Invalid turn/start params");
  }
}

export async function probeEveryCodeDiscovery(input: {
  readonly binaryPath: string;
  readonly signal?: AbortSignal;
}): Promise<EveryCodeDiscoverySnapshot> {
  return await withInitializedAppServerClient({
    label: "Every Code",
    binaryPath: input.binaryPath,
    env: process.env,
    ...(input.signal ? { signal: input.signal } : {}),
    run: async (client) => {
      const [accountResult, modelsResult, supportsTurnStart] = await Promise.all([
        client.request("account/read", {}),
        client.request("model/list", {}),
        probeEveryCodeTurnStartSupport(client),
      ]);

      return {
        account: readCodexAccountSnapshot(accountResult),
        models: parseEveryCodeModelsResult(modelsResult),
        supportsTurnStart,
      } satisfies EveryCodeDiscoverySnapshot;
    },
  });
}
