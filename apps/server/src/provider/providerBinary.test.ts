import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { inspectProviderBinary } from "./providerBinary.js";

const tempDirectories: string[] = [];

function makeTempDirectory(prefix: string): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirectories.push(directory);
  return directory;
}

function runGit(cwd: string, args: ReadonlyArray<string>) {
  execFileSync("git", ["-C", cwd, ...args], {
    stdio: "ignore",
  });
}

function initializeGitRepository(repositoryRoot: string) {
  runGit(repositoryRoot, ["init", "--initial-branch=main"]);
  runGit(repositoryRoot, ["config", "user.name", "T3 Test"]);
  runGit(repositoryRoot, ["config", "user.email", "t3-test@example.com"]);
}

describe("inspectProviderBinary", () => {
  afterEach(() => {
    while (tempDirectories.length > 0) {
      const directory = tempDirectories.pop();
      if (directory) {
        rmSync(directory, { recursive: true, force: true });
      }
    }
  });

  it("collects git provenance for an explicit binary path", () => {
    const repositoryRoot = makeTempDirectory("t3-provider-binary-explicit-");
    initializeGitRepository(repositoryRoot);

    const binaryPath = path.join(repositoryRoot, "bin", "code");
    mkdirSync(path.dirname(binaryPath), { recursive: true });
    writeFileSync(binaryPath, "#!/bin/sh\necho code\n");
    chmodSync(binaryPath, 0o755);
    runGit(repositoryRoot, ["add", "."]);
    runGit(repositoryRoot, ["commit", "-m", "add test binary"]);
    const resolvedBinaryPath = realpathSync.native(binaryPath);
    const resolvedRepositoryRoot = realpathSync.native(repositoryRoot);

    const binary = inspectProviderBinary({ configuredPath: binaryPath });

    expect(binary).toMatchObject({
      configuredPath: binaryPath,
      resolvedPath: resolvedBinaryPath,
      repositoryRoot: resolvedRepositoryRoot,
      branch: "main",
      dirty: false,
    });
    expect(binary?.revision).toMatch(/^[0-9a-f]{7,}$/);
  });

  it("preserves leading and trailing whitespace in configured binary paths", () => {
    const repositoryRoot = makeTempDirectory("t3-provider-binary-whitespace-");
    initializeGitRepository(repositoryRoot);

    const binaryPath = path.join(repositoryRoot, "bin", "code ");
    mkdirSync(path.dirname(binaryPath), { recursive: true });
    writeFileSync(binaryPath, "#!/bin/sh\necho code\n");
    chmodSync(binaryPath, 0o755);
    runGit(repositoryRoot, ["add", "."]);
    runGit(repositoryRoot, ["commit", "-m", "add spaced binary"]);
    const resolvedBinaryPath = realpathSync.native(binaryPath);
    const resolvedRepositoryRoot = realpathSync.native(repositoryRoot);

    const binary = inspectProviderBinary({ configuredPath: binaryPath });

    expect(binary).toMatchObject({
      configuredPath: binaryPath,
      resolvedPath: resolvedBinaryPath,
      repositoryRoot: resolvedRepositoryRoot,
      branch: "main",
      dirty: false,
    });
    expect(binary?.revision).toMatch(/^[0-9a-f]{7,}$/);
  });

  it("resolves PATH binaries through symlinks to a local repository build", () => {
    const repositoryRoot = makeTempDirectory("t3-provider-binary-path-");
    initializeGitRepository(repositoryRoot);

    const targetBinaryPath = path.join(repositoryRoot, "target", "dev-fast", "code");
    mkdirSync(path.dirname(targetBinaryPath), { recursive: true });
    writeFileSync(targetBinaryPath, "#!/bin/sh\necho code\n");
    chmodSync(targetBinaryPath, 0o755);
    runGit(repositoryRoot, ["add", "."]);
    runGit(repositoryRoot, ["commit", "-m", "add built binary"]);

    const pathRoot = makeTempDirectory("t3-provider-binary-symlink-");
    const pathEntry = path.join(pathRoot, "bin");
    mkdirSync(pathEntry, { recursive: true });
    symlinkSync(targetBinaryPath, path.join(pathEntry, "code"));
    const resolvedBinaryPath = realpathSync.native(targetBinaryPath);
    const resolvedRepositoryRoot = realpathSync.native(repositoryRoot);

    const binary = inspectProviderBinary({
      configuredPath: "code",
      envPath: pathEntry,
      platform: "darwin",
    });

    expect(binary).toMatchObject({
      configuredPath: "code",
      resolvedPath: resolvedBinaryPath,
      repositoryRoot: resolvedRepositoryRoot,
      branch: "main",
      dirty: false,
    });
    expect(binary?.revision).toMatch(/^[0-9a-f]{7,}$/);
  });

  it("preserves whitespace in PATH directory entries", () => {
    const binaryRoot = makeTempDirectory("t3-provider-binary-path-space-");
    initializeGitRepository(binaryRoot);

    const pathEntry = path.join(binaryRoot, " bin ");
    mkdirSync(pathEntry, { recursive: true });
    const binaryPath = path.join(pathEntry, "code");
    writeFileSync(binaryPath, "#!/bin/sh\necho code\n");
    chmodSync(binaryPath, 0o755);
    runGit(binaryRoot, ["add", "."]);
    runGit(binaryRoot, ["commit", "-m", "add path binary"]);
    const resolvedBinaryPath = realpathSync.native(binaryPath);
    const resolvedRepositoryRoot = realpathSync.native(binaryRoot);

    const binary = inspectProviderBinary({
      configuredPath: "code",
      envPath: pathEntry,
      platform: "darwin",
    });

    expect(binary).toMatchObject({
      configuredPath: "code",
      resolvedPath: resolvedBinaryPath,
      repositoryRoot: resolvedRepositoryRoot,
      branch: "main",
      dirty: false,
    });
    expect(binary?.revision).toMatch(/^[0-9a-f]{7,}$/);
  });

  it("searches the current directory when PATH contains an empty entry", () => {
    const binaryRoot = makeTempDirectory("t3-provider-binary-empty-path-");
    initializeGitRepository(binaryRoot);

    const binaryPath = path.join(binaryRoot, "code");
    writeFileSync(binaryPath, "#!/bin/sh\necho code\n");
    chmodSync(binaryPath, 0o755);
    runGit(binaryRoot, ["add", "."]);
    runGit(binaryRoot, ["commit", "-m", "add cwd binary"]);
    const resolvedBinaryPath = realpathSync.native(binaryPath);
    const resolvedRepositoryRoot = realpathSync.native(binaryRoot);

    const binary = inspectProviderBinary({
      configuredPath: "code",
      cwd: binaryRoot,
      envPath: ":",
      platform: "darwin",
    });

    expect(binary).toMatchObject({
      configuredPath: "code",
      resolvedPath: resolvedBinaryPath,
      repositoryRoot: resolvedRepositoryRoot,
      branch: "main",
      dirty: false,
    });
    expect(binary?.revision).toMatch(/^[0-9a-f]{7,}$/);
  });

  it("keeps PATHEXT lookup for Windows commands that contain dots", () => {
    const binaryRoot = makeTempDirectory("t3-provider-binary-win-dot-");
    initializeGitRepository(binaryRoot);

    const pathEntry = path.join(binaryRoot, "bin");
    mkdirSync(pathEntry, { recursive: true });
    const binaryPath = path.join(pathEntry, "tool.name.cmd");
    writeFileSync(binaryPath, "@echo off\r\necho code\r\n");
    chmodSync(binaryPath, 0o755);
    runGit(binaryRoot, ["add", "."]);
    runGit(binaryRoot, ["commit", "-m", "add dotted windows binary"]);
    const resolvedBinaryPath = realpathSync.native(binaryPath);
    const resolvedRepositoryRoot = realpathSync.native(binaryRoot);

    const binary = inspectProviderBinary({
      configuredPath: "tool.name",
      envPath: pathEntry,
      platform: "win32",
    });

    expect(binary).toMatchObject({
      configuredPath: "tool.name",
      resolvedPath: resolvedBinaryPath,
      repositoryRoot: resolvedRepositoryRoot,
      branch: "main",
      dirty: false,
    });
    expect(binary?.revision).toMatch(/^[0-9a-f]{7,}$/);
  });

  it("skips PATHEXT lookup when a Windows command already has an executable suffix", () => {
    const binaryRoot = makeTempDirectory("t3-provider-binary-win-ext-");
    initializeGitRepository(binaryRoot);

    const pathEntry = path.join(binaryRoot, "bin");
    mkdirSync(pathEntry, { recursive: true });
    const binaryPath = path.join(pathEntry, "tool.name.exe");
    writeFileSync(binaryPath, "MZ");
    chmodSync(binaryPath, 0o755);
    runGit(binaryRoot, ["add", "."]);
    runGit(binaryRoot, ["commit", "-m", "add executable-suffixed windows binary"]);
    const resolvedBinaryPath = realpathSync.native(binaryPath);
    const resolvedRepositoryRoot = realpathSync.native(binaryRoot);

    const binary = inspectProviderBinary({
      configuredPath: "tool.name.exe",
      envPath: pathEntry,
      platform: "win32",
    });

    expect(binary).toMatchObject({
      configuredPath: "tool.name.exe",
      resolvedPath: resolvedBinaryPath,
      repositoryRoot: resolvedRepositoryRoot,
      branch: "main",
      dirty: false,
    });
    expect(binary?.revision).toMatch(/^[0-9a-f]{7,}$/);
  });

  it("marks repositories with untracked files as dirty", () => {
    const repositoryRoot = makeTempDirectory("t3-provider-binary-untracked-");
    initializeGitRepository(repositoryRoot);

    const binaryPath = path.join(repositoryRoot, "bin", "code");
    mkdirSync(path.dirname(binaryPath), { recursive: true });
    writeFileSync(binaryPath, "#!/bin/sh\necho code\n");
    chmodSync(binaryPath, 0o755);
    runGit(repositoryRoot, ["add", "."]);
    runGit(repositoryRoot, ["commit", "-m", "add test binary"]);
    writeFileSync(path.join(repositoryRoot, "scratch.txt"), "draft\n");
    const resolvedBinaryPath = realpathSync.native(binaryPath);
    const resolvedRepositoryRoot = realpathSync.native(repositoryRoot);

    const binary = inspectProviderBinary({ configuredPath: binaryPath });

    expect(binary).toMatchObject({
      configuredPath: binaryPath,
      resolvedPath: resolvedBinaryPath,
      repositoryRoot: resolvedRepositoryRoot,
      branch: "main",
      dirty: true,
    });
    expect(binary?.revision).toMatch(/^[0-9a-f]{7,}$/);
  });
});
