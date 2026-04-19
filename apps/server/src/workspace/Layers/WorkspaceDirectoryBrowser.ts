import { homedir } from "node:os";
import fsPromises from "node:fs/promises";

import { Effect, Layer, Path } from "effect";

import {
  WorkspaceDirectoryBrowser,
  WorkspaceDirectoryBrowserError,
  type WorkspaceDirectoryBrowserShape,
} from "../Services/WorkspaceDirectoryBrowser.ts";
import { WorkspacePaths } from "../Services/WorkspacePaths.ts";

const DIRECTORY_LIST_LIMIT = 200;

function compareDirectoryNames(left: string, right: string): number {
  const leftHidden = left.startsWith(".");
  const rightHidden = right.startsWith(".");
  if (leftHidden !== rightHidden) {
    return leftHidden ? 1 : -1;
  }
  return left.localeCompare(right, undefined, { sensitivity: "base", numeric: true });
}

export const makeWorkspaceDirectoryBrowser = Effect.gen(function* () {
  const path = yield* Path.Path;
  const workspacePaths = yield* WorkspacePaths;

  const browseDirectories: WorkspaceDirectoryBrowserShape["browseDirectories"] = Effect.fn(
    "WorkspaceDirectoryBrowser.browseDirectories",
  )(function* (input) {
    const requestedCwd = input.cwd ?? homedir();
    const cwd = yield* workspacePaths.normalizeWorkspaceRoot(requestedCwd).pipe(
      Effect.mapError(
        (cause) =>
          new WorkspaceDirectoryBrowserError({
            cwd: input.cwd,
            operation: "workspaceDirectoryBrowser.normalizeWorkspaceRoot",
            detail: cause.message,
            cause,
          }),
      ),
    );

    const dirents = yield* Effect.tryPromise({
      try: async () => fsPromises.readdir(cwd, { withFileTypes: true }),
      catch: (cause) =>
        new WorkspaceDirectoryBrowserError({
          cwd,
          operation: "workspaceDirectoryBrowser.readDirectory",
          detail: cause instanceof Error ? cause.message : String(cause),
          cause,
        }),
    });

    const directories = dirents
      .filter((entry) => entry.isDirectory())
      .map((entry) => ({
        name: entry.name,
        cwd: path.join(cwd, entry.name),
      }))
      .toSorted((left, right) => compareDirectoryNames(left.name, right.name));
    const parentCwd = path.dirname(cwd);

    return {
      cwd,
      homeCwd: homedir(),
      parentCwd: parentCwd === cwd ? undefined : parentCwd,
      entries: directories.slice(0, DIRECTORY_LIST_LIMIT),
      truncated: directories.length > DIRECTORY_LIST_LIMIT,
    };
  });

  return {
    browseDirectories,
  } satisfies WorkspaceDirectoryBrowserShape;
});

export const WorkspaceDirectoryBrowserLive = Layer.effect(
  WorkspaceDirectoryBrowser,
  makeWorkspaceDirectoryBrowser,
);
