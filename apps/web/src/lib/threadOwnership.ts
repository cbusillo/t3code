import type { ThreadSession } from "../types";

type SessionOwnershipLike = Pick<ThreadSession, "ownership"> | null | undefined;

export const DEFAULT_THREAD_OWNERSHIP = {
  owner: "web",
  tuiResumeCommand: null,
} as const;

export function resolveThreadOwnership(session: SessionOwnershipLike) {
  return session?.ownership ?? DEFAULT_THREAD_OWNERSHIP;
}

export function threadOwnershipEquals(
  left: SessionOwnershipLike,
  right: SessionOwnershipLike,
): boolean {
  const leftOwnership = resolveThreadOwnership(left);
  const rightOwnership = resolveThreadOwnership(right);
  return (
    leftOwnership.owner === rightOwnership.owner &&
    leftOwnership.tuiResumeCommand === rightOwnership.tuiResumeCommand
  );
}

export function isTuiOwnedSession(session: SessionOwnershipLike): boolean {
  return resolveThreadOwnership(session).owner === "tui";
}

export function getTuiOwnedThreadMutationTitle(action: string): string {
  return `Take over in web before ${action}.`;
}

export function getTuiOwnedThreadReadOnlyReason(): string {
  return "This thread is currently owned by the TUI. Take over in web to edit here.";
}
