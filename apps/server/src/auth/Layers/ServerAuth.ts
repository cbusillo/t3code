import {
  type AuthBearerBootstrapResult,
  type AuthClientSession,
  type AuthBootstrapResult,
  type AuthPairingCredentialResult,
  type AuthSessionState,
  type AuthWebSocketTokenResult,
} from "@t3tools/contracts";
import { DateTime, Effect, Layer, Option, Result } from "effect";
import * as HttpServerRequest from "effect/unstable/http/HttpServerRequest";

import { ServerConfig } from "../../config.ts";
import { AuthControlPlane } from "../Services/AuthControlPlane.ts";
import { ServerAuthPolicyLive } from "./ServerAuthPolicy.ts";
import { BootstrapCredentialService } from "../Services/BootstrapCredentialService.ts";
import { BootstrapCredentialError } from "../Services/BootstrapCredentialService.ts";
import { ServerAuthPolicy } from "../Services/ServerAuthPolicy.ts";
import {
  ServerAuth,
  type AuthenticatedSession,
  AuthError,
  type ServerAuthShape,
} from "../Services/ServerAuth.ts";
import {
  SessionCredentialError,
  SessionCredentialService,
} from "../Services/SessionCredentialService.ts";
import { AuthControlPlaneLive, AuthCoreLive } from "./AuthControlPlane.ts";
import { resolveLegacySessionCookieNames } from "../utils.ts";

type BootstrapExchangeResult = {
  readonly response: AuthBootstrapResult;
  readonly sessionToken: string;
};

const AUTHORIZATION_PREFIX = "Bearer ";
const WEBSOCKET_TOKEN_QUERY_PARAM = "wsToken";
const SESSION_COOKIE_CLEARABLE_ERROR_CODES = new Set([
  "invalid_session",
  "expired_session",
  "revoked_session",
]);

export function toBootstrapExchangeAuthError(cause: BootstrapCredentialError): AuthError {
  if (cause.status === 500) {
    return new AuthError({
      message: "Failed to validate bootstrap credential.",
      status: 500,
      code: cause.code ?? "internal_error",
      retryable: true,
      cause,
    });
  }

  return new AuthError({
    message:
      cause.code === "expired_bootstrap_credential"
        ? "Bootstrap credential expired."
        : cause.code === "unavailable_bootstrap_credential"
          ? "Bootstrap credential is no longer available."
          : "Invalid bootstrap credential.",
    status: 401,
    code: cause.code ?? "invalid_bootstrap_credential",
    retryable: false,
    cause,
  });
}

function parseBearerToken(request: HttpServerRequest.HttpServerRequest): string | null {
  const header = request.headers["authorization"];
  if (typeof header !== "string" || !header.startsWith(AUTHORIZATION_PREFIX)) {
    return null;
  }
  const token = header.slice(AUTHORIZATION_PREFIX.length).trim();
  return token.length > 0 ? token : null;
}

export const makeServerAuth = Effect.gen(function* () {
  const config = yield* ServerConfig;
  const policy = yield* ServerAuthPolicy;
  const bootstrapCredentials = yield* BootstrapCredentialService;
  const authControlPlane = yield* AuthControlPlane;
  const sessions = yield* SessionCredentialService;
  const descriptor = yield* policy.getDescriptor();
  const legacySessionCookieNames = resolveLegacySessionCookieNames({ port: config.port });

  const authenticateToken = (token: string): Effect.Effect<AuthenticatedSession, AuthError> =>
    sessions.verify(token).pipe(
      Effect.tapError((cause: SessionCredentialError) =>
        Effect.logWarning("Rejected authenticated session credential.").pipe(
          Effect.annotateLogs({
            reason: cause.message,
          }),
        ),
      ),
      Effect.map((session) => ({
        sessionId: session.sessionId,
        token: session.token,
        subject: session.subject,
        method: session.method,
        role: session.role,
        ...(session.expiresAt ? { expiresAt: session.expiresAt } : {}),
      })),
      Effect.mapError(
        (cause) =>
          new AuthError({
            message: "Unauthorized request.",
            status: 401,
            code: cause.code ?? "invalid_session",
            retryable: false,
            cause,
          }),
      ),
    );

  const getPresentSessionCookieNames = (
    request: HttpServerRequest.HttpServerRequest,
  ): ReadonlyArray<string> => {
    const cookieNames = new Set<string>();
    for (const cookieName of [sessions.cookieName, ...legacySessionCookieNames]) {
      const cookieValue = request.cookies[cookieName];
      if (typeof cookieValue === "string") {
        cookieNames.add(cookieName);
      }
    }
    return Array.from(cookieNames);
  };

  const getSessionCookieCredentials = (
    request: HttpServerRequest.HttpServerRequest,
  ): ReadonlyArray<string> => {
    const credentials: string[] = [];
    for (const cookieName of [sessions.cookieName, ...legacySessionCookieNames]) {
      const cookieValue = request.cookies[cookieName];
      if (typeof cookieValue === "string" && cookieValue.length > 0) {
        credentials.push(cookieValue);
      }
    }
    return credentials;
  };

  const attachSessionCookieClears = (
    error: AuthError,
    sessionCookieNamesToClear: ReadonlyArray<string>,
  ) => {
    if (
      error.status !== 401 ||
      sessionCookieNamesToClear.length === 0 ||
      !error.code ||
      !SESSION_COOKIE_CLEARABLE_ERROR_CODES.has(error.code)
    ) {
      return error;
    }

    return new AuthError({
      message: error.message,
      status: error.status,
      ...(error.code ? { code: error.code } : {}),
      ...(typeof error.retryable === "boolean" ? { retryable: error.retryable } : {}),
      ...(error.cause !== undefined ? { cause: error.cause } : {}),
      sessionCookieNamesToClear,
    });
  };

  const authenticateRequest = (request: HttpServerRequest.HttpServerRequest) => {
    const presentSessionCookieNames = getPresentSessionCookieNames(request);
    const cookieTokens = getSessionCookieCredentials(request);
    const bearerToken = parseBearerToken(request);
    if (cookieTokens.length === 0 && !bearerToken) {
      return Effect.fail(
        new AuthError({
          message:
            presentSessionCookieNames.length > 0
              ? "Unauthorized request."
              : "Authentication required.",
          status: 401,
          code:
            presentSessionCookieNames.length > 0 ? "invalid_session" : "authentication_required",
          retryable: false,
          ...(presentSessionCookieNames.length > 0
            ? { sessionCookieNamesToClear: presentSessionCookieNames }
            : {}),
        }),
      );
    }

    if (cookieTokens.length > 0) {
      return Effect.gen(function* () {
        let lastClearableError: AuthError | null = null;

        for (const cookieToken of cookieTokens) {
          const result = yield* Effect.result(authenticateToken(cookieToken));
          if (Result.isSuccess(result)) {
            return result.success;
          }

          const error = result.failure;

          if (
            error.status === 401 &&
            error.code &&
            SESSION_COOKIE_CLEARABLE_ERROR_CODES.has(error.code)
          ) {
            lastClearableError = error;
            continue;
          }

          return yield* error;
        }

        if (lastClearableError) {
          if (bearerToken) {
            return yield* authenticateToken(bearerToken).pipe(
              Effect.mapError((error) =>
                attachSessionCookieClears(error, presentSessionCookieNames),
              ),
            );
          }

          return yield* attachSessionCookieClears(lastClearableError, presentSessionCookieNames);
        }

        return yield* new AuthError({
          message: "Unauthorized request.",
          status: 401,
          code: "invalid_session",
          retryable: false,
        });
      });
    }

    if (!bearerToken) {
      return Effect.fail(
        new AuthError({
          message: "Authentication required.",
          status: 401,
          code: "authentication_required",
          retryable: false,
        }),
      );
    }

    return authenticateToken(bearerToken).pipe(
      Effect.mapError((error) => attachSessionCookieClears(error, presentSessionCookieNames)),
    );
  };

  const getSessionState: ServerAuthShape["getSessionState"] = (request) =>
    authenticateRequest(request).pipe(
      Effect.map(
        (session) =>
          ({
            authenticated: true,
            auth: descriptor,
            role: session.role,
            sessionMethod: session.method,
            ...(session.expiresAt ? { expiresAt: DateTime.toUtc(session.expiresAt) } : {}),
          }) satisfies AuthSessionState,
      ),
      Effect.catchTag("AuthError", () =>
        Effect.succeed({
          authenticated: false,
          auth: descriptor,
        } satisfies AuthSessionState),
      ),
    );

  const exchangeBootstrapCredential: ServerAuthShape["exchangeBootstrapCredential"] = (
    credential,
    requestMetadata,
  ) =>
    bootstrapCredentials.consume(credential).pipe(
      Effect.mapError(toBootstrapExchangeAuthError),
      Effect.flatMap((grant) =>
        sessions
          .issue({
            method: "browser-session-cookie",
            subject: grant.subject,
            role: grant.role,
            client: {
              ...requestMetadata,
              ...(grant.label ? { label: grant.label } : {}),
            },
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new AuthError({
                  message: "Failed to issue authenticated session.",
                  code: "internal_error",
                  retryable: true,
                  cause,
                }),
            ),
          ),
      ),
      Effect.map(
        (session) =>
          ({
            response: {
              authenticated: true,
              role: session.role,
              sessionMethod: session.method,
              expiresAt: DateTime.toUtc(session.expiresAt),
            } satisfies AuthBootstrapResult,
            sessionToken: session.token,
          }) satisfies BootstrapExchangeResult,
      ),
    );

  const exchangeBootstrapCredentialForBearerSession: ServerAuthShape["exchangeBootstrapCredentialForBearerSession"] =
    (credential, requestMetadata) =>
      bootstrapCredentials.consume(credential).pipe(
        Effect.mapError(toBootstrapExchangeAuthError),
        Effect.flatMap((grant) =>
          sessions
            .issue({
              method: "bearer-session-token",
              subject: grant.subject,
              role: grant.role,
              client: {
                ...requestMetadata,
                ...(grant.label ? { label: grant.label } : {}),
              },
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new AuthError({
                    message: "Failed to issue authenticated session.",
                    code: "internal_error",
                    retryable: true,
                    cause,
                  }),
              ),
            ),
        ),
        Effect.map(
          (session) =>
            ({
              authenticated: true,
              role: session.role,
              sessionMethod: "bearer-session-token",
              expiresAt: DateTime.toUtc(session.expiresAt),
              sessionToken: session.token,
            }) satisfies AuthBearerBootstrapResult,
        ),
      );

  const issuePairingCredential: ServerAuthShape["issuePairingCredential"] = (input) =>
    authControlPlane
      .createPairingLink({
        role: input?.role ?? "client",
        subject: input?.role === "owner" ? "owner-bootstrap" : "one-time-token",
        ...(input?.label ? { label: input.label } : {}),
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new AuthError({
              message: "Failed to issue pairing credential.",
              code: "internal_error",
              retryable: true,
              cause,
            }),
        ),
        Effect.map(
          (issued) =>
            ({
              id: issued.id,
              credential: issued.credential,
              ...(issued.label ? { label: issued.label } : {}),
              expiresAt: issued.expiresAt,
            }) satisfies AuthPairingCredentialResult,
        ),
      );

  const listPairingLinks: ServerAuthShape["listPairingLinks"] = () =>
    authControlPlane
      .listPairingLinks({
        role: "client",
        excludeSubjects: ["owner-bootstrap"],
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new AuthError({
              message: "Failed to load pairing links.",
              code: "internal_error",
              retryable: true,
              cause,
            }),
        ),
      );

  const revokePairingLink: ServerAuthShape["revokePairingLink"] = (id) =>
    authControlPlane.revokePairingLink(id).pipe(
      Effect.mapError(
        (cause) =>
          new AuthError({
            message: "Failed to revoke pairing link.",
            code: "internal_error",
            retryable: true,
            cause,
          }),
      ),
    );

  const listClientSessions: ServerAuthShape["listClientSessions"] = (currentSessionId) =>
    authControlPlane.listSessions().pipe(
      Effect.mapError(
        (cause) =>
          new AuthError({
            message: "Failed to load paired clients.",
            code: "internal_error",
            retryable: true,
            cause,
          }),
      ),
      Effect.map((clientSessions) =>
        clientSessions.map(
          (clientSession): AuthClientSession => ({
            ...clientSession,
            current: clientSession.sessionId === currentSessionId,
          }),
        ),
      ),
    );

  const revokeClientSession: ServerAuthShape["revokeClientSession"] = (
    currentSessionId,
    targetSessionId,
  ) =>
    Effect.gen(function* () {
      if (currentSessionId === targetSessionId) {
        return yield* new AuthError({
          message: "Use revoke other clients to keep the current owner session active.",
          status: 403,
          code: "forbidden",
          retryable: false,
        });
      }
      return yield* authControlPlane.revokeSession(targetSessionId).pipe(
        Effect.mapError(
          (cause) =>
            new AuthError({
              message: "Failed to revoke client session.",
              code: "internal_error",
              retryable: true,
              cause,
            }),
        ),
      );
    });

  const revokeOtherClientSessions: ServerAuthShape["revokeOtherClientSessions"] = (
    currentSessionId,
  ) =>
    authControlPlane.revokeOtherSessionsExcept(currentSessionId).pipe(
      Effect.mapError(
        (cause) =>
          new AuthError({
            message: "Failed to revoke other client sessions.",
            code: "internal_error",
            retryable: true,
            cause,
          }),
      ),
    );

  const issueStartupPairingUrl: ServerAuthShape["issueStartupPairingUrl"] = (baseUrl) =>
    issuePairingCredential({ role: "owner" }).pipe(
      Effect.map((issued) => {
        const url = new URL(baseUrl);
        url.pathname = "/pair";
        url.searchParams.delete("token");
        url.hash = new URLSearchParams([["token", issued.credential]]).toString();
        return url.toString();
      }),
    );

  const issueWebSocketToken: ServerAuthShape["issueWebSocketToken"] = (session) =>
    sessions.issueWebSocketToken(session.sessionId).pipe(
      Effect.mapError(
        (cause) =>
          new AuthError({
            message: "Failed to issue websocket token.",
            code: "internal_error",
            retryable: true,
            cause,
          }),
      ),
      Effect.map(
        (issued) =>
          ({
            token: issued.token,
            expiresAt: DateTime.toUtc(issued.expiresAt),
          }) satisfies AuthWebSocketTokenResult,
      ),
    );

  const authenticateWebSocketUpgrade: ServerAuthShape["authenticateWebSocketUpgrade"] = (request) =>
    Effect.gen(function* () {
      const requestUrl = HttpServerRequest.toURL(request);
      if (Option.isSome(requestUrl)) {
        const websocketToken = requestUrl.value.searchParams.get(WEBSOCKET_TOKEN_QUERY_PARAM);
        if (websocketToken && websocketToken.trim().length > 0) {
          return yield* sessions.verifyWebSocketToken(websocketToken).pipe(
            Effect.map((session) => ({
              sessionId: session.sessionId,
              token: session.token,
              subject: session.subject,
              method: session.method,
              role: session.role,
              ...(session.expiresAt ? { expiresAt: session.expiresAt } : {}),
            })),
            Effect.mapError(
              (cause) =>
                new AuthError({
                  message: "Unauthorized request.",
                  status: 401,
                  code: cause.code ?? "invalid_session",
                  retryable: false,
                  cause,
                }),
            ),
          );
        }
      }

      return yield* authenticateRequest(request);
    });

  return {
    getDescriptor: () => Effect.succeed(descriptor),
    getSessionState,
    exchangeBootstrapCredential,
    exchangeBootstrapCredentialForBearerSession,
    issuePairingCredential,
    listPairingLinks,
    revokePairingLink,
    listClientSessions,
    revokeClientSession,
    revokeOtherClientSessions,
    authenticateHttpRequest: authenticateRequest,
    authenticateWebSocketUpgrade,
    issueWebSocketToken,
    issueStartupPairingUrl,
  } satisfies ServerAuthShape;
});

export const ServerAuthLive = Layer.effect(ServerAuth, makeServerAuth).pipe(
  Layer.provideMerge(AuthControlPlaneLive),
  Layer.provideMerge(AuthCoreLive),
  Layer.provideMerge(ServerAuthPolicyLive),
);
