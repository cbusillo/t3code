import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { Effect, Layer, Stream } from "effect";

import type { ServerConfigShape } from "../../config.ts";
import { ServerConfig } from "../../config.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import { BootstrapCredentialError } from "../Services/BootstrapCredentialService.ts";
import { AuthControlPlane } from "../Services/AuthControlPlane.ts";
import { BootstrapCredentialService } from "../Services/BootstrapCredentialService.ts";
import { ServerAuth, type ServerAuthShape } from "../Services/ServerAuth.ts";
import {
  SessionCredentialError,
  SessionCredentialService,
  type SessionCredentialServiceShape,
} from "../Services/SessionCredentialService.ts";
import { ServerAuthPolicy } from "../Services/ServerAuthPolicy.ts";
import { makeServerAuth, ServerAuthLive, toBootstrapExchangeAuthError } from "./ServerAuth.ts";
import { ServerSecretStoreLive } from "./ServerSecretStore.ts";
import { resolveLegacySessionCookieNames } from "../utils.ts";

const makeServerConfigLayer = (overrides?: Partial<ServerConfigShape>) =>
  Layer.effect(
    ServerConfig,
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      return {
        ...config,
        ...overrides,
      } satisfies ServerConfigShape;
    }),
  ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-auth-server-test-" })));

const makeServerAuthLayer = (overrides?: Partial<ServerConfigShape>) =>
  ServerAuthLive.pipe(
    Layer.provide(SqlitePersistenceMemory),
    Layer.provide(ServerSecretStoreLive),
    Layer.provide(makeServerConfigLayer(overrides)),
  );

const makeCookieRequest = (
  cookieName: string,
  sessionToken: string,
): Parameters<ServerAuthShape["authenticateHttpRequest"]>[0] =>
  ({
    cookies: {
      [cookieName]: sessionToken,
    },
    headers: {},
  }) as unknown as Parameters<ServerAuthShape["authenticateHttpRequest"]>[0];

const makeRequestWithCookies = (
  cookies: Record<string, string>,
): Parameters<ServerAuthShape["authenticateHttpRequest"]>[0] =>
  ({
    cookies,
    headers: {},
  }) as unknown as Parameters<ServerAuthShape["authenticateHttpRequest"]>[0];

const makeRequestWithCookiesAndAuthorization = (
  cookies: Record<string, string>,
  authorization: string,
): Parameters<ServerAuthShape["authenticateHttpRequest"]>[0] =>
  ({
    cookies,
    headers: {
      authorization,
    },
  }) as unknown as Parameters<ServerAuthShape["authenticateHttpRequest"]>[0];

const requestMetadata = {
  deviceType: "desktop" as const,
  os: "macOS",
  browser: "Chrome",
  ipAddress: "192.168.1.23",
};

const authDescriptor = {
  policy: "desktop-managed-local" as const,
  bootstrapMethods: ["desktop-bootstrap"] as const,
  sessionMethods: ["browser-session-cookie", "bearer-session-token"] as const,
  sessionCookieName: "t3_session_test",
};

const makeServerAuthLayerWithSessionService = (sessionService: SessionCredentialServiceShape) =>
  Layer.effect(ServerAuth, makeServerAuth).pipe(
    Layer.provide(makeServerConfigLayer()),
    Layer.provide(
      Layer.succeed(ServerAuthPolicy, {
        getDescriptor: () => Effect.succeed(authDescriptor),
      }),
    ),
    Layer.provide(
      Layer.succeed(BootstrapCredentialService, {
        issueOneTimeToken: () => Effect.die("unused in test"),
        listActive: () => Effect.die("unused in test"),
        streamChanges: Stream.empty,
        revoke: () => Effect.die("unused in test"),
        consume: () => Effect.die("unused in test"),
      }),
    ),
    Layer.provide(
      Layer.succeed(AuthControlPlane, {
        createPairingLink: () => Effect.die("unused in test"),
        listPairingLinks: () => Effect.die("unused in test"),
        revokePairingLink: () => Effect.die("unused in test"),
        issueSession: () => Effect.die("unused in test"),
        listSessions: () => Effect.die("unused in test"),
        revokeSession: () => Effect.die("unused in test"),
        revokeOtherSessionsExcept: () => Effect.die("unused in test"),
      }),
    ),
    Layer.provide(Layer.succeed(SessionCredentialService, sessionService)),
  );

it.layer(NodeServices.layer)("ServerAuthLive", (it) => {
  it.effect("maps invalid bootstrap credential failures to 401", () =>
    Effect.sync(() => {
      const error = toBootstrapExchangeAuthError(
        new BootstrapCredentialError({
          message: "Unknown bootstrap credential.",
          status: 401,
        }),
      );

      expect(error.status).toBe(401);
      expect(error.message).toBe("Invalid bootstrap credential.");
    }),
  );

  it.effect("maps unexpected bootstrap failures to 500", () =>
    Effect.sync(() => {
      const error = toBootstrapExchangeAuthError(
        new BootstrapCredentialError({
          message: "Failed to consume bootstrap credential.",
          status: 500,
          cause: new Error("sqlite is unavailable"),
        }),
      );

      expect(error.status).toBe(500);
      expect(error.message).toBe("Failed to validate bootstrap credential.");
    }),
  );

  it.effect("issues client pairing credentials by default", () =>
    Effect.gen(function* () {
      const serverAuth = yield* ServerAuth;
      const sessions = yield* SessionCredentialService;

      const pairingCredential = yield* serverAuth.issuePairingCredential();
      const exchanged = yield* serverAuth.exchangeBootstrapCredential(
        pairingCredential.credential,
        requestMetadata,
      );
      const verified = yield* serverAuth.authenticateHttpRequest(
        makeCookieRequest(sessions.cookieName, exchanged.sessionToken),
      );

      expect(verified.sessionId.length).toBeGreaterThan(0);
      expect(verified.role).toBe("client");
      expect(verified.subject).toBe("one-time-token");
    }).pipe(Effect.provide(makeServerAuthLayer())),
  );

  it.effect("issues startup pairing URLs that bootstrap owner sessions", () =>
    Effect.gen(function* () {
      const serverAuth = yield* ServerAuth;
      const sessions = yield* SessionCredentialService;

      const pairingUrl = yield* serverAuth.issueStartupPairingUrl("http://127.0.0.1:3773");
      const token = new URLSearchParams(new URL(pairingUrl).hash.slice(1)).get("token");
      const listedPairingLinks = yield* serverAuth.listPairingLinks();
      expect(token).toBeTruthy();
      expect(
        listedPairingLinks.some((pairingLink) => pairingLink.subject === "owner-bootstrap"),
      ).toBe(false);

      const exchanged = yield* serverAuth.exchangeBootstrapCredential(token ?? "", requestMetadata);
      const verified = yield* serverAuth.authenticateHttpRequest(
        makeCookieRequest(sessions.cookieName, exchanged.sessionToken),
      );

      expect(verified.role).toBe("owner");
      expect(verified.subject).toBe("owner-bootstrap");
    }).pipe(Effect.provide(makeServerAuthLayer())),
  );

  it.effect("lists pairing links and revokes other client sessions while keeping the owner", () =>
    Effect.gen(function* () {
      const serverAuth = yield* ServerAuth;
      const sessions = yield* SessionCredentialService;

      const ownerExchange = yield* serverAuth.exchangeBootstrapCredential(
        "desktop-bootstrap-token",
        requestMetadata,
      );
      const ownerSession = yield* serverAuth.authenticateHttpRequest(
        makeCookieRequest(sessions.cookieName, ownerExchange.sessionToken),
      );
      const pairingCredential = yield* serverAuth.issuePairingCredential({
        label: "Julius iPhone",
      });
      const listedPairingLinks = yield* serverAuth.listPairingLinks();
      const clientExchange = yield* serverAuth.exchangeBootstrapCredential(
        pairingCredential.credential,
        {
          ...requestMetadata,
          deviceType: "mobile",
          os: "iOS",
          browser: "Safari",
          ipAddress: "192.168.1.88",
        },
      );
      const clientSession = yield* serverAuth.authenticateHttpRequest(
        makeCookieRequest(sessions.cookieName, clientExchange.sessionToken),
      );
      const clientsBeforeRevoke = yield* serverAuth.listClientSessions(ownerSession.sessionId);
      const revokedCount = yield* serverAuth.revokeOtherClientSessions(ownerSession.sessionId);
      const clientsAfterRevoke = yield* serverAuth.listClientSessions(ownerSession.sessionId);

      expect(listedPairingLinks.map((entry) => entry.id)).toContain(pairingCredential.id);
      expect(listedPairingLinks.find((entry) => entry.id === pairingCredential.id)?.label).toBe(
        "Julius iPhone",
      );
      expect(clientsBeforeRevoke).toHaveLength(2);
      expect(
        clientsBeforeRevoke.find((entry) => entry.sessionId === ownerSession.sessionId)?.current,
      ).toBe(true);
      expect(
        clientsBeforeRevoke.find((entry) => entry.sessionId === clientSession.sessionId)?.current,
      ).toBe(false);
      expect(
        clientsBeforeRevoke.find((entry) => entry.sessionId === clientSession.sessionId)?.client
          .label,
      ).toBe("Julius iPhone");
      expect(
        clientsBeforeRevoke.find((entry) => entry.sessionId === clientSession.sessionId)?.client
          .deviceType,
      ).toBe("mobile");
      expect(revokedCount).toBe(1);
      expect(clientsAfterRevoke).toHaveLength(1);
      expect(clientsAfterRevoke[0]?.sessionId).toBe(ownerSession.sessionId);
    }).pipe(
      Effect.provide(
        makeServerAuthLayer({
          desktopBootstrapToken: "desktop-bootstrap-token",
        }),
      ),
    ),
  );

  it.effect(
    "classifies empty session cookies as invalid sessions and marks them for clearing",
    () =>
      Effect.gen(function* () {
        const serverAuth = yield* ServerAuth;
        const sessions = yield* SessionCredentialService;

        const error = yield* Effect.flip(
          serverAuth.authenticateHttpRequest(makeCookieRequest(sessions.cookieName, "")),
        );

        expect(error.code).toBe("invalid_session");
        expect(error.sessionCookieNamesToClear).toEqual([sessions.cookieName]);
      }).pipe(Effect.provide(makeServerAuthLayer())),
  );

  it.effect("authenticates valid legacy session cookies during migration", () =>
    Effect.gen(function* () {
      const serverAuth = yield* ServerAuth;
      const sessions = yield* SessionCredentialService;
      const legacyMigrationPort = 4100;

      const pairingCredential = yield* serverAuth.issuePairingCredential();
      const exchanged = yield* serverAuth.exchangeBootstrapCredential(
        pairingCredential.credential,
        requestMetadata,
      );
      const legacyCookieName = resolveLegacySessionCookieNames({ port: legacyMigrationPort })[0]!;
      const verified = yield* serverAuth.authenticateHttpRequest(
        makeCookieRequest(legacyCookieName, exchanged.sessionToken),
      );

      expect(legacyCookieName).not.toBe(sessions.cookieName);
      expect(verified.sessionId.length).toBeGreaterThan(0);
      expect(verified.role).toBe("client");
      expect(verified.subject).toBe("one-time-token");
    }).pipe(Effect.provide(makeServerAuthLayer({ port: 4100 }))),
  );

  it.effect("tries all legacy session cookies before rejecting migration auth", () =>
    Effect.gen(function* () {
      const serverAuth = yield* ServerAuth;
      const legacyMigrationPort = 4100;
      const legacyCookieNames = resolveLegacySessionCookieNames({ port: legacyMigrationPort });

      const pairingCredential = yield* serverAuth.issuePairingCredential();
      const exchanged = yield* serverAuth.exchangeBootstrapCredential(
        pairingCredential.credential,
        requestMetadata,
      );
      const verified = yield* serverAuth.authenticateHttpRequest(
        makeRequestWithCookies({
          [legacyCookieNames[0]!]: "stale-session-token",
          [legacyCookieNames[1]!]: exchanged.sessionToken,
        }),
      );

      expect(verified.role).toBe("client");
      expect(verified.subject).toBe("one-time-token");
    }).pipe(Effect.provide(makeServerAuthLayer({ port: 4100 }))),
  );

  it.effect("falls back to a bearer session when only stale legacy cookies are present", () =>
    Effect.gen(function* () {
      const serverAuth = yield* ServerAuth;
      const legacyMigrationPort = 4100;
      const legacyCookieName = resolveLegacySessionCookieNames({ port: legacyMigrationPort })[0]!;

      const pairingCredential = yield* serverAuth.issuePairingCredential();
      const bearerSession = yield* serverAuth.exchangeBootstrapCredentialForBearerSession(
        pairingCredential.credential,
        requestMetadata,
      );
      const verified = yield* serverAuth.authenticateHttpRequest(
        makeRequestWithCookiesAndAuthorization(
          { [legacyCookieName]: "stale-session-token" },
          `Bearer ${bearerSession.sessionToken}`,
        ),
      );

      expect(verified.method).toBe("bearer-session-token");
      expect(verified.role).toBe("client");
    }).pipe(Effect.provide(makeServerAuthLayer({ port: 4100 }))),
  );

  it.effect("does not mark session cookies for clearing when verification fails internally", () => {
    const sessionService: SessionCredentialServiceShape = {
      cookieName: authDescriptor.sessionCookieName,
      issue: () => Effect.die("unused in test"),
      verify: () =>
        Effect.fail(
          new SessionCredentialError({
            message: "database unavailable",
            code: "internal_error",
          }),
        ),
      issueWebSocketToken: () => Effect.die("unused in test"),
      verifyWebSocketToken: () => Effect.die("unused in test"),
      listActive: () => Effect.die("unused in test"),
      streamChanges: Stream.empty,
      revoke: () => Effect.die("unused in test"),
      revokeAllExcept: () => Effect.die("unused in test"),
      markConnected: () => Effect.die("unused in test"),
      markDisconnected: () => Effect.die("unused in test"),
    };

    return Effect.gen(function* () {
      const serverAuth = yield* ServerAuth;

      const error = yield* Effect.flip(
        serverAuth.authenticateHttpRequest(
          makeRequestWithCookies({
            [authDescriptor.sessionCookieName]: "still-valid-looking-token",
          }),
        ),
      );

      expect(error.code).toBe("internal_error");
      expect(error.sessionCookieNamesToClear).toBeUndefined();
    }).pipe(Effect.provide(makeServerAuthLayerWithSessionService(sessionService)));
  });
});
