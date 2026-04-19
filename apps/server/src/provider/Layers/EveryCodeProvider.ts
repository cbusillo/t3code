import type {
  EveryCodeSettings,
  ModelCapabilities,
  ServerProvider,
  ServerProviderAuth,
  ServerProviderState,
} from "@t3tools/contracts";
import { ServerSettingsError } from "@t3tools/contracts";
import {
  Cache,
  Duration,
  Effect,
  Equal,
  FileSystem,
  Layer,
  Option,
  Path,
  Result,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";

import { codexAuthSubLabel, codexAuthSubType, type CodexAccountSnapshot } from "../codexAccount";
import { probeEveryCodeDiscovery } from "../everyCodeAppServer";
import { makeManagedServerProvider } from "../makeManagedServerProvider";
import {
  buildServerProvider,
  DEFAULT_TIMEOUT_MS,
  detailFromResult,
  isCommandMissingCause,
  parseGenericCliVersion,
  providerModelsFromSettings,
  spawnAndCollect,
} from "../providerSnapshot";
import { inspectProviderBinary } from "../providerBinary";
import { EveryCodeProvider } from "../Services/EveryCodeProvider";
import { ServerSettingsService } from "../../serverSettings";

const DEFAULT_EVERY_CODE_MODEL_CAPABILITIES: ModelCapabilities = {
  reasoningEffortLevels: [],
  supportsFastMode: false,
  supportsThinkingToggle: false,
  contextWindowOptions: [],
  promptInjectedEffortLevels: [],
};

const PROVIDER = "everyCode" as const;
const CAPABILITIES_PROBE_TIMEOUT_MS = 8_000;

function parseEveryCodeAuthProbe(result: Result.Result<CodexAccountSnapshot | undefined, Error>): {
  readonly status: Exclude<ServerProviderState, "disabled">;
  readonly auth: ServerProviderAuth;
  readonly message?: string;
} {
  if (Result.isFailure(result)) {
    const lower = result.failure.message.toLowerCase();
    if (
      lower.includes("not logged in") ||
      lower.includes("login required") ||
      lower.includes("authentication required") ||
      lower.includes("unauthorized")
    ) {
      return {
        status: "error",
        auth: { status: "unauthenticated" },
        message: "Every Code is not authenticated. Sign in with the `code` CLI and try again.",
      };
    }
    return {
      status: "warning",
      auth: { status: "unknown" },
      message: `Could not verify Every Code account state: ${result.failure.message}.`,
    };
  }

  const account = result.success;
  const authType = codexAuthSubType(account);
  const authLabel = codexAuthSubLabel(account);
  return {
    status: account?.type === "unknown" ? "warning" : "ready",
    auth: {
      status: account?.type === "unknown" ? "unknown" : "authenticated",
      ...(authType ? { type: authType } : {}),
      ...(authLabel ? { label: authLabel } : {}),
    },
    ...(account?.type === "unknown"
      ? { message: "Every Code is installed, but the account state could not be identified." }
      : {}),
  };
}

const probeEveryCodeCapabilities = (input: { readonly binaryPath: string }) =>
  Effect.tryPromise((signal) => probeEveryCodeDiscovery({ ...input, signal })).pipe(
    Effect.timeoutOption(CAPABILITIES_PROBE_TIMEOUT_MS),
    Effect.result,
    Effect.map((result) => {
      if (Result.isFailure(result)) return undefined;
      return Option.isSome(result.success) ? result.success.value : undefined;
    }),
  );

const runEveryCodeCommand = Effect.fn("runEveryCodeCommand")(function* (
  args: ReadonlyArray<string>,
) {
  const settingsService = yield* ServerSettingsService;
  const everyCodeSettings = yield* settingsService.getSettings.pipe(
    Effect.map((settings) => settings.providers.everyCode),
  );
  const command = ChildProcess.make(everyCodeSettings.binaryPath, [...args], {
    shell: process.platform === "win32",
    env: process.env,
  });
  return yield* spawnAndCollect(everyCodeSettings.binaryPath, command);
});

export const checkEveryCodeProviderStatus = Effect.fn("checkEveryCodeProviderStatus")(
  function* (): Effect.fn.Return<
    ServerProvider,
    ServerSettingsError,
    | ChildProcessSpawner.ChildProcessSpawner
    | FileSystem.FileSystem
    | Path.Path
    | ServerSettingsService
  > {
    const everyCodeSettings = yield* Effect.service(ServerSettingsService).pipe(
      Effect.flatMap((service) => service.getSettings),
      Effect.map((settings) => settings.providers.everyCode),
    );
    const checkedAt = new Date().toISOString();
    const binary = inspectProviderBinary({ configuredPath: everyCodeSettings.binaryPath });
    const pendingModels = providerModelsFromSettings(
      [],
      PROVIDER,
      everyCodeSettings.customModels,
      DEFAULT_EVERY_CODE_MODEL_CAPABILITIES,
    );

    if (!everyCodeSettings.enabled) {
      return buildServerProvider({
        provider: PROVIDER,
        enabled: false,
        checkedAt,
        models: pendingModels,
        probe: {
          ...(binary ? { binary } : {}),
          installed: false,
          version: null,
          status: "warning",
          auth: { status: "unknown" },
          message: "Every Code is disabled in T3 Code settings.",
        },
      });
    }

    const versionProbe = yield* runEveryCodeCommand(["--version"]).pipe(
      Effect.timeoutOption(DEFAULT_TIMEOUT_MS),
      Effect.result,
    );

    if (Result.isFailure(versionProbe)) {
      const error = versionProbe.failure;
      return buildServerProvider({
        provider: PROVIDER,
        enabled: true,
        checkedAt,
        models: pendingModels,
        probe: {
          ...(binary ? { binary } : {}),
          installed: !isCommandMissingCause(error),
          version: null,
          status: "error",
          auth: { status: "unknown" },
          message: isCommandMissingCause(error)
            ? "Every Code CLI (`code`) is not installed or not on PATH."
            : `Failed to execute Every Code CLI health check: ${error.message}.`,
        },
      });
    }

    if (Option.isNone(versionProbe.success)) {
      return buildServerProvider({
        provider: PROVIDER,
        enabled: true,
        checkedAt,
        models: pendingModels,
        probe: {
          ...(binary ? { binary } : {}),
          installed: true,
          version: null,
          status: "error",
          auth: { status: "unknown" },
          message:
            "Every Code CLI is installed but failed to run. Timed out while running command.",
        },
      });
    }

    const version = versionProbe.success.value;
    const parsedVersion = parseGenericCliVersion(`${version.stdout}\n${version.stderr}`);
    if (version.code !== 0) {
      const detail = detailFromResult(version);
      return buildServerProvider({
        provider: PROVIDER,
        enabled: true,
        checkedAt,
        models: pendingModels,
        probe: {
          ...(binary ? { binary } : {}),
          installed: true,
          version: parsedVersion,
          status: "error",
          auth: { status: "unknown" },
          message: detail
            ? `Every Code CLI is installed but failed to run. ${detail}`
            : "Every Code CLI is installed but failed to run.",
        },
      });
    }

    const discovery = yield* probeEveryCodeCapabilities({
      binaryPath: everyCodeSettings.binaryPath,
    });
    const resolvedModels = providerModelsFromSettings(
      discovery?.models ?? [],
      PROVIDER,
      everyCodeSettings.customModels,
      DEFAULT_EVERY_CODE_MODEL_CAPABILITIES,
    );

    if (!discovery) {
      return buildServerProvider({
        provider: PROVIDER,
        enabled: true,
        checkedAt,
        models: resolvedModels,
        probe: {
          ...(binary ? { binary } : {}),
          installed: true,
          version: parsedVersion,
          status: "warning",
          auth: { status: "unknown" },
          message:
            "Every Code CLI is installed, but app-server discovery did not complete. Runtime sessions are available, but model and account metadata may be stale.",
        },
      });
    }

    const authProbe = parseEveryCodeAuthProbe(Result.succeed(discovery.account));
    return buildServerProvider({
      provider: PROVIDER,
      enabled: true,
      checkedAt,
      models: resolvedModels,
      capabilities: {
        interactionModes: discovery.supportsTurnStart ? ["default", "plan"] : ["default"],
      },
      probe: {
        ...(binary ? { binary } : {}),
        installed: true,
        version: parsedVersion,
        status: authProbe.status,
        auth: authProbe.auth,
        ...(authProbe.message ? { message: authProbe.message } : {}),
      },
    });
  },
);

const makePendingEveryCodeProvider = (everyCodeSettings: EveryCodeSettings): ServerProvider => {
  const checkedAt = new Date().toISOString();
  const binary = inspectProviderBinary({ configuredPath: everyCodeSettings.binaryPath });
  const models = providerModelsFromSettings(
    [],
    PROVIDER,
    everyCodeSettings.customModels,
    DEFAULT_EVERY_CODE_MODEL_CAPABILITIES,
  );

  if (!everyCodeSettings.enabled) {
    return buildServerProvider({
      provider: PROVIDER,
      enabled: false,
      checkedAt,
      models,
      probe: {
        ...(binary ? { binary } : {}),
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Every Code is disabled in T3 Code settings.",
      },
    });
  }

  return buildServerProvider({
    provider: PROVIDER,
    enabled: true,
    checkedAt,
    models,
    probe: {
      ...(binary ? { binary } : {}),
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: "Every Code provider status has not been checked in this session yet.",
    },
  });
};

export const EveryCodeProviderLive = Layer.effect(
  EveryCodeProvider,
  Effect.gen(function* () {
    const serverSettings = yield* ServerSettingsService;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const discoveryCache = yield* Cache.make({
      capacity: 4,
      timeToLive: Duration.minutes(5),
      lookup: (binaryPath: string) => probeEveryCodeCapabilities({ binaryPath }),
    });

    const checkProvider = Effect.service(ServerSettingsService).pipe(
      Effect.flatMap(() =>
        checkEveryCodeProviderStatus().pipe(
          Effect.flatMap((provider) =>
            serverSettings.getSettings.pipe(
              Effect.map((settings) => settings.providers.everyCode.binaryPath),
              Effect.flatMap((binaryPath) => Cache.get(discoveryCache, binaryPath)),
              Effect.as(provider),
            ),
          ),
        ),
      ),
      Effect.provideService(ServerSettingsService, serverSettings),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );

    return yield* makeManagedServerProvider<EveryCodeSettings>({
      getSettings: serverSettings.getSettings.pipe(
        Effect.map((settings) => settings.providers.everyCode),
        Effect.orDie,
      ),
      streamSettings: serverSettings.streamChanges.pipe(
        Stream.map((settings) => settings.providers.everyCode),
      ),
      haveSettingsChanged: (previous, next) => !Equal.equals(previous, next),
      initialSnapshot: makePendingEveryCodeProvider,
      checkProvider,
    });
  }),
);
