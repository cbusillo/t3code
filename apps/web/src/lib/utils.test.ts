import { describe, expect, it, vi, afterEach } from "vitest";

import { randomUuid } from "./utils";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("randomUuid", () => {
  it("uses crypto.randomUUID when available", () => {
    const randomUUID = vi.fn(() => "native-uuid");
    vi.stubGlobal("crypto", { randomUUID });

    expect(randomUuid()).toBe("native-uuid");
    expect(randomUUID).toHaveBeenCalledTimes(1);
  });

  it("falls back when crypto.randomUUID is unavailable", () => {
    vi.stubGlobal("crypto", {});

    const generated = randomUuid();

    expect(generated).toMatch(
      /^[0-9a-f]+-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });
});
