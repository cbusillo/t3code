/**
 * ServerConfig - Runtime configuration services.
 *
 * Defines process-level server configuration and networking helpers used by
 * startup and runtime layers.
 *
 * @module ServerConfig
 */
import { Context, Data, Effect, FileSystem, Layer, LogLevel, Path, Result, Schema } from "effect";

export const DEFAULT_PORT = 3773;

export const RuntimeMode = Schema.Literals(["web", "desktop"]);
export type RuntimeMode = typeof RuntimeMode.Type;

export const StartupPresentation = Schema.Literals(["browser", "headless"]);
export type StartupPresentation = typeof StartupPresentation.Type;

/**
 * ServerDerivedPaths - Derived paths from the base directory.
 */
export interface ServerDerivedPaths {
  readonly stateDir: string;
  readonly dbPath: string;
  readonly keybindingsConfigPath: string;
  readonly settingsPath: string;
  readonly providerStatusCacheDir: string;
  readonly worktreesDir: string;
  readonly attachmentsDir: string;
  readonly logsDir: string;
  readonly serverLogPath: string;
  readonly serverTracePath: string;
  readonly providerLogsDir: string;
  readonly providerEventLogPath: string;
  readonly terminalLogsDir: string;
  readonly anonymousIdPath: string;
  readonly environmentIdPath: string;
  readonly serverRuntimeStatePath: string;
  readonly secretsDir: string;
}

/**
 * ServerConfigShape - Process/runtime configuration required by the server.
 */
export interface ServerConfigShape extends ServerDerivedPaths {
  readonly logLevel: LogLevel.LogLevel;
  readonly traceMinLevel: LogLevel.LogLevel;
  readonly traceTimingEnabled: boolean;
  readonly traceBatchWindowMs: number;
  readonly traceMaxBytes: number;
  readonly traceMaxFiles: number;
  readonly otlpTracesUrl: string | undefined;
  readonly otlpMetricsUrl: string | undefined;
  readonly otlpExportIntervalMs: number;
  readonly otlpServiceName: string;
  readonly mode: RuntimeMode;
  readonly port: number;
  readonly host: string | undefined;
  readonly cwd: string;
  readonly baseDir: string;
  readonly staticDir: string | undefined;
  readonly devUrl: URL | undefined;
  readonly noBrowser: boolean;
  readonly startupPresentation: StartupPresentation;
  readonly desktopBootstrapToken: string | undefined;
  readonly autoBootstrapProjectFromCwd: boolean;
  readonly logWebSocketEvents: boolean;
}

const PRIMARY_STATE_DIR_NAME = "userdata";
const LEGACY_STATE_DIR_NAME = "dev";
const STATE_DB_FILENAME = "state.sqlite";

class StateDirectoryInspectionError extends Data.TaggedError("StateDirectoryInspectionError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

interface StateDirectorySummary {
  readonly exists: boolean;
  readonly activeProjectCount: number;
  readonly latestProjectUpdatedAt: number;
}

const EMPTY_EXISTING_STATE_DIRECTORY_SUMMARY: StateDirectorySummary = {
  exists: true,
  activeProjectCount: 0,
  latestProjectUpdatedAt: Number.NEGATIVE_INFINITY,
};

const EMPTY_STATE_DIRECTORY_SUMMARY: StateDirectorySummary = {
  exists: false,
  activeProjectCount: 0,
  latestProjectUpdatedAt: Number.NEGATIVE_INFINITY,
};

function isLegacyProjectionProjectsMissingError(error: StateDirectoryInspectionError): boolean {
  const message = error.message.toLowerCase();
  return message.includes("projection_projects") && message.includes("no such table");
}

const openStateDatabase = async (
  dbPath: string,
): Promise<{
  readonly querySingle: <TRow extends Record<string, unknown>>(sql: string) => TRow | null;
  readonly close: () => void;
}> => {
  if (process.versions.bun) {
    const { Database } = await import("bun:sqlite");
    const database = new Database(dbPath, { readonly: true });
    return {
      querySingle: <TRow extends Record<string, unknown>>(sql: string) =>
        (database.query(sql).get() as TRow | null) ?? null,
      close: () => database.close(),
    };
  }

  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(dbPath, { readOnly: true });
  return {
    querySingle: <TRow extends Record<string, unknown>>(sql: string) =>
      (database.prepare(sql).get() as TRow | null) ?? null,
    close: () => database.close(),
  };
};

const readStateDirectorySummary = Effect.fn(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stateDirStat = yield* fs.stat(stateDir).pipe(Effect.catch(() => Effect.succeed(null)));
  if (stateDirStat?.type !== "Directory") {
    return EMPTY_STATE_DIRECTORY_SUMMARY;
  }

  const dbPath = path.join(stateDir, STATE_DB_FILENAME);
  const dbStat = yield* fs.stat(dbPath).pipe(Effect.catch(() => Effect.succeed(null)));
  if (dbStat?.type !== "File") {
    return EMPTY_EXISTING_STATE_DIRECTORY_SUMMARY;
  }

  return yield* Effect.tryPromise({
    try: async () => {
      const database = await openStateDatabase(dbPath);
      try {
        const projectCountRow = database.querySingle<{ count?: number }>(
          "SELECT COUNT(*) AS count FROM projection_projects WHERE deleted_at IS NULL",
        );
        const latestProjectUpdatedAtRow = database.querySingle<{ updatedAt?: string | null }>(
          "SELECT MAX(updated_at) AS updatedAt FROM projection_projects WHERE deleted_at IS NULL",
        );
        const latestProjectUpdatedAt = latestProjectUpdatedAtRow?.updatedAt;
        const latestProjectUpdatedAtMs = latestProjectUpdatedAt
          ? Date.parse(latestProjectUpdatedAt)
          : Number.NEGATIVE_INFINITY;
        return {
          exists: true,
          activeProjectCount: projectCountRow?.count ?? 0,
          latestProjectUpdatedAt: Number.isNaN(latestProjectUpdatedAtMs)
            ? Number.NEGATIVE_INFINITY
            : latestProjectUpdatedAtMs,
        } satisfies StateDirectorySummary;
      } finally {
        database.close();
      }
    },
    catch: (cause) =>
      new StateDirectoryInspectionError({
        message: cause instanceof Error ? cause.message : String(cause),
        cause,
      }),
  }).pipe(
    Effect.catchTag("StateDirectoryInspectionError", (error) =>
      isLegacyProjectionProjectsMissingError(error)
        ? Effect.succeed(EMPTY_EXISTING_STATE_DIRECTORY_SUMMARY)
        : Effect.fail(error),
    ),
  );
});

function choosePreferredStateDir(input: {
  readonly primaryStateDir: string;
  readonly legacyStateDir: string;
  readonly primarySummary: StateDirectorySummary;
  readonly legacySummary: StateDirectorySummary;
}): string {
  if (!input.primarySummary.exists && input.legacySummary.exists) {
    return input.legacyStateDir;
  }
  if (!input.legacySummary.exists) {
    return input.primaryStateDir;
  }
  if (input.legacySummary.activeProjectCount > input.primarySummary.activeProjectCount) {
    return input.legacyStateDir;
  }
  if (input.legacySummary.activeProjectCount < input.primarySummary.activeProjectCount) {
    return input.primaryStateDir;
  }

  if (input.legacySummary.latestProjectUpdatedAt > input.primarySummary.latestProjectUpdatedAt) {
    return input.legacyStateDir;
  }
  if (input.legacySummary.latestProjectUpdatedAt < input.primarySummary.latestProjectUpdatedAt) {
    return input.primaryStateDir;
  }

  return input.legacyStateDir;
}

const resolveStateDir = Effect.fn(function* (baseDir: ServerConfigShape["baseDir"]) {
  const { join } = yield* Path.Path;
  const primaryStateDir = join(baseDir, PRIMARY_STATE_DIR_NAME);
  const legacyStateDir = join(baseDir, LEGACY_STATE_DIR_NAME);
  const [primarySummaryResult, legacySummaryResult] = yield* Effect.all([
    Effect.result(readStateDirectorySummary(primaryStateDir)),
    Effect.result(readStateDirectorySummary(legacyStateDir)),
  ]);

  if (Result.isFailure(primarySummaryResult) && Result.isSuccess(legacySummaryResult)) {
    if (legacySummaryResult.success.exists) {
      return legacyStateDir;
    }
    return yield* primarySummaryResult.failure;
  }
  if (Result.isFailure(legacySummaryResult) && Result.isSuccess(primarySummaryResult)) {
    if (primarySummaryResult.success.exists) {
      return primaryStateDir;
    }
    return yield* legacySummaryResult.failure;
  }
  if (Result.isFailure(primarySummaryResult)) {
    return yield* primarySummaryResult.failure;
  }
  if (Result.isFailure(legacySummaryResult)) {
    return yield* legacySummaryResult.failure;
  }

  return choosePreferredStateDir({
    primaryStateDir,
    legacyStateDir,
    primarySummary: primarySummaryResult.success,
    legacySummary: legacySummaryResult.success,
  });
});

export const deriveServerPaths = Effect.fn(function* (
  baseDir: ServerConfigShape["baseDir"],
  _devUrl: ServerConfigShape["devUrl"],
): Effect.fn.Return<
  ServerDerivedPaths,
  StateDirectoryInspectionError,
  Path.Path | FileSystem.FileSystem
> {
  const { join } = yield* Path.Path;
  // Older builds split local state between ~/.t3/dev and ~/.t3/userdata based
  // on whether a dev URL was present. Prefer whichever existing state directory
  // already carries the richer database so every startup mode sees the same
  // projects and environment identity.
  const stateDir = yield* resolveStateDir(baseDir);
  const dbPath = join(stateDir, "state.sqlite");
  const attachmentsDir = join(stateDir, "attachments");
  const logsDir = join(stateDir, "logs");
  const providerLogsDir = join(logsDir, "provider");
  const providerStatusCacheDir = join(baseDir, "caches");
  return {
    stateDir,
    dbPath,
    keybindingsConfigPath: join(stateDir, "keybindings.json"),
    settingsPath: join(stateDir, "settings.json"),
    providerStatusCacheDir,
    worktreesDir: join(baseDir, "worktrees"),
    attachmentsDir,
    logsDir,
    serverLogPath: join(logsDir, "server.log"),
    serverTracePath: join(logsDir, "server.trace.ndjson"),
    providerLogsDir,
    providerEventLogPath: join(providerLogsDir, "events.log"),
    terminalLogsDir: join(logsDir, "terminals"),
    anonymousIdPath: join(stateDir, "anonymous-id"),
    environmentIdPath: join(stateDir, "environment-id"),
    serverRuntimeStatePath: join(stateDir, "server-runtime.json"),
    secretsDir: join(stateDir, "secrets"),
  };
});

export const ensureServerDirectories = Effect.fn(function* (derivedPaths: ServerDerivedPaths) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  yield* Effect.all(
    [
      fs.makeDirectory(derivedPaths.stateDir, { recursive: true }),
      fs.makeDirectory(derivedPaths.logsDir, { recursive: true }),
      fs.makeDirectory(derivedPaths.providerLogsDir, { recursive: true }),
      fs.makeDirectory(derivedPaths.terminalLogsDir, { recursive: true }),
      fs.makeDirectory(derivedPaths.attachmentsDir, { recursive: true }),
      fs.makeDirectory(derivedPaths.worktreesDir, { recursive: true }),
      fs.makeDirectory(path.dirname(derivedPaths.keybindingsConfigPath), { recursive: true }),
      fs.makeDirectory(path.dirname(derivedPaths.settingsPath), { recursive: true }),
      fs.makeDirectory(derivedPaths.providerStatusCacheDir, { recursive: true }),
      fs.makeDirectory(path.dirname(derivedPaths.anonymousIdPath), { recursive: true }),
      fs.makeDirectory(path.dirname(derivedPaths.serverRuntimeStatePath), { recursive: true }),
    ],
    { concurrency: "unbounded" },
  );
});

/**
 * ServerConfig - Service tag for server runtime configuration.
 */
export class ServerConfig extends Context.Service<ServerConfig, ServerConfigShape>()(
  "t3/config/ServerConfig",
) {
  static readonly layerTest = (cwd: string, baseDirOrPrefix: string | { prefix: string }) =>
    Layer.effect(
      ServerConfig,
      Effect.gen(function* () {
        const devUrl = undefined;

        const fs = yield* FileSystem.FileSystem;
        const baseDir =
          typeof baseDirOrPrefix === "string"
            ? baseDirOrPrefix
            : yield* fs.makeTempDirectoryScoped({ prefix: baseDirOrPrefix.prefix });
        const derivedPaths = yield* deriveServerPaths(baseDir, devUrl);
        yield* ensureServerDirectories(derivedPaths);

        return {
          logLevel: "Error",
          traceMinLevel: "Info",
          traceTimingEnabled: true,
          traceBatchWindowMs: 200,
          traceMaxBytes: 10 * 1024 * 1024,
          traceMaxFiles: 10,
          otlpTracesUrl: undefined,
          otlpMetricsUrl: undefined,
          otlpExportIntervalMs: 10_000,
          otlpServiceName: "t3-server",
          cwd,
          baseDir,
          ...derivedPaths,
          mode: "web",
          autoBootstrapProjectFromCwd: false,
          logWebSocketEvents: false,
          port: 0,
          host: undefined,
          desktopBootstrapToken: undefined,
          staticDir: undefined,
          devUrl,
          noBrowser: false,
          startupPresentation: "browser",
        } satisfies ServerConfigShape;
      }),
    );
}

export const resolveStaticDir = Effect.fn(function* () {
  const { join, resolve } = yield* Path.Path;
  const { exists } = yield* FileSystem.FileSystem;
  const bundledClient = resolve(join(import.meta.dirname, "client"));
  const bundledStat = yield* exists(join(bundledClient, "index.html")).pipe(
    Effect.orElseSucceed(() => false),
  );
  if (bundledStat) {
    return bundledClient;
  }

  const monorepoClient = resolve(join(import.meta.dirname, "../../web/dist"));
  const monorepoStat = yield* exists(join(monorepoClient, "index.html")).pipe(
    Effect.orElseSucceed(() => false),
  );
  if (monorepoStat) {
    return monorepoClient;
  }
  return undefined;
});
