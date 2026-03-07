import assert from "node:assert/strict";
import { it } from "@effect/vitest";

import {
  compareCodexCliVersions,
  formatCodexCliUpgradeMessage,
  isCodexCliVersionSupported,
  parseCodexCliVersion,
} from "./codexCliVersion";

it("parses codex cli versions from command output", () => {
  assert.strictEqual(parseCodexCliVersion("codex-cli 0.37.1\n"), "0.37.1");
  assert.strictEqual(parseCodexCliVersion("codex 0.37\n"), "0.37.0");
  assert.strictEqual(parseCodexCliVersion("no version here"), null);
});

it("compares prerelease and stable versions correctly", () => {
  assert.ok(compareCodexCliVersions("0.37.0", "0.36.9") > 0);
  assert.ok(compareCodexCliVersions("0.37.0", "0.37.0-beta.1") > 0);
  assert.ok(compareCodexCliVersions("0.37.0-beta.2", "0.37.0-beta.1") > 0);
});

it("checks the minimum supported codex cli version", () => {
  assert.strictEqual(isCodexCliVersionSupported("0.37.0"), true);
  assert.strictEqual(isCodexCliVersionSupported("0.36.9"), false);
});

it("formats an actionable codex cli upgrade message", () => {
  assert.strictEqual(
    formatCodexCliUpgradeMessage("0.36.0"),
    "Codex CLI v0.36.0 is too old for T3 Code. Upgrade to v0.37.0 or newer and restart T3 Code.",
  );
});
