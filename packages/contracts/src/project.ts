import { Schema } from "effect";
import { PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

const PROJECT_SEARCH_ENTRIES_MAX_LIMIT = 200;
const PROJECT_WRITE_FILE_PATH_MAX_LENGTH = 512;

export const ProjectSearchEntriesInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  query: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  limit: PositiveInt.check(Schema.isLessThanOrEqualTo(PROJECT_SEARCH_ENTRIES_MAX_LIMIT)),
});
export type ProjectSearchEntriesInput = typeof ProjectSearchEntriesInput.Type;

const ProjectEntryKind = Schema.Literals(["file", "directory"]);

export const ProjectEntry = Schema.Struct({
  path: TrimmedNonEmptyString,
  kind: ProjectEntryKind,
  parentPath: Schema.optional(TrimmedNonEmptyString),
});
export type ProjectEntry = typeof ProjectEntry.Type;

export const ProjectSearchEntriesResult = Schema.Struct({
  entries: Schema.Array(ProjectEntry),
  truncated: Schema.Boolean,
});
export type ProjectSearchEntriesResult = typeof ProjectSearchEntriesResult.Type;

export class ProjectSearchEntriesError extends Schema.TaggedErrorClass<ProjectSearchEntriesError>()(
  "ProjectSearchEntriesError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect),
  },
) {}

export const ProjectBrowseDirectoriesInput = Schema.Struct({
  cwd: Schema.optional(TrimmedNonEmptyString),
});
export type ProjectBrowseDirectoriesInput = typeof ProjectBrowseDirectoriesInput.Type;

export const ProjectBrowseDirectoriesEntry = Schema.Struct({
  name: TrimmedNonEmptyString,
  cwd: TrimmedNonEmptyString,
});
export type ProjectBrowseDirectoriesEntry = typeof ProjectBrowseDirectoriesEntry.Type;

export const ProjectBrowseDirectoriesResult = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  homeCwd: TrimmedNonEmptyString,
  parentCwd: Schema.optional(TrimmedNonEmptyString),
  entries: Schema.Array(ProjectBrowseDirectoriesEntry),
  truncated: Schema.Boolean,
});
export type ProjectBrowseDirectoriesResult = typeof ProjectBrowseDirectoriesResult.Type;

export class ProjectBrowseDirectoriesError extends Schema.TaggedErrorClass<ProjectBrowseDirectoriesError>()(
  "ProjectBrowseDirectoriesError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect),
  },
) {}

export const ProjectWriteFileInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  relativePath: TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_WRITE_FILE_PATH_MAX_LENGTH)),
  contents: Schema.String,
});
export type ProjectWriteFileInput = typeof ProjectWriteFileInput.Type;

export const ProjectWriteFileResult = Schema.Struct({
  relativePath: TrimmedNonEmptyString,
});
export type ProjectWriteFileResult = typeof ProjectWriteFileResult.Type;

export class ProjectWriteFileError extends Schema.TaggedErrorClass<ProjectWriteFileError>()(
  "ProjectWriteFileError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect),
  },
) {}
