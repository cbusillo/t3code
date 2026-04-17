import type { ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "vitest";

import {
  resolveSelectableProvider,
  supportsConversationRollback,
  supportsInteractionMode,
} from "./providerModels";

const BASE_PROVIDER: Omit<ServerProvider, "provider"> = {
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-04-14T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

describe("providerModels", () => {
  it("keeps Every Code selected when the provider is chat-selectable", () => {
    const providers: ReadonlyArray<ServerProvider> = [
      {
        provider: "codex",
        ...BASE_PROVIDER,
      },
      {
        provider: "everyCode",
        ...BASE_PROVIDER,
      },
    ];

    expect(resolveSelectableProvider(providers, "everyCode")).toBe("everyCode");
  });

  it("treats Every Code rollback as unsupported even when legacy snapshots omit capabilities", () => {
    const providers: ReadonlyArray<ServerProvider> = [
      {
        provider: "everyCode",
        ...BASE_PROVIDER,
      },
    ];

    expect(supportsConversationRollback(providers, "everyCode")).toBe(false);
  });

  it("treats Every Code plan mode as unsupported from default capabilities", () => {
    const providers: ReadonlyArray<ServerProvider> = [
      {
        provider: "everyCode",
        ...BASE_PROVIDER,
      },
    ];

    expect(supportsInteractionMode(providers, "everyCode", "default")).toBe(true);
    expect(supportsInteractionMode(providers, "everyCode", "plan")).toBe(false);
  });

  it("uses provider-specific interaction defaults when snapshots omit interaction modes", () => {
    const providers: ReadonlyArray<ServerProvider> = [
      {
        provider: "everyCode",
        ...BASE_PROVIDER,
        capabilities: {
          selectableForChat: true,
          sessionModelSwitch: "in-session",
          conversationRollback: "unsupported",
        },
      },
    ];

    expect(supportsInteractionMode(providers, "everyCode", "default")).toBe(true);
    expect(supportsInteractionMode(providers, "everyCode", "plan")).toBe(false);
  });
});
