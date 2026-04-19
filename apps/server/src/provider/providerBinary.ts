import { spawnSync } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

import type { ServerProviderBinary } from "@t3tools/contracts";

interface InspectProviderBinaryInput {
  readonly configuredPath: string;
  readonly cwd?: string;
  readonly envPath?: string;
  readonly platform?: NodeJS.Platform;
}

function hasPathSeparator(value: string): boolean {
  return value.includes("/") || value.includes("\\");
}

function isFile(candidatePath: string): boolean {
  try {
    return statSync(candidatePath).isFile();
  } catch {
    return false;
  }
}

function canonicalizePath(candidatePath: string): string | undefined {
  try {
    return realpathSync.native(candidatePath);
  } catch {
    return existsSync(candidatePath) ? path.resolve(candidatePath) : undefined;
  }
}

function hasWindowsExecutableExtension(
  configuredPath: string,
  extensions: ReadonlyArray<string>,
): boolean {
  const normalizedPath = configuredPath.toLowerCase();
  return extensions.some((extension) => {
    const normalizedExtension = extension.toLowerCase();
    return normalizedExtension.length > 0 && normalizedPath.endsWith(normalizedExtension);
  });
}

function resolvePathCandidate(input: InspectProviderBinaryInput): string | undefined {
  const configuredPath = input.configuredPath;
  if (configuredPath.length === 0) {
    return undefined;
  }

  if (path.isAbsolute(configuredPath) || hasPathSeparator(configuredPath)) {
    const absolutePath = path.isAbsolute(configuredPath)
      ? configuredPath
      : path.resolve(input.cwd ?? process.cwd(), configuredPath);
    return isFile(absolutePath) ? canonicalizePath(absolutePath) : undefined;
  }

  const envPath = input.envPath ?? process.env.PATH ?? "";
  const platform = input.platform ?? process.platform;
  const extensions =
    platform === "win32"
      ? (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
          .split(";")
          .map((value) => value.trim())
          .filter((value) => value.length > 0)
      : [""];

  const envPathEntries = envPath.length > 0 ? envPath.split(path.delimiter) : [];
  for (const directory of envPathEntries) {
    const extensionCandidates =
      platform === "win32" && hasWindowsExecutableExtension(configuredPath, extensions)
        ? [""]
        : extensions;
    for (const extension of extensionCandidates) {
      const candidatePath = path.resolve(
        input.cwd ?? process.cwd(),
        directory,
        `${configuredPath}${extension}`,
      );
      if (!isFile(candidatePath)) {
        continue;
      }
      const resolvedPath = canonicalizePath(candidatePath);
      if (resolvedPath) {
        return resolvedPath;
      }
    }
  }

  return undefined;
}

function findGitRoot(startPath: string): string | undefined {
  let currentPath = startPath;
  while (true) {
    const gitPath = path.join(currentPath, ".git");
    if (existsSync(gitPath)) {
      return currentPath;
    }

    const parentPath = path.dirname(currentPath);
    if (parentPath === currentPath) {
      return undefined;
    }
    currentPath = parentPath;
  }
}

function readGitValue(
  repositoryRoot: string,
  args: ReadonlyArray<string>,
  options?: { readonly allowEmpty?: boolean },
): string | undefined {
  const result = spawnSync("git", ["-C", repositoryRoot, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (result.status !== 0) {
    return undefined;
  }

  const trimmed = options?.allowEmpty ? result.stdout.trim() : result.stdout.trim();
  if (trimmed.length > 0) {
    return trimmed;
  }
  return options?.allowEmpty ? "" : undefined;
}

export function inspectProviderBinary(
  input: InspectProviderBinaryInput,
): ServerProviderBinary | undefined {
  const configuredPath = input.configuredPath;
  if (configuredPath.length === 0) {
    return undefined;
  }

  const binary: {
    configuredPath: string;
    resolvedPath?: string;
    repositoryRoot?: string;
    branch?: string;
    revision?: string;
    dirty?: boolean;
  } = {
    configuredPath,
  };
  const resolvedPath = resolvePathCandidate(input);
  if (!resolvedPath) {
    return binary;
  }

  binary.resolvedPath = resolvedPath;

  const repositoryRoot = findGitRoot(path.dirname(resolvedPath));
  if (!repositoryRoot) {
    return binary;
  }

  binary.repositoryRoot = repositoryRoot;

  const branch = readGitValue(repositoryRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (branch && branch !== "HEAD") {
    binary.branch = branch;
  }

  const revision = readGitValue(repositoryRoot, ["rev-parse", "--short", "HEAD"]);
  if (revision) {
    binary.revision = revision;
  }

  const status = readGitValue(repositoryRoot, ["status", "--porcelain"], {
    allowEmpty: true,
  });
  if (status !== undefined) {
    binary.dirty = status.length > 0;
  }

  return binary;
}
