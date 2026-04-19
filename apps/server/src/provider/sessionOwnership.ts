import type {
  OrchestrationSessionOwnership,
  OrchestrationSessionOwner,
  ProviderKind,
} from "@t3tools/contracts";

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asTrimmedString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

function buildEveryCodeResumeCommand(input: {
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

export function buildSessionOwnership(input: {
  readonly owner: OrchestrationSessionOwner;
  readonly provider: ProviderKind | null;
  readonly cwd?: string;
  readonly resumeCursor?: unknown;
  readonly previous?: OrchestrationSessionOwnership;
}): OrchestrationSessionOwnership {
  return {
    owner: input.owner,
    tuiResumeCommand:
      buildTuiResumeCommand(input) ??
      (input.previous?.owner === input.owner ? input.previous.tuiResumeCommand : null) ??
      null,
  };
}
