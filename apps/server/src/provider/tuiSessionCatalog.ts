import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";

import type { ServerTuiSessionCatalogEntry } from "@t3tools/contracts";

import { buildEveryCodeResumeCommand } from "./sessionOwnership.js";

const DEFAULT_TUI_SESSION_LIMIT = 12;

interface RawTuiSessionCatalogEntry {
  readonly session_id?: unknown;
  readonly rollout_path?: unknown;
  readonly cwd_real?: unknown;
  readonly cwd_display?: unknown;
  readonly git_project_root?: unknown;
  readonly git_branch?: unknown;
  readonly created_at?: unknown;
  readonly last_event_at?: unknown;
  readonly message_count?: unknown;
  readonly last_user_snippet?: unknown;
  readonly archived?: unknown;
  readonly deleted?: unknown;
}

interface TuiSessionCatalogParseOptions {
  readonly managedWorkingRoots?: ReadonlyArray<string>;
  readonly syntheticReviewSessionIds?: ReadonlySet<string>;
}

interface RawTuiSessionRolloutLine {
  readonly timestamp?: unknown;
  readonly type?: unknown;
  readonly payload?: unknown;
}

interface RawTuiSessionRolloutGit {
  readonly branch?: unknown;
}

interface TuiSessionRolloutScanResult {
  readonly entries: ReadonlyArray<ServerTuiSessionCatalogEntry>;
  readonly syntheticReviewSessionIds: ReadonlySet<string>;
}

const SYNTHETIC_AGENT_BRANCH_PREFIX = "code-code-";
const SYNTHETIC_REVIEW_BRANCH_PREFIX = "auto-review";
const SYNTHETIC_REVIEW_USER_ACTION_MARKER =
  "<user_action>\n  <context>User initiated a review task.";

function asTrimmedString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function asIsoDateTime(value: unknown): string | null {
  const candidate = asTrimmedString(value);
  if (!candidate) {
    return null;
  }
  return Number.isNaN(Date.parse(candidate)) ? null : candidate;
}

function asNonNegativeInteger(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
}

function asBoolean(value: unknown): boolean {
  return value === true;
}

function toPathSegments(value: string | null): ReadonlyArray<string> {
  if (value === null) {
    return [];
  }

  return canonicalizePath(value)
    .split(/[\\/]+/)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
}

const canonicalPathCache = new Map<string, string>();
const gitProjectRootCache = new Map<string, string | null>();

function canonicalizePath(value: string): string {
  const trimmed = value.trim();
  const cached = canonicalPathCache.get(trimmed);
  if (cached) {
    return cached;
  }

  const resolved = resolve(trimmed);
  const canonical = (() => {
    try {
      return realpathSync.native(resolved);
    } catch {
      return resolved;
    }
  })();

  canonicalPathCache.set(trimmed, canonical);
  return canonical;
}

function resolveGitProjectRootFromCwd(cwd: string | null): string | null {
  if (cwd === null) {
    return null;
  }

  const resolvedCwd = resolve(cwd.trim());
  const cached = gitProjectRootCache.get(resolvedCwd);
  if (cached !== undefined) {
    return cached;
  }

  let current = resolvedCwd;
  while (true) {
    if (existsSync(join(current, ".git"))) {
      gitProjectRootCache.set(resolvedCwd, current);
      return current;
    }

    const parent = resolve(current, "..");
    if (parent === current) {
      gitProjectRootCache.set(resolvedCwd, null);
      return null;
    }
    current = parent;
  }
}

function pathStartsWithSegments(
  candidatePathSegments: ReadonlyArray<string>,
  prefixSegments: ReadonlyArray<string>,
): boolean {
  if (candidatePathSegments.length < prefixSegments.length) {
    return false;
  }

  return prefixSegments.every((segment, index) => candidatePathSegments[index] === segment);
}

function readManagedWorkingBranchFromPath(
  value: string | null,
  managedWorkingRoots: ReadonlyArray<string>,
): string | null {
  const pathSegments = toPathSegments(value);
  for (const managedWorkingRoot of managedWorkingRoots) {
    const rootSegments = toPathSegments(managedWorkingRoot);
    if (!pathStartsWithSegments(pathSegments, rootSegments)) {
      continue;
    }

    const relativeSegments = pathSegments.slice(rootSegments.length);
    if (relativeSegments[1] !== "branches") {
      continue;
    }

    return relativeSegments[2] ?? null;
  }

  return null;
}

function startsWithPrefix(value: string | null, prefix: string): boolean {
  return value !== null && value.startsWith(prefix);
}

function shouldFilterTuiSessionCatalogEntry(
  record: RawTuiSessionCatalogEntry,
  options?: TuiSessionCatalogParseOptions,
): boolean {
  const managedWorkingRoots =
    options?.managedWorkingRoots ?? resolveTuiSessionManagedWorkingRoots();
  const branchSegments = [
    readManagedWorkingBranchFromPath(asTrimmedString(record.cwd_real), managedWorkingRoots),
    readManagedWorkingBranchFromPath(asTrimmedString(record.cwd_display), managedWorkingRoots),
    readManagedWorkingBranchFromPath(asTrimmedString(record.git_project_root), managedWorkingRoots),
  ];
  if (branchSegments.some((segment) => startsWithPrefix(segment, SYNTHETIC_AGENT_BRANCH_PREFIX))) {
    return true;
  }

  const sessionId = asTrimmedString(record.session_id);
  if (
    branchSegments.some((segment) => startsWithPrefix(segment, SYNTHETIC_REVIEW_BRANCH_PREFIX)) &&
    sessionId !== null &&
    options?.syntheticReviewSessionIds?.has(sessionId) === true
  ) {
    return true;
  }

  return false;
}

function toCatalogEntry(
  record: RawTuiSessionCatalogEntry,
  options?: TuiSessionCatalogParseOptions,
): ServerTuiSessionCatalogEntry | null {
  if (asBoolean(record.archived) || asBoolean(record.deleted)) {
    return null;
  }

  if (shouldFilterTuiSessionCatalogEntry(record, options)) {
    return null;
  }

  const sessionId = asTrimmedString(record.session_id);
  const rolloutPath = asTrimmedString(record.rollout_path);
  const cwd = asTrimmedString(record.cwd_real) ?? asTrimmedString(record.cwd_display);
  const displayCwd = asTrimmedString(record.cwd_display) ?? cwd;
  const createdAt = asIsoDateTime(record.created_at);
  const lastEventAt = asIsoDateTime(record.last_event_at) ?? createdAt;

  if (!sessionId || !cwd || !displayCwd || !createdAt || !lastEventAt) {
    return null;
  }

  const resumeCommand = buildEveryCodeResumeCommand({
    cwd,
    resumeCursor: { conversationId: sessionId },
  });
  if (!resumeCommand) {
    return null;
  }

  return {
    sessionId,
    ...(rolloutPath ? { rolloutPath } : {}),
    cwd,
    displayCwd,
    ...(asTrimmedString(record.git_project_root)
      ? { gitProjectRoot: asTrimmedString(record.git_project_root) ?? undefined }
      : {}),
    ...(asTrimmedString(record.git_branch)
      ? { gitBranch: asTrimmedString(record.git_branch) ?? undefined }
      : {}),
    createdAt,
    lastEventAt,
    messageCount: asNonNegativeInteger(record.message_count),
    ...(asTrimmedString(record.last_user_snippet)
      ? { lastUserSnippet: asTrimmedString(record.last_user_snippet) ?? undefined }
      : {}),
    resumeCommand,
  };
}

function toCatalogPath(codeHome: string): string {
  return join(codeHome, "sessions", "index", "catalog.jsonl");
}

function toSessionsRoot(codeHome: string): string {
  return join(codeHome, "sessions");
}

export function resolveTuiSessionCatalogPaths(input?: {
  readonly configuredCodeHome?: string;
  readonly envCodeHome?: string;
}): ReadonlyArray<string> {
  const homes = resolveTuiSessionCandidateHomes(input);

  return homes.map(toCatalogPath);
}

export function resolveTuiSessionManagedWorkingRoots(input?: {
  readonly configuredCodeHome?: string;
  readonly envCodeHome?: string;
}): ReadonlyArray<string> {
  return resolveTuiSessionCandidateHomes(input).map((home) => join(home, "working"));
}

export function resolveTuiSessionRolloutRoots(input?: {
  readonly configuredCodeHome?: string;
  readonly envCodeHome?: string;
}): ReadonlyArray<string> {
  return resolveTuiSessionCandidateHomes(input).map(toSessionsRoot);
}

function resolveTuiSessionCandidateHomes(input?: {
  readonly configuredCodeHome?: string;
  readonly envCodeHome?: string;
}): ReadonlyArray<string> {
  const homes = [
    asTrimmedString(input?.configuredCodeHome),
    asTrimmedString(input?.envCodeHome) ?? asTrimmedString(process.env.CODEX_HOME),
    join(homedir(), ".codex"),
    join(homedir(), ".code"),
  ];

  return [...new Set(homes.filter((home): home is string => typeof home === "string"))];
}

export function parseTuiSessionCatalog(
  rawCatalog: string,
  limit = DEFAULT_TUI_SESSION_LIMIT,
  options?: TuiSessionCatalogParseOptions,
): ReadonlyArray<ServerTuiSessionCatalogEntry> {
  return mergeTuiSessionCatalogs([rawCatalog], limit, options);
}

export function mergeTuiSessionCatalogs(
  rawCatalogs: ReadonlyArray<string>,
  limit = DEFAULT_TUI_SESSION_LIMIT,
  options?: TuiSessionCatalogParseOptions,
): ReadonlyArray<ServerTuiSessionCatalogEntry> {
  const normalizedLimit = Math.max(limit, 0);
  if (normalizedLimit === 0) {
    return [];
  }

  const entriesBySessionId = new Map<string, ServerTuiSessionCatalogEntry>();
  const sortedEntries = rawCatalogs
    .flatMap((rawCatalog) => {
      if (rawCatalog.trim().length === 0) {
        return [];
      }

      return rawCatalog.split(/\r?\n/).flatMap((line) => {
        const trimmed = line.trim();
        if (trimmed.length === 0) {
          return [];
        }

        try {
          const parsed = JSON.parse(trimmed) as RawTuiSessionCatalogEntry;
          const entry = toCatalogEntry(parsed, options);
          return entry ? [entry] : [];
        } catch {
          return [];
        }
      });
    })
    .toSorted((left, right) => right.lastEventAt.localeCompare(left.lastEventAt));

  for (const entry of sortedEntries) {
    if (!entriesBySessionId.has(entry.sessionId)) {
      entriesBySessionId.set(entry.sessionId, entry);
    }
  }

  return [...entriesBySessionId.values()].slice(0, normalizedLimit);
}

export function mergeTuiSessionEntries(
  entries: ReadonlyArray<ServerTuiSessionCatalogEntry>,
  limit = DEFAULT_TUI_SESSION_LIMIT,
): ReadonlyArray<ServerTuiSessionCatalogEntry> {
  const normalizedLimit = Math.max(limit, 0);
  if (normalizedLimit === 0) {
    return [];
  }

  const entriesBySessionId = new Map<string, ServerTuiSessionCatalogEntry>();
  const sortedEntries = entries.toSorted((left, right) =>
    right.lastEventAt.localeCompare(left.lastEventAt),
  );

  for (const entry of sortedEntries) {
    const existing = entriesBySessionId.get(entry.sessionId);
    entriesBySessionId.set(
      entry.sessionId,
      mergeTuiSessionEntry(existing ?? entry, existing ? entry : undefined),
    );
  }

  return [...entriesBySessionId.values()].slice(0, normalizedLimit);
}

function mergeTuiSessionEntry(
  preferred: ServerTuiSessionCatalogEntry,
  fallback?: ServerTuiSessionCatalogEntry,
): ServerTuiSessionCatalogEntry {
  if (!fallback) {
    return preferred;
  }

  return {
    sessionId: preferred.sessionId,
    cwd: preferred.cwd,
    displayCwd: preferred.displayCwd,
    createdAt:
      preferred.createdAt.localeCompare(fallback.createdAt) <= 0
        ? preferred.createdAt
        : fallback.createdAt,
    lastEventAt:
      preferred.lastEventAt.localeCompare(fallback.lastEventAt) >= 0
        ? preferred.lastEventAt
        : fallback.lastEventAt,
    messageCount: Math.max(preferred.messageCount, fallback.messageCount),
    resumeCommand: preferred.resumeCommand,
    ...((preferred.rolloutPath ?? fallback.rolloutPath)
      ? { rolloutPath: preferred.rolloutPath ?? fallback.rolloutPath }
      : {}),
    ...((preferred.gitProjectRoot ?? fallback.gitProjectRoot)
      ? { gitProjectRoot: preferred.gitProjectRoot ?? fallback.gitProjectRoot }
      : {}),
    ...((preferred.gitBranch ?? fallback.gitBranch)
      ? { gitBranch: preferred.gitBranch ?? fallback.gitBranch }
      : {}),
    ...((preferred.lastUserSnippet ?? fallback.lastUserSnippet)
      ? { lastUserSnippet: preferred.lastUserSnippet ?? fallback.lastUserSnippet }
      : {}),
  };
}

function extractLastUserSnippetFromRolloutPayload(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") {
    return null;
  }

  const message = payload as {
    readonly type?: unknown;
    readonly role?: unknown;
    readonly content?: unknown;
  };
  if (message.type !== "message" || message.role !== "user" || !Array.isArray(message.content)) {
    return null;
  }

  for (const contentItem of message.content) {
    if (!contentItem || typeof contentItem !== "object") {
      continue;
    }
    const candidate = contentItem as {
      readonly type?: unknown;
      readonly text?: unknown;
    };
    if (candidate.type === "input_text") {
      return asTrimmedString(candidate.text);
    }
  }

  return null;
}

function parseTuiSessionRolloutRecord(
  rawRollout: string,
  rolloutPath: string,
  options?: TuiSessionCatalogParseOptions,
): {
  readonly entry: ServerTuiSessionCatalogEntry | null;
  readonly sessionId: string | null;
  readonly isSyntheticReview: boolean;
} {
  let sessionId: string | null = null;
  let cwd: string | null = null;
  let createdAt: string | null = null;
  let lastEventAt: string | null = null;
  let lastUserSnippet: string | null = null;
  let messageCount = 0;
  let gitBranch: string | null = null;
  let isSyntheticReview = false;

  for (const line of rawRollout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }

    try {
      const parsed = JSON.parse(trimmed) as RawTuiSessionRolloutLine;
      const lineTimestamp = asIsoDateTime(parsed.timestamp);
      if (lineTimestamp && (!lastEventAt || lineTimestamp.localeCompare(lastEventAt) > 0)) {
        lastEventAt = lineTimestamp;
      }
      if (!createdAt && lineTimestamp) {
        createdAt = lineTimestamp;
      }

      if (parsed.type === "session_meta" && parsed.payload && typeof parsed.payload === "object") {
        const meta = parsed.payload as {
          readonly id?: unknown;
          readonly cwd?: unknown;
          readonly timestamp?: unknown;
          readonly git?: RawTuiSessionRolloutGit | unknown;
        };
        sessionId ??= asTrimmedString(meta.id);
        cwd ??= asTrimmedString(meta.cwd);
        createdAt = asIsoDateTime(meta.timestamp) ?? createdAt;
        if (meta.git && typeof meta.git === "object") {
          gitBranch ??= asTrimmedString((meta.git as RawTuiSessionRolloutGit).branch);
        }
        continue;
      }

      if (parsed.type === "response_item") {
        const snippet = extractLastUserSnippetFromRolloutPayload(parsed.payload);
        if (snippet) {
          lastUserSnippet = snippet;
          if (snippet.startsWith(SYNTHETIC_REVIEW_USER_ACTION_MARKER)) {
            isSyntheticReview = true;
          }
        }

        const payloadType =
          parsed.payload && typeof parsed.payload === "object"
            ? (parsed.payload as { readonly type?: unknown }).type
            : null;
        if (payloadType === "message") {
          messageCount += 1;
        }
      }
    } catch {
      continue;
    }
  }

  if (!sessionId || !cwd || !createdAt || !lastEventAt) {
    return { entry: null, sessionId, isSyntheticReview };
  }

  const inferredProjectRoot = resolveGitProjectRootFromCwd(cwd);
  const candidate = {
    session_id: sessionId,
    rollout_path: rolloutPath,
    cwd_real: cwd,
    cwd_display: cwd,
    ...(inferredProjectRoot ? { git_project_root: inferredProjectRoot } : {}),
    ...(gitBranch ? { git_branch: gitBranch } : {}),
    created_at: createdAt,
    last_event_at: lastEventAt,
    message_count: messageCount,
    ...(lastUserSnippet ? { last_user_snippet: lastUserSnippet } : {}),
    archived: false,
    deleted: false,
  } satisfies RawTuiSessionCatalogEntry;

  return {
    entry: toCatalogEntry(candidate, options),
    sessionId,
    isSyntheticReview,
  };
}

export function parseTuiSessionRollout(
  rawRollout: string,
  rolloutPath: string,
  options?: TuiSessionCatalogParseOptions,
): ServerTuiSessionCatalogEntry | null {
  return parseTuiSessionRolloutRecord(rawRollout, rolloutPath, options).entry;
}

function listRecentRolloutFiles(
  rolloutRoots: ReadonlyArray<string>,
  limit?: number,
): ReadonlyArray<{
  readonly absolutePath: string;
  readonly rolloutPath: string;
  readonly modifiedAtMs: number;
}> {
  const candidates = rolloutRoots.flatMap((rolloutRoot) => {
    try {
      return readdirSync(rolloutRoot, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name))
        .map((entry) => {
          const absolutePath = join(entry.parentPath, entry.name);
          const rolloutPath = relative(dirnameSafe(rolloutRoot), absolutePath).replace(/\\/g, "/");
          const modifiedAtMs = (() => {
            try {
              return statSync(absolutePath).mtimeMs;
            } catch {
              return 0;
            }
          })();
          return { absolutePath, rolloutPath, modifiedAtMs };
        });
    } catch {
      return [];
    }
  });

  const sorted = candidates.toSorted((left, right) => right.modifiedAtMs - left.modifiedAtMs);
  return typeof limit === "number" ? sorted.slice(0, Math.max(limit, 0)) : sorted;
}

function dirnameSafe(value: string): string {
  return value.endsWith("/sessions") || value.endsWith("\\sessions")
    ? value.slice(0, -"/sessions".length)
    : resolve(value, "..");
}

export function readRecentTuiSessionRolloutEntries(
  rolloutRoots: ReadonlyArray<string>,
  options?: TuiSessionCatalogParseOptions,
  limit?: number,
): ReadonlyArray<ServerTuiSessionCatalogEntry> {
  return scanRecentTuiSessionRollouts(rolloutRoots, options, limit).entries;
}

export function readSyntheticReviewSessionIdsFromRollouts(
  rolloutRoots: ReadonlyArray<string>,
  options?: TuiSessionCatalogParseOptions,
  limit?: number,
): ReadonlySet<string> {
  return scanRecentTuiSessionRollouts(rolloutRoots, options, limit).syntheticReviewSessionIds;
}

export function scanRecentTuiSessionRollouts(
  rolloutRoots: ReadonlyArray<string>,
  options?: TuiSessionCatalogParseOptions,
  limit?: number,
): TuiSessionRolloutScanResult {
  const parsedEntries: Array<{
    readonly entry: ServerTuiSessionCatalogEntry;
    readonly sessionId: string | null;
  }> = [];
  const sessionIds = new Set<string>();

  for (const { absolutePath, rolloutPath } of listRecentRolloutFiles(rolloutRoots, limit)) {
    try {
      const parsed = parseTuiSessionRolloutRecord(
        readFileSync(absolutePath, "utf8"),
        rolloutPath,
        options,
      );
      if (parsed.entry) {
        parsedEntries.push({
          entry: parsed.entry,
          sessionId: parsed.sessionId,
        });
      }
      if (parsed.isSyntheticReview && parsed.sessionId) {
        sessionIds.add(parsed.sessionId);
      }
    } catch {
      continue;
    }
  }

  return {
    entries: parsedEntries.flatMap((parsedEntry) =>
      parsedEntry.sessionId && sessionIds.has(parsedEntry.sessionId) ? [] : [parsedEntry.entry],
    ),
    syntheticReviewSessionIds: sessionIds,
  };
}
