const SYSTEM_STATUS_HEADER = "== System Status ==";

function isSectionHeader(line: string): boolean {
  const trimmed = line.trim();
  return /^==[^=].*==$/u.test(trimmed);
}

function isContextHeader(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed === "Context:") {
    return true;
  }

  if (!trimmed.startsWith("Context:")) {
    return false;
  }

  const detail = trimmed.slice("Context:".length).trim().toLowerCase();
  return detail.includes("handoff") || detail.includes("compaction") || detail.includes("summary");
}

function stripLeadingBlankLines(lines: string[], index: number): number {
  let nextIndex = index;
  while (nextIndex < lines.length && lines[nextIndex]?.trim().length === 0) {
    nextIndex += 1;
  }
  return nextIndex;
}

function stripLeadingContextSection(lines: string[], index: number): number {
  const header = lines[index];
  if (!header || !isContextHeader(header)) {
    return index;
  }

  let nextIndex = index + 1;
  if (header.trim() === "Context:") {
    while (nextIndex < lines.length) {
      const trimmed = lines[nextIndex]?.trim() ?? "";
      if (trimmed.length === 0 || isSectionHeader(trimmed)) {
        break;
      }
      nextIndex += 1;
    }
  }

  return stripLeadingBlankLines(lines, nextIndex);
}

function stripLeadingSystemStatusSection(lines: string[], index: number): number {
  const header = lines[index];
  if (!header || header.trim() !== SYSTEM_STATUS_HEADER) {
    return index;
  }

  let nextIndex = index + 1;
  while (nextIndex < lines.length) {
    const trimmed = lines[nextIndex]?.trim() ?? "";
    if (trimmed.length === 0 || isSectionHeader(trimmed)) {
      break;
    }
    nextIndex += 1;
  }

  return stripLeadingBlankLines(lines, nextIndex);
}

export function sanitizeVisibleAssistantText(text: string): string {
  if (text.length === 0) {
    return text;
  }

  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");

  let index = stripLeadingBlankLines(lines, 0);
  let changed = index > 0;

  while (index < lines.length) {
    const nextAfterContext = stripLeadingContextSection(lines, index);
    if (nextAfterContext !== index) {
      index = nextAfterContext;
      changed = true;
      continue;
    }

    const nextAfterSystemStatus = stripLeadingSystemStatusSection(lines, index);
    if (nextAfterSystemStatus !== index) {
      index = nextAfterSystemStatus;
      changed = true;
      continue;
    }

    break;
  }

  if (!changed) {
    return text;
  }

  return lines.slice(index).join("\n");
}
