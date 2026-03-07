import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { resolveServerHttpOrigin, resolveServerWsUrl } from "./serverOrigin";

const originalWindow = globalThis.window;

describe("serverOrigin", () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        location: {
          origin: "http://192.168.1.3:5734",
          hostname: "192.168.1.3",
        },
        desktopBridge: undefined,
      },
    });
  });

  afterEach(() => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: originalWindow,
    });
  });

  it("defaults to a same-origin websocket path", () => {
    expect(resolveServerWsUrl()).toBe("ws://192.168.1.3:5734/__t3/ws");
    expect(resolveServerHttpOrigin()).toBe("http://192.168.1.3:5734");
  });

  it("rewrites loopback explicit urls to the current LAN host", () => {
    expect(resolveServerWsUrl("ws://localhost:3774")).toBe(
      "ws://192.168.1.3:3774/",
    );
  });
});
