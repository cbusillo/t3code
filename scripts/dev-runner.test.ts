import * as NodeServices from "@effect/platform-node/NodeServices";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";

import {
  assertRequestedPortOffsetAvailable,
  checkPortAvailabilityOnHosts,
  createDevRunnerEnv,
  resolveModePortOffsets,
  resolveOffset,
} from "./dev-runner.ts";

it.layer(NodeServices.layer)("dev-runner", (it) => {
  describe("resolveOffset", () => {
    it.effect("uses explicit T3CODE_PORT_OFFSET when provided", () =>
      Effect.sync(() => {
        const result = resolveOffset({ portOffset: 12, devInstance: undefined });
        assert.deepStrictEqual(result, {
          offset: 12,
          source: "T3CODE_PORT_OFFSET=12",
        });
      }),
    );

    it.effect("hashes non-numeric instance values", () =>
      Effect.sync(() => {
        const result = resolveOffset({ portOffset: undefined, devInstance: "feature-branch" });
        assert.ok(result.offset >= 1);
        assert.ok(result.offset <= 3000);
      }),
    );

    it.effect("throws for negative port offset", () =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(
          Effect.try({
            try: () => resolveOffset({ portOffset: -1, devInstance: undefined }),
            catch: (cause) => String(cause),
          }),
        );

        assert.ok(error.includes("Invalid T3CODE_PORT_OFFSET"));
      }),
    );
  });

  describe("createDevRunnerEnv", () => {
    it.effect("defaults T3CODE_HOME to ~/.t3 when not provided", () =>
      Effect.gen(function* () {
        const env = yield* createDevRunnerEnv({
          mode: "dev",
          baseEnv: {},
          serverOffset: 0,
          webOffset: 0,
          t3Home: undefined,
          noBrowser: undefined,
          autoBootstrapProjectFromCwd: undefined,
          logWebSocketEvents: undefined,
          host: undefined,
          port: undefined,
          devUrl: undefined,
        });

        assert.equal(env.T3CODE_HOME, resolve(homedir(), ".t3"));
      }),
    );

    it.effect("supports explicit typed overrides", () =>
      Effect.gen(function* () {
        const env = yield* createDevRunnerEnv({
          mode: "dev:server",
          baseEnv: {},
          serverOffset: 0,
          webOffset: 0,
          t3Home: "/tmp/custom-t3",
          noBrowser: true,
          autoBootstrapProjectFromCwd: false,
          logWebSocketEvents: true,
          host: "0.0.0.0",
          port: 4222,
          devUrl: new URL("http://localhost:7331"),
        });

        assert.equal(env.T3CODE_HOME, resolve("/tmp/custom-t3"));
        assert.equal(env.T3CODE_PORT, "4222");
        assert.equal(env.VITE_HTTP_URL, "http://localhost:4222");
        assert.equal(env.VITE_WS_URL, "ws://localhost:4222");
        assert.equal(env.T3CODE_NO_BROWSER, "1");
        assert.equal(env.T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD, "0");
        assert.equal(env.T3CODE_LOG_WS_EVENTS, "1");
        assert.equal(env.T3CODE_HOST, "0.0.0.0");
        assert.equal(env.HOST, "0.0.0.0");
        assert.equal(env.VITE_DEV_SERVER_URL, "http://localhost:7331/");
      }),
    );

    it.effect("does not force websocket logging on in dev mode when unset", () =>
      Effect.gen(function* () {
        const env = yield* createDevRunnerEnv({
          mode: "dev",
          baseEnv: {
            T3CODE_LOG_WS_EVENTS: "keep-me-out",
          },
          serverOffset: 0,
          webOffset: 0,
          t3Home: undefined,
          noBrowser: undefined,
          autoBootstrapProjectFromCwd: undefined,
          logWebSocketEvents: undefined,
          host: undefined,
          port: undefined,
          devUrl: undefined,
        });

        assert.equal(env.T3CODE_MODE, "web");
        assert.equal(env.T3CODE_LOG_WS_EVENTS, undefined);
      }),
    );

    it.effect("forwards explicit websocket logging false without coercing it away", () =>
      Effect.gen(function* () {
        const env = yield* createDevRunnerEnv({
          mode: "dev",
          baseEnv: {
            T3CODE_LOG_WS_EVENTS: "1",
          },
          serverOffset: 0,
          webOffset: 0,
          t3Home: undefined,
          noBrowser: undefined,
          autoBootstrapProjectFromCwd: undefined,
          logWebSocketEvents: false,
          host: undefined,
          port: undefined,
          devUrl: undefined,
        });

        assert.equal(env.T3CODE_LOG_WS_EVENTS, "0");
      }),
    );

    it.effect("preserves an inherited HOST override when no explicit host is provided", () =>
      Effect.gen(function* () {
        const env = yield* createDevRunnerEnv({
          mode: "dev",
          baseEnv: {
            HOST: "0.0.0.0",
          },
          serverOffset: 0,
          webOffset: 0,
          t3Home: undefined,
          noBrowser: undefined,
          autoBootstrapProjectFromCwd: undefined,
          logWebSocketEvents: undefined,
          host: undefined,
          port: undefined,
          devUrl: undefined,
        });

        assert.equal(env.HOST, "0.0.0.0");
        assert.equal(env.VITE_DEV_SERVER_URL, "http://localhost:5733");
        assert.equal(env.VITE_HTTP_URL, "http://localhost:13773");
        assert.equal(env.VITE_WS_URL, "ws://localhost:13773");
      }),
    );

    it.effect("uses an inherited non-wildcard HOST override for browser-facing urls", () =>
      Effect.gen(function* () {
        const env = yield* createDevRunnerEnv({
          mode: "dev",
          baseEnv: {
            HOST: "192.168.1.25",
          },
          serverOffset: 0,
          webOffset: 0,
          t3Home: undefined,
          noBrowser: undefined,
          autoBootstrapProjectFromCwd: undefined,
          logWebSocketEvents: undefined,
          host: undefined,
          port: undefined,
          devUrl: undefined,
        });

        assert.equal(env.HOST, "192.168.1.25");
        assert.equal(env.VITE_DEV_SERVER_URL, "http://192.168.1.25:5733");
        assert.equal(env.VITE_HTTP_URL, "http://192.168.1.25:13773");
        assert.equal(env.VITE_WS_URL, "ws://192.168.1.25:13773");
      }),
    );

    it.effect("uses custom t3Home when provided", () =>
      Effect.gen(function* () {
        const env = yield* createDevRunnerEnv({
          mode: "dev",
          baseEnv: {},
          serverOffset: 0,
          webOffset: 0,
          t3Home: "/tmp/my-t3",
          noBrowser: undefined,
          autoBootstrapProjectFromCwd: undefined,
          logWebSocketEvents: undefined,
          host: undefined,
          port: undefined,
          devUrl: undefined,
        });

        assert.equal(env.T3CODE_HOME, resolve("/tmp/my-t3"));
      }),
    );

    it.effect("uses an explicit non-wildcard host for the browser-facing dev url", () =>
      Effect.gen(function* () {
        const env = yield* createDevRunnerEnv({
          mode: "dev:web",
          baseEnv: {},
          serverOffset: 0,
          webOffset: 0,
          t3Home: undefined,
          noBrowser: undefined,
          autoBootstrapProjectFromCwd: undefined,
          logWebSocketEvents: undefined,
          host: "192.168.1.25",
          port: undefined,
          devUrl: undefined,
        });

        assert.equal(env.VITE_DEV_SERVER_URL, "http://192.168.1.25:5733");
        assert.equal(env.VITE_HTTP_URL, "http://192.168.1.25:13773");
        assert.equal(env.VITE_WS_URL, "ws://192.168.1.25:13773");
      }),
    );

    it.effect("formats explicit IPv6 hosts as valid browser-facing origins", () =>
      Effect.gen(function* () {
        const env = yield* createDevRunnerEnv({
          mode: "dev:web",
          baseEnv: {},
          serverOffset: 0,
          webOffset: 0,
          t3Home: undefined,
          noBrowser: undefined,
          autoBootstrapProjectFromCwd: undefined,
          logWebSocketEvents: undefined,
          host: "::1",
          port: undefined,
          devUrl: undefined,
        });

        assert.equal(env.VITE_DEV_SERVER_URL, "http://[::1]:5733");
        assert.equal(env.VITE_HTTP_URL, "http://[::1]:13773");
        assert.equal(env.VITE_WS_URL, "ws://[::1]:13773");
      }),
    );

    it.effect("normalizes colon-bearing host overrides before building browser origins", () =>
      Effect.gen(function* () {
        const env = yield* createDevRunnerEnv({
          mode: "dev:web",
          baseEnv: {},
          serverOffset: 0,
          webOffset: 0,
          t3Home: undefined,
          noBrowser: undefined,
          autoBootstrapProjectFromCwd: undefined,
          logWebSocketEvents: undefined,
          host: "example.com:1234",
          port: undefined,
          devUrl: undefined,
        });

        assert.equal(env.VITE_DEV_SERVER_URL, "http://example.com:5733");
        assert.equal(env.VITE_HTTP_URL, "http://example.com:13773");
        assert.equal(env.VITE_WS_URL, "ws://example.com:13773");
      }),
    );

    it.effect("falls back to localhost when a colon-bearing host override cannot be parsed", () =>
      Effect.gen(function* () {
        const env = yield* createDevRunnerEnv({
          mode: "dev:web",
          baseEnv: {},
          serverOffset: 0,
          webOffset: 0,
          t3Home: undefined,
          noBrowser: undefined,
          autoBootstrapProjectFromCwd: undefined,
          logWebSocketEvents: undefined,
          host: "example.com:abc",
          port: undefined,
          devUrl: undefined,
        });

        assert.equal(env.VITE_DEV_SERVER_URL, "http://localhost:5733");
        assert.equal(env.VITE_HTTP_URL, "http://localhost:13773");
        assert.equal(env.VITE_WS_URL, "ws://localhost:13773");
      }),
    );

    it.effect("treats wildcard hosts with an accidental port suffix as localhost", () =>
      Effect.gen(function* () {
        const env = yield* createDevRunnerEnv({
          mode: "dev:web",
          baseEnv: {},
          serverOffset: 0,
          webOffset: 0,
          t3Home: undefined,
          noBrowser: undefined,
          autoBootstrapProjectFromCwd: undefined,
          logWebSocketEvents: undefined,
          host: "0.0.0.0:3000",
          port: undefined,
          devUrl: undefined,
        });

        assert.equal(env.VITE_DEV_SERVER_URL, "http://localhost:5733");
        assert.equal(env.VITE_HTTP_URL, "http://localhost:13773");
        assert.equal(env.VITE_WS_URL, "ws://localhost:13773");
      }),
    );

    it.effect("pins desktop dev to a stable backend port and websocket url", () =>
      Effect.gen(function* () {
        const env = yield* createDevRunnerEnv({
          mode: "dev:desktop",
          baseEnv: {
            T3CODE_PORT: "13773",
            T3CODE_MODE: "web",
            T3CODE_NO_BROWSER: "0",
            T3CODE_HOST: "0.0.0.0",
            VITE_WS_URL: "ws://localhost:13773",
          },
          serverOffset: 0,
          webOffset: 0,
          t3Home: "/tmp/my-t3",
          noBrowser: true,
          autoBootstrapProjectFromCwd: undefined,
          logWebSocketEvents: undefined,
          host: "127.0.0.1",
          port: 4222,
          devUrl: undefined,
        });

        assert.equal(env.T3CODE_HOME, resolve("/tmp/my-t3"));
        assert.equal(env.PORT, "5733");
        assert.equal(env.VITE_DEV_SERVER_URL, "http://127.0.0.1:5733");
        assert.equal(env.HOST, "127.0.0.1");
        assert.equal(env.T3CODE_PORT, "4222");
        assert.equal(env.VITE_HTTP_URL, "http://127.0.0.1:4222");
        assert.equal(env.T3CODE_MODE, undefined);
        assert.equal(env.T3CODE_NO_BROWSER, undefined);
        assert.equal(env.T3CODE_HOST, undefined);
        assert.equal(env.VITE_WS_URL, "ws://127.0.0.1:4222");
      }),
    );

    it.effect("defaults dev server mode to the higher backend port range", () =>
      Effect.gen(function* () {
        const env = yield* createDevRunnerEnv({
          mode: "dev",
          baseEnv: {},
          serverOffset: 0,
          webOffset: 0,
          t3Home: undefined,
          noBrowser: undefined,
          autoBootstrapProjectFromCwd: undefined,
          logWebSocketEvents: undefined,
          host: undefined,
          port: undefined,
          devUrl: undefined,
        });

        assert.equal(env.T3CODE_PORT, "13773");
        assert.equal(env.VITE_HTTP_URL, "http://localhost:13773");
        assert.equal(env.VITE_WS_URL, "ws://localhost:13773");
      }),
    );
  });

  describe("assertRequestedPortOffsetAvailable", () => {
    it.effect("accepts the requested offset when required ports are available", () =>
      assertRequestedPortOffsetAvailable({
        mode: "dev",
        offset: 0,
        explicitServerPort: undefined,
        explicitDevUrl: undefined,
        checkPortAvailability: () => Effect.succeed(true),
      }),
    );

    it.effect("fails instead of silently shifting offsets", () =>
      Effect.gen(function* () {
        const taken = new Set([13773, 5733]);
        const error = yield* Effect.flip(
          assertRequestedPortOffsetAvailable({
            mode: "dev",
            offset: 0,
            explicitServerPort: undefined,
            explicitDevUrl: undefined,
            checkPortAvailability: (port) => Effect.succeed(!taken.has(port)),
          }),
        );

        assert.equal(
          error.message,
          "Requested dev ports are unavailable for mode=dev offset=0: server=13773 web=5733. Stop the existing process or choose a different T3CODE_PORT_OFFSET/T3CODE_DEV_INSTANCE.",
        );
      }),
    );

    it.effect("fails when the requested offset would exceed the valid port range", () =>
      Effect.gen(function* () {
        let checkedPort = false;
        const error = yield* Effect.flip(
          assertRequestedPortOffsetAvailable({
            mode: "dev",
            offset: 60_000,
            explicitServerPort: undefined,
            explicitDevUrl: undefined,
            checkPortAvailability: () =>
              Effect.sync(() => {
                checkedPort = true;
                return true;
              }),
          }),
        );

        assert.equal(
          error.message,
          "Requested dev port exceeds 65535 for mode=dev offset=60000: server=73773. Choose a smaller T3CODE_PORT_OFFSET/T3CODE_DEV_INSTANCE.",
        );
        assert.equal(checkedPort, false);
      }),
    );

    it.effect("skips the web-port check when dev:web uses an explicit dev url", () =>
      assertRequestedPortOffsetAvailable({
        mode: "dev:web",
        offset: 0,
        explicitServerPort: undefined,
        explicitDevUrl: new URL("http://localhost:7331"),
        checkPortAvailability: (port) =>
          Effect.sync(() => {
            assert.equal(port, 13773);
            return true;
          }),
      }),
    );

    it.effect("skips the server-port check when dev:server uses an explicit port", () =>
      assertRequestedPortOffsetAvailable({
        mode: "dev:server",
        offset: 0,
        explicitServerPort: 4222,
        explicitDevUrl: undefined,
        checkPortAvailability: (port) =>
          Effect.sync(() => {
            assert.equal(port, 4222);
            return true;
          }),
      }),
    );
  });

  describe("checkPortAvailabilityOnHosts", () => {
    it.effect("checks overlapping hosts sequentially to avoid self-interference", () =>
      Effect.gen(function* () {
        let inFlightCount = 0;
        const calls: Array<[number, string]> = [];

        const available = yield* checkPortAvailabilityOnHosts(
          13_773,
          ["127.0.0.1", "0.0.0.0", "::"],
          (port, host) =>
            Effect.promise(async () => {
              calls.push([port, host]);
              inFlightCount += 1;
              const overlapped = inFlightCount > 1;
              await Promise.resolve();
              inFlightCount -= 1;
              return !overlapped;
            }),
        );

        assert.equal(available, true);
        assert.deepStrictEqual(calls, [
          [13_773, "127.0.0.1"],
          [13_773, "0.0.0.0"],
          [13_773, "::"],
        ]);
      }),
    );
  });

  describe("resolveModePortOffsets", () => {
    it.effect("keeps the requested offset for dev mode", () =>
      Effect.gen(function* () {
        const offsets = yield* resolveModePortOffsets({
          mode: "dev",
          startOffset: 0,
          explicitServerPort: undefined,
          explicitDevUrl: undefined,
          checkPortAvailability: () => Effect.succeed(true),
        });

        assert.deepStrictEqual(offsets, { serverOffset: 0, webOffset: 0 });
      }),
    );

    it.effect("fails when the requested dev offset is unavailable", () =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(
          resolveModePortOffsets({
            mode: "dev",
            startOffset: 0,
            explicitServerPort: undefined,
            explicitDevUrl: undefined,
            checkPortAvailability: (port) => Effect.succeed(port !== 5733),
          }),
        );

        assert.equal(
          error.message,
          "Requested dev ports are unavailable for mode=dev offset=0: web=5733. Stop the existing process or choose a different T3CODE_PORT_OFFSET/T3CODE_DEV_INSTANCE.",
        );
      }),
    );

    it.effect("respects explicit dev-url override for dev:web", () =>
      Effect.gen(function* () {
        const offsets = yield* resolveModePortOffsets({
          mode: "dev:web",
          startOffset: 0,
          explicitServerPort: undefined,
          explicitDevUrl: new URL("http://localhost:7331"),
          checkPortAvailability: () => Effect.succeed(false),
        });

        assert.deepStrictEqual(offsets, { serverOffset: 0, webOffset: 0 });
      }),
    );

    it.effect("respects explicit server port override for dev:server", () =>
      Effect.gen(function* () {
        const offsets = yield* resolveModePortOffsets({
          mode: "dev:server",
          startOffset: 0,
          explicitServerPort: 4222,
          explicitDevUrl: undefined,
          checkPortAvailability: (port) => Effect.succeed(port === 4222),
        });

        assert.deepStrictEqual(offsets, { serverOffset: 0, webOffset: 0 });
      }),
    );
  });
});
