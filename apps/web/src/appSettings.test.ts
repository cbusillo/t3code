import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  getAppModelOptions,
  getSlashModelOptions,
  normalizeCustomModelSlugs,
  resolveAppServiceTier,
  shouldShowFastTierIcon,
  resolveAppModelSelection,
} from "./appSettings";

const localStorageState = new Map<string, string>();

const localStorageMock = {
  getItem(key: string) {
    return localStorageState.get(key) ?? null;
  },
  setItem(key: string, value: string) {
    localStorageState.set(key, value);
  },
  removeItem(key: string) {
    localStorageState.delete(key);
  },
  clear() {
    localStorageState.clear();
  },
};

beforeEach(() => {
  localStorageMock.clear();
  vi.stubGlobal("window", {
    localStorage: localStorageMock,
    addEventListener: () => {},
    removeEventListener: () => {},
  });
  vi.stubGlobal("localStorage", localStorageMock);
});

async function importAppSettingsModule() {
  vi.resetModules();
  return import("./appSettings");
}

describe("getAppSettingsSnapshot", () => {
  it("enables assistant streaming by default", async () => {
    const { getAppSettingsSnapshot } = await importAppSettingsModule();

    expect(getAppSettingsSnapshot().enableAssistantStreaming).toBe(true);
  });

  it("migrates legacy persisted settings to assistant streaming enabled", async () => {
    const { getAppSettingsSnapshot } = await importAppSettingsModule();

    localStorage.setItem(
      "t3code:app-settings:v1",
      JSON.stringify({
        enableAssistantStreaming: false,
        confirmThreadDelete: false,
      }),
    );

    expect(getAppSettingsSnapshot()).toMatchObject({
      enableAssistantStreaming: true,
      confirmThreadDelete: false,
    });
    expect(localStorage.getItem("t3code:app-settings:v1")).toBeNull();
    expect(localStorage.getItem("t3code:app-settings:v2")).not.toBeNull();
  });

  it("preserves explicit current-version assistant streaming settings", async () => {
    const { getAppSettingsSnapshot } = await importAppSettingsModule();

    localStorage.setItem(
      "t3code:app-settings:v2",
      JSON.stringify({
        enableAssistantStreaming: false,
        assistantStreamingSettingsVersion: 2,
      }),
    );

    expect(getAppSettingsSnapshot().enableAssistantStreaming).toBe(false);
  });
});

describe("normalizeCustomModelSlugs", () => {
  it("normalizes aliases, removes built-ins, and deduplicates values", () => {
    expect(
      normalizeCustomModelSlugs([
        " custom/internal-model ",
        "gpt-5.3-codex",
        "5.3",
        "custom/internal-model",
        "",
        null,
      ]),
    ).toEqual(["custom/internal-model"]);
  });
});

describe("getAppModelOptions", () => {
  it("appends saved custom models after the built-in options", () => {
    const options = getAppModelOptions("codex", ["custom/internal-model"]);

    expect(options.map((option) => option.slug)).toEqual([
      "gpt-5.4",
      "gpt-5.3-codex",
      "gpt-5.3-codex-spark",
      "gpt-5.2-codex",
      "gpt-5.2",
      "custom/internal-model",
    ]);
  });

  it("keeps the currently selected custom model available even if it is no longer saved", () => {
    const options = getAppModelOptions("codex", [], "custom/selected-model");

    expect(options.at(-1)).toEqual({
      slug: "custom/selected-model",
      name: "custom/selected-model",
      isCustom: true,
    });
  });
});

describe("resolveAppModelSelection", () => {
  it("preserves saved custom model slugs instead of falling back to the default", () => {
    expect(
      resolveAppModelSelection("codex", ["galapagos-alpha"], "galapagos-alpha"),
    ).toBe("galapagos-alpha");
  });

  it("falls back to the provider default when no model is selected", () => {
    expect(resolveAppModelSelection("codex", [], "")).toBe("gpt-5.4");
  });
});

describe("getSlashModelOptions", () => {
  it("includes saved custom model slugs for /model command suggestions", () => {
    const options = getSlashModelOptions(
      "codex",
      ["custom/internal-model"],
      "",
      "gpt-5.3-codex",
    );

    expect(
      options.some((option) => option.slug === "custom/internal-model"),
    ).toBe(true);
  });

  it("filters slash-model suggestions across built-in and custom model names", () => {
    const options = getSlashModelOptions(
      "codex",
      ["openai/gpt-oss-120b"],
      "oss",
      "gpt-5.3-codex",
    );

    expect(options.map((option) => option.slug)).toEqual([
      "openai/gpt-oss-120b",
    ]);
  });
});

describe("resolveAppServiceTier", () => {
  it("maps automatic to no override", () => {
    expect(resolveAppServiceTier("auto")).toBeNull();
  });

  it("preserves explicit service tier overrides", () => {
    expect(resolveAppServiceTier("fast")).toBe("fast");
    expect(resolveAppServiceTier("flex")).toBe("flex");
  });
});

describe("shouldShowFastTierIcon", () => {
  it("shows the fast-tier icon only for gpt-5.4 on fast tier", () => {
    expect(shouldShowFastTierIcon("gpt-5.4", "fast")).toBe(true);
    expect(shouldShowFastTierIcon("gpt-5.4", "auto")).toBe(false);
    expect(shouldShowFastTierIcon("gpt-5.3-codex", "fast")).toBe(false);
  });
});
