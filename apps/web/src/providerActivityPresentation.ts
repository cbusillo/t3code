import {
  isToolLifecycleItemType,
  ProviderNativeActivityPayload,
  type ProviderKind,
} from "@t3tools/contracts";
import { Schema } from "effect";

import type { WorkLogEntry } from "./session-logic";

type ProviderNativeActivityPresentation = Pick<
  WorkLogEntry,
  "label" | "tone" | "detail" | "itemType" | "toolTitle" | "changedFiles"
>;

type ProviderNativeActivityPresenter = (
  payload: typeof ProviderNativeActivityPayload.Type,
) => ProviderNativeActivityPresentation;

function normalizeDetail(detail: string | undefined): string | undefined {
  const trimmed = detail?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function extractProviderNativeChangedFiles(
  payload: typeof ProviderNativeActivityPayload.Type,
): ReadonlyArray<string> {
  if (payload.eventType !== "files.persisted") {
    return [];
  }

  const data = payload.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return [];
  }

  const files = "files" in data ? data.files : undefined;
  if (!Array.isArray(files)) {
    return [];
  }

  const changedFiles: string[] = [];
  const seen = new Set<string>();
  for (const entry of files) {
    if (!entry || typeof entry !== "object") {
      continue;
    }
    const filename = "filename" in entry ? entry.filename : undefined;
    if (typeof filename !== "string") {
      continue;
    }
    const trimmed = filename.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    changedFiles.push(trimmed);
  }
  return changedFiles;
}

const defaultPresenter: ProviderNativeActivityPresenter = (payload) => {
  const detail = normalizeDetail(payload.detail);
  const changedFiles = extractProviderNativeChangedFiles(payload);
  return {
    label: payload.label,
    tone: payload.tone === "approval" ? "info" : payload.tone,
    ...(detail ? { detail } : {}),
    ...(changedFiles.length > 0 ? { changedFiles } : {}),
    ...(payload.itemType && isToolLifecycleItemType(payload.itemType)
      ? { itemType: payload.itemType }
      : {}),
  };
};

const providerNativeActivityRegistry: Record<ProviderKind, ProviderNativeActivityPresenter> = {
  codex: defaultPresenter,
  claudeAgent: defaultPresenter,
  everyCode: defaultPresenter,
  cursor: defaultPresenter,
  opencode: defaultPresenter,
};

export function readProviderNativeActivityPresentation(
  payload: unknown,
): ProviderNativeActivityPresentation | null {
  if (!Schema.is(ProviderNativeActivityPayload)(payload)) {
    return null;
  }
  return providerNativeActivityRegistry[payload.provider](payload);
}
