import { basename as pathBasename } from "node:path";

import {
  CommandId,
  DEFAULT_MODEL_BY_PROVIDER,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  ProjectId,
  type ProviderSession,
  type ServerTuiSessionCatalogEntry,
  ServerTuiSessionTakeoverInput,
  type ServerTuiSessionTakeoverResult,
  ThreadId,
  type ModelSelection,
} from "@t3tools/contracts";
import Mime from "@effect/platform-node/Mime";
import { Data, Effect, FileSystem, Option, Path } from "effect";
import { cast } from "effect/Function";
import {
  HttpBody,
  HttpClient,
  HttpClientResponse,
  HttpMiddleware,
  HttpRouter,
  HttpServerResponse,
  HttpServerRequest,
} from "effect/unstable/http";
import { OtlpTracer } from "effect/unstable/observability";

import {
  ATTACHMENTS_ROUTE_PREFIX,
  normalizeAttachmentRelativePath,
  resolveAttachmentRelativePath,
} from "./attachmentPaths";
import { resolveAttachmentPathById } from "./attachmentStore";
import { resolveStaticDir, ServerConfig } from "./config";
import { decodeOtlpTraceRecords } from "./observability/TraceRecord.ts";
import { BrowserTraceCollector } from "./observability/Services/BrowserTraceCollector.ts";
import { ProjectFaviconResolver } from "./project/Services/ProjectFaviconResolver";
import { AuthError, ServerAuth } from "./auth/Services/ServerAuth.ts";
import { respondToAuthError } from "./auth/http.ts";
import { ServerEnvironment } from "./environment/Services/ServerEnvironment.ts";
import { OrchestrationEngineService } from "./orchestration/Services/OrchestrationEngine.ts";
import { createOrchestrationThreadSessionFromProviderSession } from "./orchestration/threadSession.ts";
import { EveryCodeAdapter } from "./provider/Services/EveryCodeAdapter.ts";
import { ProviderService } from "./provider/Services/ProviderService.ts";
import { readEveryCodeConversationIdFromResumeCommand } from "./provider/sessionOwnership.ts";
import {
  mergeTuiSessionEntries,
  mergeTuiSessionCatalogs,
  resolveTuiSessionCatalogPaths,
  resolveTuiSessionManagedWorkingRoots,
  resolveTuiSessionRolloutRoots,
  scanRecentTuiSessionRollouts,
} from "./provider/tuiSessionCatalog";
import { ServerSettingsService } from "./serverSettings.ts";

const PROJECT_FAVICON_CACHE_CONTROL = "public, max-age=3600";
const FALLBACK_PROJECT_FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="#6b728080" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" data-fallback="project-favicon"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-8l-2-2H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2Z"/></svg>`;
const OTLP_TRACES_PROXY_PATH = "/api/observability/v1/traces";
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "::1", "localhost"]);

export const browserApiCorsLayer = HttpRouter.middleware(
  HttpMiddleware.cors({
    allowedOrigins: () => true,
    allowedMethods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["authorization", "b3", "traceparent", "content-type"],
    credentials: true,
    maxAge: 600,
  }),
  { global: true },
);

export function isLoopbackHostname(hostname: string): boolean {
  const normalizedHostname = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, "$1");
  return LOOPBACK_HOSTNAMES.has(normalizedHostname);
}

export function resolveDevRedirectUrl(devUrl: URL, requestUrl: URL): string {
  const redirectUrl = new URL(devUrl.toString());
  redirectUrl.pathname = requestUrl.pathname;
  redirectUrl.search = requestUrl.search;
  redirectUrl.hash = requestUrl.hash;
  return redirectUrl.toString();
}

const requireAuthenticatedRequest = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const serverAuth = yield* ServerAuth;
  yield* serverAuth.authenticateHttpRequest(request);
});

const requireOwnerAuthenticatedRequest = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const serverAuth = yield* ServerAuth;
  const session = yield* serverAuth.authenticateHttpRequest(request);
  if (session.role !== "owner") {
    return yield* new AuthError({
      message: "Only owner sessions can take over TUI sessions.",
      status: 403,
      code: "forbidden",
      retryable: false,
    });
  }
  return session;
});

const loadTuiSessionCatalogEntries = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const serverSettings = yield* ServerSettingsService;
  const settings = yield* serverSettings.getSettings;
  const candidateCatalogPaths = resolveTuiSessionCatalogPaths({
    configuredCodeHome: settings.providers.codex.homePath,
  });
  const managedWorkingRoots = resolveTuiSessionManagedWorkingRoots({
    configuredCodeHome: settings.providers.codex.homePath,
  });
  const rolloutRoots = resolveTuiSessionRolloutRoots({
    configuredCodeHome: settings.providers.codex.homePath,
  });
  const rawCatalogs: string[] = [];
  for (const candidatePath of candidateCatalogPaths) {
    const nextCatalog = yield* fileSystem
      .readFileString(candidatePath)
      .pipe(Effect.catchTag("PlatformError", () => Effect.succeed("")));
    if (nextCatalog.trim().length === 0) {
      continue;
    }
    rawCatalogs.push(nextCatalog);
  }
  const rolloutScan = scanRecentTuiSessionRollouts(rolloutRoots, {
    managedWorkingRoots,
  });
  const catalogEntries = mergeTuiSessionCatalogs(rawCatalogs, undefined, {
    managedWorkingRoots,
    syntheticReviewSessionIds: rolloutScan.syntheticReviewSessionIds,
  });
  return mergeTuiSessionEntries([...catalogEntries, ...rolloutScan.entries]);
});

function resolveTuiSessionProjectRoot(entry: ServerTuiSessionCatalogEntry): string {
  return entry.gitProjectRoot ?? entry.cwd;
}

function resolveTuiSessionThreadTitle(entry: ServerTuiSessionCatalogEntry): string {
  const leaf = pathBasename(entry.displayCwd).trim();
  return leaf.length > 0 ? leaf : "TUI session";
}

function resolveEveryCodeModelSelection(input?: {
  readonly defaultModelSelection?: ModelSelection | null;
}): ModelSelection {
  if (input?.defaultModelSelection?.provider === "everyCode") {
    return input.defaultModelSelection;
  }

  return {
    provider: "everyCode",
    model: DEFAULT_MODEL_BY_PROVIDER.everyCode,
  };
}

function isSameProviderSessionStart(
  left: ProviderSession | undefined,
  right: ProviderSession | undefined,
): boolean {
  if (!left || !right) {
    return false;
  }

  return (
    left.threadId === right.threadId &&
    left.provider === right.provider &&
    left.createdAt === right.createdAt
  );
}

function mapTuiSessionTakeoverError(message: string) {
  return (cause: unknown) =>
    new AuthError({
      message,
      status: 500,
      code: "internal_error",
      retryable: true,
      cause,
    });
}

export const serverEnvironmentRouteLayer = HttpRouter.add(
  "GET",
  "/.well-known/t3/environment",
  Effect.gen(function* () {
    const descriptor = yield* Effect.service(ServerEnvironment).pipe(
      Effect.flatMap((serverEnvironment) => serverEnvironment.getDescriptor),
    );
    return HttpServerResponse.jsonUnsafe(descriptor, { status: 200 });
  }),
);

class DecodeOtlpTraceRecordsError extends Data.TaggedError("DecodeOtlpTraceRecordsError")<{
  readonly cause: unknown;
  readonly bodyJson: OtlpTracer.TraceData;
}> {}

export const otlpTracesProxyRouteLayer = HttpRouter.add(
  "POST",
  OTLP_TRACES_PROXY_PATH,
  Effect.gen(function* () {
    yield* requireAuthenticatedRequest;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const config = yield* ServerConfig;
    const otlpTracesUrl = config.otlpTracesUrl;
    const browserTraceCollector = yield* BrowserTraceCollector;
    const httpClient = yield* HttpClient.HttpClient;
    const bodyJson = cast<unknown, OtlpTracer.TraceData>(yield* request.json);

    yield* Effect.try({
      try: () => decodeOtlpTraceRecords(bodyJson),
      catch: (cause) => new DecodeOtlpTraceRecordsError({ cause, bodyJson }),
    }).pipe(
      Effect.flatMap((records) => browserTraceCollector.record(records)),
      Effect.catch((cause) =>
        Effect.logWarning("Failed to decode browser OTLP traces", {
          cause,
          bodyJson,
        }),
      ),
    );

    if (otlpTracesUrl === undefined) {
      return HttpServerResponse.empty({ status: 204 });
    }

    return yield* httpClient
      .post(otlpTracesUrl, {
        body: HttpBody.jsonUnsafe(bodyJson),
      })
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.as(HttpServerResponse.empty({ status: 204 })),
        Effect.tapError((cause) =>
          Effect.logWarning("Failed to export browser OTLP traces", {
            cause,
            otlpTracesUrl,
          }),
        ),
        Effect.catch(() =>
          Effect.succeed(HttpServerResponse.text("Trace export failed.", { status: 502 })),
        ),
      );
  }).pipe(Effect.catchTag("AuthError", respondToAuthError)),
);

export const attachmentsRouteLayer = HttpRouter.add(
  "GET",
  `${ATTACHMENTS_ROUTE_PREFIX}/*`,
  Effect.gen(function* () {
    yield* requireAuthenticatedRequest;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = HttpServerRequest.toURL(request);
    if (Option.isNone(url)) {
      return HttpServerResponse.text("Bad Request", { status: 400 });
    }

    const config = yield* ServerConfig;
    const rawRelativePath = url.value.pathname.slice(ATTACHMENTS_ROUTE_PREFIX.length);
    const normalizedRelativePath = normalizeAttachmentRelativePath(rawRelativePath);
    if (!normalizedRelativePath) {
      return HttpServerResponse.text("Invalid attachment path", { status: 400 });
    }

    const isIdLookup =
      !normalizedRelativePath.includes("/") && !normalizedRelativePath.includes(".");
    const filePath = isIdLookup
      ? resolveAttachmentPathById({
          attachmentsDir: config.attachmentsDir,
          attachmentId: normalizedRelativePath,
        })
      : resolveAttachmentRelativePath({
          attachmentsDir: config.attachmentsDir,
          relativePath: normalizedRelativePath,
        });
    if (!filePath) {
      return HttpServerResponse.text(isIdLookup ? "Not Found" : "Invalid attachment path", {
        status: isIdLookup ? 404 : 400,
      });
    }

    const fileSystem = yield* FileSystem.FileSystem;
    const fileInfo = yield* fileSystem
      .stat(filePath)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    if (!fileInfo || fileInfo.type !== "File") {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }

    return yield* HttpServerResponse.file(filePath, {
      status: 200,
      headers: {
        "Cache-Control": "public, max-age=31536000, immutable",
      },
    }).pipe(
      Effect.catch(() =>
        Effect.succeed(HttpServerResponse.text("Internal Server Error", { status: 500 })),
      ),
    );
  }).pipe(Effect.catchTag("AuthError", respondToAuthError)),
);

export const projectFaviconRouteLayer = HttpRouter.add(
  "GET",
  "/api/project-favicon",
  Effect.gen(function* () {
    yield* requireAuthenticatedRequest;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = HttpServerRequest.toURL(request);
    if (Option.isNone(url)) {
      return HttpServerResponse.text("Bad Request", { status: 400 });
    }

    const projectCwd = url.value.searchParams.get("cwd");
    if (!projectCwd) {
      return HttpServerResponse.text("Missing cwd parameter", { status: 400 });
    }

    const faviconResolver = yield* ProjectFaviconResolver;
    const faviconFilePath = yield* faviconResolver.resolvePath(projectCwd);
    if (!faviconFilePath) {
      return HttpServerResponse.text(FALLBACK_PROJECT_FAVICON_SVG, {
        status: 200,
        contentType: "image/svg+xml",
        headers: {
          "Cache-Control": PROJECT_FAVICON_CACHE_CONTROL,
        },
      });
    }

    return yield* HttpServerResponse.file(faviconFilePath, {
      status: 200,
      headers: {
        "Cache-Control": PROJECT_FAVICON_CACHE_CONTROL,
      },
    }).pipe(
      Effect.catch(() =>
        Effect.succeed(HttpServerResponse.text("Internal Server Error", { status: 500 })),
      ),
    );
  }).pipe(Effect.catchTag("AuthError", respondToAuthError)),
);

export const tuiSessionCatalogRouteLayer = HttpRouter.add(
  "GET",
  "/api/tui-sessions",
  Effect.gen(function* () {
    yield* requireAuthenticatedRequest;
    return HttpServerResponse.jsonUnsafe(yield* loadTuiSessionCatalogEntries, { status: 200 });
  }).pipe(Effect.catchTag("AuthError", respondToAuthError)),
);

export const tuiSessionTakeoverRouteLayer = HttpRouter.add(
  "POST",
  "/api/tui-sessions/takeover",
  Effect.gen(function* () {
    yield* requireOwnerAuthenticatedRequest;
    const orchestrationEngine = yield* OrchestrationEngineService;
    const providerService = yield* ProviderService;
    const everyCodeAdapter = yield* EveryCodeAdapter;
    const payload = yield* HttpServerRequest.schemaBodyJson(ServerTuiSessionTakeoverInput).pipe(
      Effect.mapError(
        (cause) =>
          new AuthError({
            message: "Invalid TUI session takeover payload.",
            status: 400,
            code: "invalid_payload",
            retryable: false,
            cause,
          }),
      ),
    );
    const sessionEntry = (yield* loadTuiSessionCatalogEntries).find(
      (entry) => entry.sessionId === payload.sessionId,
    );
    if (!sessionEntry) {
      return yield* new AuthError({
        message: `TUI session '${payload.sessionId}' was not found.`,
        status: 400,
        code: "invalid_payload",
        retryable: false,
      });
    }

    const readModel = yield* orchestrationEngine.getReadModel();
    const projectRoot = resolveTuiSessionProjectRoot(sessionEntry);
    const existingProject =
      readModel.projects.find((project) => project.workspaceRoot === projectRoot) ??
      readModel.projects.find((project) => project.workspaceRoot === sessionEntry.cwd);
    const existingThread = readModel.threads.find(
      (thread) =>
        readEveryCodeConversationIdFromResumeCommand(
          thread.session?.ownership?.tuiResumeCommand,
        ) === sessionEntry.sessionId,
    );
    const projectId = existingProject?.id ?? ProjectId.make(crypto.randomUUID());
    const threadId = existingThread?.id ?? ThreadId.make(crypto.randomUUID());
    const modelSelection = resolveEveryCodeModelSelection({
      defaultModelSelection: existingProject?.defaultModelSelection ?? null,
    });
    const runtimeMode = existingThread?.runtimeMode ?? DEFAULT_RUNTIME_MODE;
    const interactionMode = existingThread?.interactionMode ?? DEFAULT_PROVIDER_INTERACTION_MODE;
    const activeSession = (yield* providerService.listSessions()).find(
      (session) => session.threadId === threadId,
    );
    const shouldCreateThread = !existingThread;
    const shouldCreateProject = !existingProject;
    const threadWorktreePath = sessionEntry.cwd !== projectRoot ? sessionEntry.cwd : null;
    const createdAt = new Date().toISOString();
    let startedSession: ProviderSession | undefined;

    const response = yield* Effect.gen(function* () {
      const session =
        activeSession ??
        (yield* providerService
          .startSession(threadId, {
            provider: "everyCode",
            threadId,
            cwd: sessionEntry.cwd,
            modelSelection,
            resumeCursor: {
              conversationId: sessionEntry.sessionId,
              ...(sessionEntry.rolloutPath ? { rolloutPath: sessionEntry.rolloutPath } : {}),
            },
            runtimeMode,
          })
          .pipe(
            Effect.map((session) => {
              startedSession = session;
              return session;
            }),
            Effect.mapError(
              (error) =>
                new AuthError({
                  message: error.message,
                  status: 500,
                  code: "internal_error",
                  retryable: true,
                  cause: error,
                }),
            ),
          ));

      if (shouldCreateProject) {
        yield* orchestrationEngine
          .dispatch({
            type: "project.create",
            commandId: CommandId.make(crypto.randomUUID()),
            projectId,
            title: pathBasename(projectRoot).trim() || "project",
            workspaceRoot: projectRoot,
            defaultModelSelection: modelSelection,
            createdAt,
          })
          .pipe(
            Effect.mapError(mapTuiSessionTakeoverError("Failed to create TUI takeover project.")),
          );
      }

      if (shouldCreateThread) {
        yield* orchestrationEngine
          .dispatch({
            type: "thread.create",
            commandId: CommandId.make(crypto.randomUUID()),
            threadId,
            projectId,
            title: resolveTuiSessionThreadTitle(sessionEntry),
            modelSelection,
            runtimeMode,
            interactionMode,
            branch: sessionEntry.gitBranch ?? null,
            worktreePath: threadWorktreePath,
            createdAt,
          })
          .pipe(
            Effect.mapError(mapTuiSessionTakeoverError("Failed to create TUI takeover thread.")),
          );
      } else {
        const shouldUpdateBranch =
          (existingThread?.branch ?? null) !== (sessionEntry.gitBranch ?? null);
        const shouldUpdateWorktreePath =
          (existingThread?.worktreePath ?? null) !== threadWorktreePath;
        if (shouldUpdateBranch || shouldUpdateWorktreePath) {
          yield* orchestrationEngine
            .dispatch({
              type: "thread.meta.update",
              commandId: CommandId.make(crypto.randomUUID()),
              threadId,
              ...(shouldUpdateBranch ? { branch: sessionEntry.gitBranch ?? null } : {}),
              ...(shouldUpdateWorktreePath ? { worktreePath: threadWorktreePath } : {}),
            })
            .pipe(
              Effect.mapError(mapTuiSessionTakeoverError("Failed to update TUI takeover thread.")),
            );
        }
        if (existingThread.archivedAt !== null) {
          yield* orchestrationEngine
            .dispatch({
              type: "thread.unarchive",
              commandId: CommandId.make(crypto.randomUUID()),
              threadId,
            })
            .pipe(Effect.mapError(mapTuiSessionTakeoverError("Failed to unarchive TUI thread.")));
        }
      }

      yield* orchestrationEngine
        .dispatch({
          type: "thread.session.set",
          commandId: CommandId.make(crypto.randomUUID()),
          threadId,
          session: createOrchestrationThreadSessionFromProviderSession({
            threadId,
            session,
            runtimeMode,
            ...(existingThread?.session?.ownership
              ? { previousOwnership: existingThread.session.ownership }
              : {}),
          }),
          createdAt,
        })
        .pipe(
          Effect.mapError(mapTuiSessionTakeoverError("Failed to bind the resumed TUI session.")),
        );

      yield* everyCodeAdapter
        .setThreadOwnership({
          threadId,
          conversationId: sessionEntry.sessionId,
          owner: "web",
          cwd: sessionEntry.cwd,
        })
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("failed to synchronize native TUI ownership during web takeover", {
              threadId,
              conversationId: sessionEntry.sessionId,
              detail: error.message,
            }),
          ),
        );

      return HttpServerResponse.jsonUnsafe(
        {
          threadId,
          projectId,
        } satisfies ServerTuiSessionTakeoverResult,
        { status: 200 },
      );
    }).pipe(
      Effect.catch((error) =>
        startedSession
          ? providerService.listSessions().pipe(
              Effect.map((sessions) => sessions.find((entry) => entry.threadId === threadId)),
              Effect.flatMap((currentSession) =>
                isSameProviderSessionStart(startedSession, currentSession)
                  ? providerService.stopSession({ threadId }).pipe(
                      Effect.catch((stopError) =>
                        Effect.logWarning(
                          "failed to roll back Every Code session after takeover failure",
                          {
                            threadId,
                            conversationId: sessionEntry.sessionId,
                            detail: stopError.message,
                          },
                        ),
                      ),
                    )
                  : Effect.void,
              ),
              Effect.flatMap(() => Effect.fail(error)),
            )
          : Effect.fail(error),
      ),
    );
    return response;
  }).pipe(Effect.catchTag("AuthError", respondToAuthError)),
);

export const staticAndDevRouteLayer = HttpRouter.add(
  "GET",
  "*",
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = HttpServerRequest.toURL(request);

    if (Option.isNone(url)) {
      return HttpServerResponse.text("Bad Request", { status: 400 });
    }

    const config = yield* ServerConfig;
    if (config.devUrl && isLoopbackHostname(url.value.hostname)) {
      return HttpServerResponse.redirect(resolveDevRedirectUrl(config.devUrl, url.value), {
        status: 302,
      });
    }

    const staticDir = config.staticDir ?? (config.devUrl ? yield* resolveStaticDir() : undefined);
    if (!staticDir) {
      return HttpServerResponse.text("No static directory configured and no dev URL set.", {
        status: 503,
      });
    }

    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const staticRoot = path.resolve(staticDir);
    const staticRequestPath = url.value.pathname === "/" ? "/index.html" : url.value.pathname;
    const rawStaticRelativePath = staticRequestPath.replace(/^[/\\]+/, "");
    const hasRawLeadingParentSegment = rawStaticRelativePath.startsWith("..");
    const staticRelativePath = path.normalize(rawStaticRelativePath).replace(/^[/\\]+/, "");
    const hasPathTraversalSegment = staticRelativePath.startsWith("..");
    if (
      staticRelativePath.length === 0 ||
      hasRawLeadingParentSegment ||
      hasPathTraversalSegment ||
      staticRelativePath.includes("\0")
    ) {
      return HttpServerResponse.text("Invalid static file path", { status: 400 });
    }

    const isWithinStaticRoot = (candidate: string) =>
      candidate === staticRoot ||
      candidate.startsWith(staticRoot.endsWith(path.sep) ? staticRoot : `${staticRoot}${path.sep}`);

    let filePath = path.resolve(staticRoot, staticRelativePath);
    if (!isWithinStaticRoot(filePath)) {
      return HttpServerResponse.text("Invalid static file path", { status: 400 });
    }

    const ext = path.extname(filePath);
    if (!ext) {
      filePath = path.resolve(filePath, "index.html");
      if (!isWithinStaticRoot(filePath)) {
        return HttpServerResponse.text("Invalid static file path", { status: 400 });
      }
    }

    const fileInfo = yield* fileSystem
      .stat(filePath)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    if (!fileInfo || fileInfo.type !== "File") {
      const indexPath = path.resolve(staticRoot, "index.html");
      const indexData = yield* fileSystem
        .readFile(indexPath)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      if (!indexData) {
        return HttpServerResponse.text("Not Found", { status: 404 });
      }
      return HttpServerResponse.uint8Array(indexData, {
        status: 200,
        contentType: "text/html; charset=utf-8",
      });
    }

    const contentType = Mime.getType(filePath) ?? "application/octet-stream";
    const data = yield* fileSystem
      .readFile(filePath)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    if (!data) {
      return HttpServerResponse.text("Internal Server Error", { status: 500 });
    }

    return HttpServerResponse.uint8Array(data, {
      status: 200,
      contentType,
    });
  }),
);
