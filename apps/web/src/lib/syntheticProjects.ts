const MANAGED_CODE_HOME_SEGMENTS = new Set([".code", ".codex"]);
const SYNTHETIC_AGENT_BRANCH_PREFIX = "code-code-";

function toPathSegments(value: string): string[] {
  return value
    .trim()
    .split(/[\\/]+/)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
}

function readManagedWorktreeBranchFromPath(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }

  const segments = toPathSegments(value);
  for (let index = 0; index <= segments.length - 5; index += 1) {
    if (!MANAGED_CODE_HOME_SEGMENTS.has(segments[index] ?? "")) {
      continue;
    }
    if (segments[index + 1] !== "working") {
      continue;
    }
    if (segments[index + 3] !== "branches") {
      continue;
    }

    return segments[index + 4] ?? null;
  }

  return null;
}

function readShellToken(value: string): { token: string; rest: string } | null {
  const trimmed = value.trimStart();
  if (trimmed.length === 0) {
    return null;
  }

  const quote = trimmed[0];
  if (quote === "'" || quote === '"') {
    let token = "";
    for (let index = 1; index < trimmed.length; index += 1) {
      const character = trimmed[index];
      if (character === quote) {
        return {
          token,
          rest: trimmed.slice(index + 1),
        };
      }
      if (quote === '"' && character === "\\" && index + 1 < trimmed.length) {
        token += trimmed[index + 1];
        index += 1;
        continue;
      }
      token += character;
    }
    return null;
  }

  const match = trimmed.match(/^(\S+)(.*)$/s);
  if (!match?.[1]) {
    return null;
  }

  return {
    token: match[1],
    rest: match[2] ?? "",
  };
}

function readCwdFromTuiResumeCommand(command: string | null | undefined): string | null {
  const candidate = command?.trim();
  if (!candidate?.startsWith("code resume ")) {
    return null;
  }

  let rest = candidate.slice("code resume ".length);
  const conversationToken = readShellToken(rest);
  if (!conversationToken) {
    return null;
  }
  rest = conversationToken.rest;

  while (true) {
    const flagToken = readShellToken(rest);
    if (!flagToken) {
      return null;
    }
    rest = flagToken.rest;
    if (flagToken.token !== "-C") {
      continue;
    }

    return readShellToken(rest)?.token ?? null;
  }
}

export function isSyntheticManagedProjectPath(value: string | null | undefined): boolean {
  const branch = readManagedWorktreeBranchFromPath(value);
  return branch?.startsWith(SYNTHETIC_AGENT_BRANCH_PREFIX) ?? false;
}

export function isSyntheticManagedThread(input: {
  readonly branch?: string | null | undefined;
  readonly worktreePath?: string | null | undefined;
  readonly tuiResumeCommand?: string | null | undefined;
}): boolean {
  if (input.branch?.startsWith(SYNTHETIC_AGENT_BRANCH_PREFIX) ?? false) {
    return true;
  }

  if (isSyntheticManagedProjectPath(input.worktreePath)) {
    return true;
  }

  return isSyntheticManagedProjectPath(readCwdFromTuiResumeCommand(input.tuiResumeCommand));
}
