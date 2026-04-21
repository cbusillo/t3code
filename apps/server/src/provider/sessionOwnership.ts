import type {
  OrchestrationSessionOwnership,
  OrchestrationSessionOwner,
  ProviderKind,
} from "@t3tools/contracts";

export const DEFAULT_SESSION_OWNERSHIP: OrchestrationSessionOwnership = {
  owner: "web",
  tuiResumeCommand: null,
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asTrimmedString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function normalizeSessionOwner(value: unknown): OrchestrationSessionOwner | null {
  const owner = asTrimmedString(value);
  switch (owner) {
    case "client":
    case "web":
      return "web";
    case "tui":
      return "tui";
    default:
      return null;
  }
}

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

export function buildEveryCodeResumeCommand(input: {
  readonly cwd?: string;
  readonly resumeCursor?: unknown;
}): string | null {
  const resumeCursor = asRecord(input.resumeCursor);
  const conversationId = asTrimmedString(resumeCursor?.conversationId);
  if (conversationId === null) {
    return null;
  }

  const parts = ["code", "resume", shellQuote(conversationId)];
  if (typeof input.cwd === "string" && input.cwd.length > 0) {
    parts.push("-C", shellQuote(input.cwd));
  }
  return parts.join(" ");
}

function buildTuiResumeCommand(input: {
  readonly provider: ProviderKind | null;
  readonly cwd?: string;
  readonly resumeCursor?: unknown;
}): string | null {
  if (input.provider !== "everyCode") {
    return null;
  }
  return buildEveryCodeResumeCommand(input);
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
  if (!match) {
    return null;
  }
  const token = match[1];
  if (token === undefined) {
    return null;
  }
  return {
    token,
    rest: match[2] ?? "",
  };
}

export function readEveryCodeConversationIdFromResumeCommand(
  command: string | null | undefined,
): string | null {
  const candidate = asTrimmedString(command);
  if (candidate === null) {
    return null;
  }

  const commandMatch = candidate.match(/^code\s+resume\s+(.*)$/s);
  if (!commandMatch) {
    return null;
  }

  const token = readShellToken(commandMatch[1] ?? "");
  return token?.token ?? null;
}

export function decodeNativeSessionOwnership(
  value: unknown,
): OrchestrationSessionOwnership | undefined {
  const ownership = asRecord(value);
  const owner = normalizeSessionOwner(ownership?.owner);
  if (owner === null) {
    return undefined;
  }

  return {
    owner,
    tuiResumeCommand: asTrimmedString(ownership?.tuiResumeCommand),
  };
}

export function resolveSessionOwnership(
  ownership: OrchestrationSessionOwnership | null | undefined,
): OrchestrationSessionOwnership {
  return ownership ?? DEFAULT_SESSION_OWNERSHIP;
}

export function sessionOwnershipEquals(
  left: OrchestrationSessionOwnership | null | undefined,
  right: OrchestrationSessionOwnership | null | undefined,
): boolean {
  const leftOwnership = resolveSessionOwnership(left);
  const rightOwnership = resolveSessionOwnership(right);
  return (
    leftOwnership.owner === rightOwnership.owner &&
    leftOwnership.tuiResumeCommand === rightOwnership.tuiResumeCommand
  );
}

export function buildSessionOwnership(input: {
  readonly owner: OrchestrationSessionOwner;
  readonly provider: ProviderKind | null;
  readonly cwd?: string;
  readonly resumeCursor?: unknown;
  readonly previous?: OrchestrationSessionOwnership;
}): OrchestrationSessionOwnership {
  const previousTuiResumeCommand =
    input.provider === "everyCode" ? (input.previous?.tuiResumeCommand ?? null) : null;

  return {
    owner: input.owner,
    tuiResumeCommand: buildTuiResumeCommand(input) ?? previousTuiResumeCommand,
  };
}

export function refreshSessionOwnershipCwd(input: {
  readonly ownership: OrchestrationSessionOwnership | undefined;
  readonly provider: ProviderKind | null;
  readonly cwd?: string;
}): OrchestrationSessionOwnership | undefined {
  if (!input.ownership || input.provider !== "everyCode") {
    return input.ownership;
  }

  const conversationId = readEveryCodeConversationIdFromResumeCommand(
    input.ownership.tuiResumeCommand,
  );
  if (conversationId === null) {
    return input.ownership;
  }

  return buildSessionOwnership({
    owner: input.ownership.owner,
    provider: input.provider,
    ...(input.cwd ? { cwd: input.cwd } : {}),
    resumeCursor: { conversationId },
    previous: input.ownership,
  });
}
