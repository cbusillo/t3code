import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { ServerProvider } from "./server.ts";

const decodeServerProvider = Schema.decodeUnknownSync(ServerProvider);

describe("ServerProvider", () => {
  it("defaults capability arrays when decoding legacy snapshots", () => {
    const parsed = decodeServerProvider({
      provider: "codex",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: {
        status: "authenticated",
      },
      checkedAt: "2026-04-10T00:00:00.000Z",
      models: [],
    });

    expect(parsed.slashCommands).toEqual([]);
    expect(parsed.skills).toEqual([]);
  });

  it("decodes legacy provider capability snapshots without interaction modes", () => {
    const parsed = decodeServerProvider({
      provider: "codex",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: {
        status: "authenticated",
      },
      checkedAt: "2026-04-10T00:00:00.000Z",
      models: [],
      capabilities: {
        selectableForChat: true,
        sessionModelSwitch: "in-session",
        conversationRollback: "supported",
      },
    });

    expect(parsed.capabilities?.interactionModes).toBeUndefined();
  });

  it("decodes provider binary provenance metadata", () => {
    const parsed = decodeServerProvider({
      provider: "everyCode",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: {
        status: "authenticated",
      },
      checkedAt: "2026-04-10T00:00:00.000Z",
      models: [],
      binary: {
        configuredPath: "code",
        resolvedPath: "/tmp/code",
        repositoryRoot: "/tmp/code-repo",
        branch: "main",
        revision: "abc1234",
        dirty: false,
      },
    });

    expect(parsed.binary).toEqual({
      configuredPath: "code",
      resolvedPath: "/tmp/code",
      repositoryRoot: "/tmp/code-repo",
      branch: "main",
      revision: "abc1234",
      dirty: false,
    });
  });

  it("preserves whitespace in provider binary provenance strings", () => {
    const parsed = decodeServerProvider({
      provider: "everyCode",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: {
        status: "authenticated",
      },
      checkedAt: "2026-04-10T00:00:00.000Z",
      models: [],
      binary: {
        configuredPath: "  code  ",
        resolvedPath: "/tmp/code ",
        repositoryRoot: "/tmp/code-repo ",
        branch: " main ",
        revision: " abc1234 ",
        dirty: false,
      },
    });

    expect(parsed.binary).toEqual({
      configuredPath: "  code  ",
      resolvedPath: "/tmp/code ",
      repositoryRoot: "/tmp/code-repo ",
      branch: " main ",
      revision: " abc1234 ",
      dirty: false,
    });
  });
});
