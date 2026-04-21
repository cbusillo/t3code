/**
 * WorkspaceDirectoryBrowser - Effect service contract for browsing server-side
 * directories to choose new projects from the web UI.
 *
 * @module WorkspaceDirectoryBrowser
 */
import { Context, Schema } from "effect";
import type { Effect } from "effect";

import type {
  ProjectBrowseDirectoriesInput,
  ProjectBrowseDirectoriesResult,
} from "@t3tools/contracts";

export class WorkspaceDirectoryBrowserError extends Schema.TaggedErrorClass<WorkspaceDirectoryBrowserError>()(
  "WorkspaceDirectoryBrowserError",
  {
    cwd: Schema.optional(Schema.String),
    operation: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect),
  },
) {}

export interface WorkspaceDirectoryBrowserShape {
  readonly browseDirectories: (
    input: ProjectBrowseDirectoriesInput,
  ) => Effect.Effect<ProjectBrowseDirectoriesResult, WorkspaceDirectoryBrowserError>;
}

export class WorkspaceDirectoryBrowser extends Context.Service<
  WorkspaceDirectoryBrowser,
  WorkspaceDirectoryBrowserShape
>()("t3/workspace/Services/WorkspaceDirectoryBrowser") {}
