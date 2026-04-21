import { randomUUID } from "node:crypto";

import {
  ApprovalRequestId,
  EventId,
  type OrchestrationSessionOwner,
  type OrchestrationSessionOwnership,
  ProviderItemId,
  ProviderRequestKind,
  RuntimeItemId,
  RuntimeRequestId,
  RuntimeTaskId,
  ThreadId,
  TurnId,
  type ProviderApprovalDecision,
  type ProviderRuntimeEvent,
  type ProviderSendTurnInput,
  type ProviderSession,
  type ProviderUserInputAnswers,
  type ThreadTokenUsageSnapshot,
} from "@t3tools/contracts";
import { Effect, FileSystem, Layer, Queue, Stream } from "effect";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import { ServerConfig } from "../../config.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import {
  ProviderAdapterProcessError,
  ProviderAdapterRequestError,
  ProviderAdapterSessionClosedError,
  ProviderAdapterSessionNotFoundError,
  ProviderAdapterValidationError,
  type ProviderAdapterError,
} from "../Errors.ts";
import {
  AppServerClient,
  buildAppServerInitializeParams,
  type JsonRpcNotification,
  type JsonRpcRequest,
} from "../appServerClient.ts";
import { probeEveryCodeTurnStartSupport } from "../everyCodeAppServer.ts";
import { getProviderAdapterCapabilities } from "../providerCapabilities.ts";
import { EveryCodeAdapter, type EveryCodeAdapterShape } from "../Services/EveryCodeAdapter.ts";
import { decodeNativeSessionOwnership } from "../sessionOwnership.ts";
import { type EventNdjsonLogger, makeEventNdjsonLogger } from "./EventNdjsonLogger.ts";

const PROVIDER = "everyCode" as const;

type EveryCodeApprovalDecision =
  | "accept"
  | "acceptForSession"
  | "decline"
  | "cancel"
  | "approved"
  | "approved_for_session"
  | "denied"
  | "abort";

interface EveryCodeResumeCursor {
  readonly conversationId?: string;
  readonly rolloutPath?: string;
}

interface PendingApprovalRequest {
  readonly requestId: ApprovalRequestId;
  readonly jsonRpcId: string | number;
  readonly requestKind: ProviderRequestKind;
  readonly requestType: "command_execution_approval" | "file_change_approval";
  readonly legacyDecisionShape: boolean;
  readonly turnId?: TurnId;
  readonly itemId?: ProviderItemId;
}

interface PendingUserInputRequest {
  readonly requestId: ApprovalRequestId;
  readonly jsonRpcId: string | number;
  readonly turnId?: TurnId;
  readonly itemId?: ProviderItemId;
}

interface EveryCodeSessionContext {
  session: ProviderSession;
  client: AppServerClient;
  conversationId: string;
  rolloutPath?: string;
  subscriptionId?: string;
  pendingApprovals: Map<ApprovalRequestId, PendingApprovalRequest>;
  pendingUserInputs: Map<ApprovalRequestId, PendingUserInputRequest>;
  supportsTurnStart: boolean;
  stopping: boolean;
}

export interface EveryCodeAdapterLiveOptions {
  readonly nativeEventLogPath?: string;
  readonly nativeEventLogger?: EventNdjsonLogger;
}

type EveryCodeCanonicalItemType = Extract<
  ProviderRuntimeEvent,
  { type: "item.started" }
>["payload"]["itemType"];

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

function asArray(value: unknown): ReadonlyArray<unknown> | undefined {
  return Array.isArray(value) ? value : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function nonEmptyTrimmed(value: unknown): string | undefined {
  const candidate = asString(value)?.trim();
  return candidate ? candidate : undefined;
}

function asTurnId(value: unknown): TurnId | undefined {
  const turnId = nonEmptyTrimmed(value);
  return turnId ? TurnId.make(turnId) : undefined;
}

function asRuntimeItemId(value: unknown): RuntimeItemId | undefined {
  const itemId = nonEmptyTrimmed(value);
  return itemId ? RuntimeItemId.make(itemId) : undefined;
}

function readStringArray(value: unknown): string[] {
  return asArray(value)?.filter((entry): entry is string => typeof entry === "string") ?? [];
}

function formatCommandSummary(value: unknown): string | undefined {
  const command = readStringArray(value);
  return command.length > 0 ? command.join(" ") : undefined;
}

function parseDurationSeconds(value: unknown): number | undefined {
  const duration = nonEmptyTrimmed(value);
  if (!duration) {
    return undefined;
  }

  const directSeconds = Number(duration);
  if (Number.isFinite(directSeconds)) {
    return directSeconds;
  }

  const suffixMatch = duration.match(/^(\d+(?:\.\d+)?)(ms|s)$/i);
  if (suffixMatch) {
    const amount = Number(suffixMatch[1]);
    if (!Number.isFinite(amount)) {
      return undefined;
    }
    return suffixMatch[2]?.toLowerCase() === "ms" ? amount / 1000 : amount;
  }

  return undefined;
}

function normalizeEveryCodeItemType(raw: unknown): string {
  const type = asString(raw);
  if (!type) {
    return "item";
  }

  return type
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[._/-]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function toEveryCodeCanonicalItemType(raw: unknown): EveryCodeCanonicalItemType {
  const type = normalizeEveryCodeItemType(raw);
  if (type.includes("user")) {
    return "user_message";
  }
  if (type.includes("agent message") || type.includes("assistant")) {
    return "assistant_message";
  }
  if (type.includes("reasoning") || type.includes("thought")) {
    return "reasoning";
  }
  if (type.includes("plan") || type.includes("todo")) {
    return "plan";
  }
  if (type.includes("command")) {
    return "command_execution";
  }
  if (type.includes("file change") || type.includes("patch") || type.includes("edit")) {
    return "file_change";
  }
  if (type.includes("mcp")) {
    return "mcp_tool_call";
  }
  if (type.includes("dynamic tool")) {
    return "dynamic_tool_call";
  }
  if (type.includes("collab")) {
    return "collab_agent_tool_call";
  }
  if (type.includes("web search")) {
    return "web_search";
  }
  if (type.includes("image")) {
    return "image_view";
  }
  if (type.includes("review entered")) {
    return "review_entered";
  }
  if (type.includes("review exited")) {
    return "review_exited";
  }
  if (type.includes("compact")) {
    return "context_compaction";
  }
  if (type.includes("error")) {
    return "error";
  }
  return "unknown";
}

function everyCodeItemTitle(itemType: EveryCodeCanonicalItemType): string | undefined {
  switch (itemType) {
    case "assistant_message":
      return "Assistant message";
    case "user_message":
      return "User message";
    case "reasoning":
      return "Reasoning";
    case "plan":
      return "Plan";
    case "command_execution":
      return "Ran command";
    case "file_change":
      return "File change";
    case "mcp_tool_call":
      return "MCP tool call";
    case "dynamic_tool_call":
      return "Tool call";
    case "web_search":
      return "Web search";
    case "image_view":
      return "Image view";
    case "context_compaction":
      return "Context compaction";
    case "error":
      return "Error";
    default:
      return undefined;
  }
}

function readEveryCodeTextLikeList(value: unknown): string | undefined {
  const entries = asArray(value) ?? [];
  const collected = entries
    .map((entry) => {
      if (typeof entry === "string") {
        return entry.trim();
      }
      const record = asObject(entry);
      return nonEmptyTrimmed(record?.text);
    })
    .filter((entry): entry is string => entry !== undefined && entry.length > 0);

  return collected.length > 0 ? collected.join("\n") : undefined;
}

function readEveryCodeUserInputDetail(value: unknown): string | undefined {
  const content = asArray(value) ?? [];
  for (const entry of content) {
    const input = asObject(entry);
    if (!input) {
      continue;
    }

    const type = nonEmptyTrimmed(input.type);
    if (type === "text") {
      const text = nonEmptyTrimmed(input.text);
      if (text) {
        return text;
      }
      continue;
    }

    if (type === "image") {
      const imageUrl = nonEmptyTrimmed(input.image_url ?? input.url);
      if (imageUrl) {
        return imageUrl;
      }
      continue;
    }

    if (type === "local_image" || type === "localImage") {
      const path = nonEmptyTrimmed(input.path);
      if (path) {
        return path;
      }
      continue;
    }

    const name = nonEmptyTrimmed(input.name);
    if (name) {
      return name;
    }
  }

  return undefined;
}

function readEveryCodeTurnItemDetail(
  item: Record<string, unknown>,
  itemType: EveryCodeCanonicalItemType,
): string | undefined {
  switch (itemType) {
    case "assistant_message":
      return readEveryCodeTextLikeList(item.content) ?? nonEmptyTrimmed(item.text);
    case "user_message":
      return readEveryCodeUserInputDetail(item.content);
    case "plan":
      return nonEmptyTrimmed(item.text);
    case "reasoning":
      return (
        readEveryCodeTextLikeList(item.summary_text ?? item.summary) ??
        readEveryCodeTextLikeList(item.raw_content ?? item.content)
      );
    case "command_execution":
      return nonEmptyTrimmed(item.command) ?? nonEmptyTrimmed(item.aggregatedOutput);
    case "mcp_tool_call":
      return summarizeMcpInvocation(item);
    case "web_search":
      return nonEmptyTrimmed(item.query);
    case "review_entered":
    case "review_exited":
      return nonEmptyTrimmed(item.review);
    default:
      return (
        nonEmptyTrimmed(item.text) ??
        nonEmptyTrimmed(item.command) ??
        nonEmptyTrimmed(item.query) ??
        nonEmptyTrimmed(item.path) ??
        nonEmptyTrimmed(item.title) ??
        nonEmptyTrimmed(item.summary)
      );
  }
}

function readEveryCodeTurnItem(value: unknown) {
  const item = asObject(value);
  if (!item) {
    return undefined;
  }

  const itemType = toEveryCodeCanonicalItemType(item.type);
  return {
    itemId: asRuntimeItemId(item.id),
    itemType,
    title: everyCodeItemTitle(itemType),
    detail: readEveryCodeTurnItemDetail(item, itemType),
    data: item,
  };
}

function readFunctionCallOutputDetail(value: unknown): string | undefined {
  const output = asObject(value);
  const body = output?.body ?? value;
  if (typeof body === "string") {
    return nonEmptyTrimmed(body);
  }
  return readEveryCodeTextLikeList(body);
}

function toEveryCodeRawResponseItemType(item: Record<string, unknown>): EveryCodeCanonicalItemType {
  const type = nonEmptyTrimmed(item.type);
  switch (type) {
    case "message": {
      const role = nonEmptyTrimmed(item.role)?.toLowerCase();
      return role === "user" ? "user_message" : "assistant_message";
    }
    case "reasoning":
      return "reasoning";
    case "local_shell_call":
      return "command_execution";
    case "function_call":
    case "function_call_output":
    case "custom_tool_call":
    case "custom_tool_call_output":
    case "tool_search_call":
    case "tool_search_output":
      return "dynamic_tool_call";
    case "web_search_call":
      return "web_search";
    case "image_generation_call":
      return "image_view";
    case "ghost_snapshot":
    case "compaction_summary":
      return "context_compaction";
    default:
      return toEveryCodeCanonicalItemType(type);
  }
}

function readEveryCodeRawResponseItemDetail(
  item: Record<string, unknown>,
  itemType: EveryCodeCanonicalItemType,
): string | undefined {
  const rawType = nonEmptyTrimmed(item.type);
  switch (rawType) {
    case "message":
      return readEveryCodeTextLikeList(item.content);
    case "reasoning":
      return readEveryCodeTextLikeList(item.summary) ?? readEveryCodeTextLikeList(item.content);
    case "local_shell_call":
      return formatCommandSummary(asObject(item.action)?.command);
    case "function_call":
      return (
        [nonEmptyTrimmed(item.namespace), nonEmptyTrimmed(item.name)]
          .filter((entry): entry is string => entry !== undefined)
          .join(".") || nonEmptyTrimmed(item.arguments)
      );
    case "custom_tool_call":
      return nonEmptyTrimmed(item.name) ?? nonEmptyTrimmed(item.input);
    case "function_call_output":
    case "custom_tool_call_output":
      return readFunctionCallOutputDetail(item.output);
    case "tool_search_call":
      return nonEmptyTrimmed(item.execution);
    case "tool_search_output":
      return nonEmptyTrimmed(item.execution);
    case "web_search_call": {
      const action = asObject(item.action);
      const queries = readStringArray(action?.queries).join("\n");
      return (
        nonEmptyTrimmed(queries) ??
        nonEmptyTrimmed(action?.query) ??
        nonEmptyTrimmed(action?.url) ??
        nonEmptyTrimmed(action?.pattern)
      );
    }
    case "image_generation_call":
      return nonEmptyTrimmed(item.revised_prompt);
    default:
      return readEveryCodeTurnItemDetail(item, itemType);
  }
}

function readEveryCodeRawResponseItem(value: unknown) {
  const item = asObject(value);
  if (!item) {
    return undefined;
  }

  const itemType = toEveryCodeRawResponseItemType(item);
  return {
    itemId: asRuntimeItemId(item.id ?? item.call_id ?? item.callId),
    itemType,
    title: everyCodeItemTitle(itemType),
    detail: readEveryCodeRawResponseItemDetail(item, itemType),
    data: item,
  };
}

function summarizeEveryCodeReviewEntry(value: unknown): string | undefined {
  const review = asObject(value);
  if (!review) {
    return undefined;
  }

  const target = asObject(review.target);
  const targetSummary = (() => {
    const targetType = nonEmptyTrimmed(target?.type);
    switch (targetType) {
      case "custom":
        return nonEmptyTrimmed(target?.instructions ?? target?.prompt);
      case "baseBranch":
        return nonEmptyTrimmed(target?.branch);
      case "commit":
        return nonEmptyTrimmed(target?.title) ?? nonEmptyTrimmed(target?.sha);
      case "uncommittedChanges":
        return "Uncommitted changes";
      default:
        return undefined;
    }
  })();

  return (
    nonEmptyTrimmed(review.user_facing_hint) ??
    targetSummary ??
    nonEmptyTrimmed(review.prompt) ??
    nonEmptyTrimmed(asObject(review.review_output)?.overall_explanation)
  );
}

const EVERY_CODE_HOOK_METADATA = {
  session_start: {
    hookName: "SessionStart",
    hookEvent: "session.start",
  },
  session_end: {
    hookName: "SessionEnd",
    hookEvent: "session.end",
  },
  tool_before: {
    hookName: "ToolBefore",
    hookEvent: "tool.before",
  },
  tool_after: {
    hookName: "ToolAfter",
    hookEvent: "tool.after",
  },
  file_before_write: {
    hookName: "FileBeforeWrite",
    hookEvent: "file.before_write",
  },
  file_after_write: {
    hookName: "FileAfterWrite",
    hookEvent: "file.after_write",
  },
} as const;

type EveryCodeHookSlug = keyof typeof EVERY_CODE_HOOK_METADATA;

function readEveryCodeHook(callId: unknown) {
  const normalizedCallId = nonEmptyTrimmed(callId);
  if (!normalizedCallId) {
    return undefined;
  }

  const match = normalizedCallId.match(
    /_hook_(session_start|session_end|tool_before|tool_after|file_before_write|file_after_write)_\d+$/,
  );
  const slug = match?.[1] as EveryCodeHookSlug | undefined;
  if (!slug) {
    return undefined;
  }

  return {
    hookId: normalizedCallId,
    ...EVERY_CODE_HOOK_METADATA[slug],
  };
}

function summarizeMcpInvocation(value: unknown): string | undefined {
  const invocation = asObject(value);
  const server = nonEmptyTrimmed(invocation?.server);
  const tool = nonEmptyTrimmed(invocation?.tool);
  if (server && tool) {
    return `${server}/${tool}`;
  }
  return server ?? tool;
}

function summarizePatchApply(count: number): string {
  return count === 1 ? "Applying patch to 1 file" : `Applying patch to ${String(count)} files`;
}

function toRuntimePlanStepStatus(
  value: unknown,
): "pending" | "inProgress" | "completed" | undefined {
  switch (value) {
    case "pending":
      return "pending";
    case "inProgress":
    case "in_progress":
      return "inProgress";
    case "completed":
      return "completed";
    default:
      return undefined;
  }
}

function readRuntimePlan(value: unknown) {
  return (asArray(value) ?? [])
    .map((entry) => {
      const step = asObject(entry);
      const text = nonEmptyTrimmed(step?.step);
      const status = toRuntimePlanStepStatus(step?.status);
      if (!text || !status) {
        return undefined;
      }
      return {
        step: text,
        status,
      };
    })
    .filter(
      (
        entry,
      ): entry is {
        step: string;
        status: "pending" | "inProgress" | "completed";
      } => entry !== undefined,
    );
}

function readPatchApplyFiles(changes: unknown) {
  const record = asObject(changes);
  if (!record) {
    return [];
  }

  return Object.keys(record)
    .map((filename) => filename.trim())
    .filter((filename) => filename.length > 0)
    .map((filename) => ({
      filename,
      fileId: filename,
    }));
}

function mapRuntimeModeToEveryCodeSettings(
  runtimeMode: ProviderSession["runtimeMode"],
  cwd: string,
) {
  switch (runtimeMode) {
    case "approval-required":
      return {
        approvalPolicy: "untrusted" as const,
        sandbox: "read-only" as const,
        sandboxPolicy: { type: "read-only" } as const,
      };
    case "auto-accept-edits":
      return {
        approvalPolicy: "on-request" as const,
        sandbox: "workspace-write" as const,
        sandboxPolicy: {
          type: "workspace-write" as const,
          writable_roots: [cwd],
          network_access: true,
          exclude_tmpdir_env_var: false,
          exclude_slash_tmp: false,
          allow_git_writes: true,
        },
      };
    case "full-access":
    default:
      return {
        approvalPolicy: "never" as const,
        sandbox: "danger-full-access" as const,
        sandboxPolicy: { type: "danger-full-access" } as const,
      };
  }
}

function makeEveryCodeNewConversationParams(input: {
  readonly model?: string;
  readonly cwd: string;
  readonly runtimeMode: ProviderSession["runtimeMode"];
}) {
  const runtimeSettings = mapRuntimeModeToEveryCodeSettings(input.runtimeMode, input.cwd);
  return {
    model: input.model ?? null,
    modelProvider: null,
    profile: null,
    cwd: input.cwd,
    approvalPolicy: runtimeSettings.approvalPolicy,
    sandbox: runtimeSettings.sandbox,
    config: null,
    baseInstructions: null,
    developerInstructions: null,
    compactPrompt: null,
    includeApplyPatchTool: null,
  };
}

function makeEveryCodeV2SandboxPolicy(runtimeMode: ProviderSession["runtimeMode"], cwd: string) {
  switch (runtimeMode) {
    case "approval-required":
      return { type: "readOnly" } as const;
    case "auto-accept-edits":
      return {
        type: "workspaceWrite" as const,
        writableRoots: [cwd],
        networkAccess: true,
        excludeTmpdirEnvVar: false,
        excludeSlashTmp: false,
      };
    case "full-access":
    default:
      return { type: "dangerFullAccess" } as const;
  }
}

function makeEveryCodeV2CollaborationMode(input: {
  readonly interactionMode?: ProviderSendTurnInput["interactionMode"];
  readonly model: string;
  readonly effort?: string;
}) {
  if (input.interactionMode !== "plan") {
    return undefined;
  }
  return {
    mode: "plan",
    settings: {
      model: input.model,
      reasoning_effort: input.effort ?? null,
      developer_instructions: null,
    },
  };
}

function readTurnStartResponseTurnId(response: unknown): TurnId | undefined {
  const responseRecord = asObject(response);
  const turn = asObject(responseRecord?.turn);
  return asTurnId(turn?.id ?? responseRecord?.turnId);
}

function readResumeCursor(value: unknown): EveryCodeResumeCursor | undefined {
  const cursor = asObject(value);
  if (!cursor) {
    return undefined;
  }

  const conversationId = nonEmptyTrimmed(cursor.conversationId);
  const rolloutPath = nonEmptyTrimmed(cursor.rolloutPath);
  if (!conversationId && !rolloutPath) {
    return undefined;
  }

  return {
    ...(conversationId ? { conversationId } : {}),
    ...(rolloutPath ? { rolloutPath } : {}),
  };
}

function makeResumeCursor(context: EveryCodeSessionContext): EveryCodeResumeCursor {
  return {
    conversationId: context.conversationId,
    ...(context.rolloutPath ? { rolloutPath: context.rolloutPath } : {}),
  };
}

function toAppServerThreadOwner(owner: OrchestrationSessionOwner): "client" | "tui" {
  return owner === "tui" ? "tui" : "client";
}

function readSessionOwnershipFromThreadResult(
  value: unknown,
): OrchestrationSessionOwnership | undefined {
  const response = asObject(value);
  const thread = asObject(response?.thread);
  return decodeNativeSessionOwnership(thread?.ownership);
}

function normalizeEveryCodeTokenUsage(value: unknown): ThreadTokenUsageSnapshot | undefined {
  const info = asObject(value);
  const totalUsage = asObject(info?.total_token_usage ?? info?.total);
  const lastUsage = asObject(info?.last_token_usage ?? info?.last);

  const totalProcessedTokens =
    asNumber(totalUsage?.total_tokens) ?? asNumber(totalUsage?.totalTokens);
  const usedTokens =
    asNumber(lastUsage?.total_tokens) ?? asNumber(lastUsage?.totalTokens) ?? totalProcessedTokens;
  if (usedTokens === undefined || usedTokens <= 0) {
    return undefined;
  }

  const maxTokens = asNumber(info?.model_context_window) ?? asNumber(info?.modelContextWindow);
  const inputTokens = asNumber(lastUsage?.input_tokens) ?? asNumber(lastUsage?.inputTokens);
  const cachedInputTokens =
    asNumber(lastUsage?.cached_input_tokens) ?? asNumber(lastUsage?.cachedInputTokens);
  const outputTokens = asNumber(lastUsage?.output_tokens) ?? asNumber(lastUsage?.outputTokens);
  const reasoningOutputTokens =
    asNumber(lastUsage?.reasoning_output_tokens) ?? asNumber(lastUsage?.reasoningOutputTokens);

  return {
    usedTokens,
    ...(totalProcessedTokens !== undefined && totalProcessedTokens > usedTokens
      ? { totalProcessedTokens }
      : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
    ...(usedTokens !== undefined ? { lastUsedTokens: usedTokens } : {}),
    ...(inputTokens !== undefined ? { lastInputTokens: inputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { lastCachedInputTokens: cachedInputTokens } : {}),
    ...(outputTokens !== undefined ? { lastOutputTokens: outputTokens } : {}),
    ...(reasoningOutputTokens !== undefined
      ? { lastReasoningOutputTokens: reasoningOutputTokens }
      : {}),
    compactsAutomatically: true,
  };
}

function everyCodeContentStreamKindFromMethod(
  method: string,
):
  | "assistant_text"
  | "reasoning_text"
  | "reasoning_summary_text"
  | "plan_text"
  | "command_output"
  | "file_change_output" {
  switch (method) {
    case "item/reasoning/textDelta":
      return "reasoning_text";
    case "item/reasoning/summaryTextDelta":
      return "reasoning_summary_text";
    case "item/commandExecution/outputDelta":
      return "command_output";
    case "item/fileChange/outputDelta":
      return "file_change_output";
    case "item/plan/delta":
      return "plan_text";
    default:
      return "assistant_text";
  }
}

function ignoredEveryCodeNotificationReason(method: string): string | undefined {
  switch (method) {
    case "app/list/updated":
      return "Canonical provider runtime contracts do not expose app-list state yet.";
    case "codex/event/user_message":
      return "User messages are already recorded from the outbound turn command.";
    case "codex/event/auto_context_check":
      return "Only completed context compaction currently has a canonical state surface.";
    case "codex/event/agent_reasoning_section_break":
      return "Reasoning section boundaries do not have a stable canonical UI surface yet.";
    case "codex/event/get_history_entry_response":
    case "codex/event/mcp_list_tools_response":
    case "codex/event/list_custom_prompts_response":
    case "codex/event/list_skills_response":
    case "codex/event/list_remote_skills_response":
      return "Request/response payloads are handled by command callers, not runtime projection.";
    default:
      return undefined;
  }
}

function unsupportedLegacyCallbackWarning(method: string): string | undefined {
  switch (method) {
    case "codex/event/exec_approval_request":
      return "Legacy exec approval notifications cannot be answered by T3 Code.";
    case "codex/event/apply_patch_approval_request":
      return "Legacy patch approval notifications cannot be answered by T3 Code.";
    case "codex/event/request_user_input":
      return "Legacy user-input notifications cannot be answered by T3 Code.";
    case "codex/event/dynamic_tool_call_request":
      return "Legacy dynamic tool-call notifications cannot be answered by T3 Code.";
    case "codex/event/elicitation_request":
      return "Legacy MCP elicitation notifications cannot be answered by T3 Code.";
    default:
      return undefined;
  }
}

function everyCodeLegacyInfoMessage(
  method: string,
  msg: Record<string, unknown> | undefined,
): string | undefined {
  switch (method) {
    case "codex/event/background_event":
      return nonEmptyTrimmed(msg?.message);
    case "codex/event/thread_rolled_back": {
      const count = asNumber(msg?.num_turns);
      if (count === undefined) {
        return "Thread rolled back.";
      }
      return count === 1 ? "Rolled back 1 user turn." : `Rolled back ${String(count)} user turns.`;
    }
    case "codex/event/undo_started":
      return nonEmptyTrimmed(msg?.message) ?? "Undo started.";
    case "codex/event/undo_completed": {
      const success = asBoolean(msg?.success);
      return (
        nonEmptyTrimmed(msg?.message) ?? (success === false ? "Undo failed." : "Undo completed.")
      );
    }
    case "codex/event/remote_skill_downloaded": {
      const name = nonEmptyTrimmed(msg?.name);
      const path = nonEmptyTrimmed(msg?.path);
      if (name && path) {
        return `Remote skill downloaded: ${name} (${path})`;
      }
      return name ? `Remote skill downloaded: ${name}` : "Remote skill downloaded.";
    }
    case "codex/event/skills_update_available":
      return "Skill updates available.";
    case "codex/event/shutdown_complete":
      return "Provider shutdown completed.";
    default:
      return undefined;
  }
}

function readEveryCodeAgentStatusDetail(status: unknown): string | undefined {
  const text = nonEmptyTrimmed(status);
  if (text) {
    return text.replace(/_/g, " ");
  }

  const record = asObject(status);
  const completed = nonEmptyTrimmed(record?.completed);
  if (completed) {
    return `completed: ${completed}`;
  }
  if (record && Object.prototype.hasOwnProperty.call(record, "completed")) {
    return "completed";
  }
  const errored = nonEmptyTrimmed(record?.errored);
  if (errored) {
    return `error: ${errored}`;
  }
  return undefined;
}

function readEveryCodeCollabDetail(msg: Record<string, unknown> | undefined): string | undefined {
  const details = [
    nonEmptyTrimmed(msg?.prompt),
    nonEmptyTrimmed(msg?.receiver_thread_id)
      ? `receiver: ${String(nonEmptyTrimmed(msg?.receiver_thread_id))}`
      : undefined,
    nonEmptyTrimmed(msg?.new_thread_id)
      ? `new thread: ${String(nonEmptyTrimmed(msg?.new_thread_id))}`
      : undefined,
    readEveryCodeAgentStatusDetail(msg?.status),
  ].filter((entry): entry is string => entry !== undefined);

  return details.length > 0 ? details.join("\n") : undefined;
}

function everyCodeCollabTitle(method: string): string {
  switch (method) {
    case "codex/event/collab_agent_spawn_begin":
      return "Collab agent spawn started";
    case "codex/event/collab_agent_spawn_end":
      return "Collab agent spawn completed";
    case "codex/event/collab_agent_interaction_begin":
      return "Collab agent interaction started";
    case "codex/event/collab_agent_interaction_end":
      return "Collab agent interaction completed";
    case "codex/event/collab_waiting_begin":
      return "Collab agent wait started";
    case "codex/event/collab_waiting_end":
      return "Collab agent wait completed";
    case "codex/event/collab_close_begin":
      return "Collab agent close started";
    case "codex/event/collab_close_end":
      return "Collab agent close completed";
    case "codex/event/collab_resume_begin":
      return "Collab agent resume started";
    case "codex/event/collab_resume_end":
      return "Collab agent resume completed";
    default:
      return "Collab agent";
  }
}

function toEveryCodeRuntimeTurnState(
  value: unknown,
): "completed" | "failed" | "interrupted" | "cancelled" {
  switch (value) {
    case "failed":
      return "failed";
    case "interrupted":
      return "interrupted";
    case "cancelled":
      return "cancelled";
    default:
      return "completed";
  }
}

function pendingRequestKind(method: string): ProviderRequestKind | undefined {
  switch (method) {
    case "item/commandExecution/requestApproval":
    case "execCommandApproval":
      return "command";
    case "item/fileChange/requestApproval":
    case "applyPatchApproval":
      return "file-change";
    default:
      return undefined;
  }
}

function pendingRequestType(method: string): PendingApprovalRequest["requestType"] | undefined {
  switch (method) {
    case "item/commandExecution/requestApproval":
    case "execCommandApproval":
      return "command_execution_approval";
    case "item/fileChange/requestApproval":
    case "applyPatchApproval":
      return "file_change_approval";
    default:
      return undefined;
  }
}

function toEveryCodeDecision(
  decision: ProviderApprovalDecision,
  legacyDecisionShape: boolean,
): EveryCodeApprovalDecision {
  if (!legacyDecisionShape) {
    return decision;
  }

  switch (decision) {
    case "accept":
      return "approved";
    case "acceptForSession":
      return "approved_for_session";
    case "decline":
      return "denied";
    case "cancel":
      return "abort";
  }
}

function toCanonicalUserInputAnswers(answers: ProviderUserInputAnswers): Record<string, unknown> {
  const normalizedEntries: Array<readonly [string, { answers: string[] }]> = [];

  for (const [questionId, value] of Object.entries(answers)) {
    if (typeof value === "string") {
      normalizedEntries.push([questionId, { answers: [value] }]);
      continue;
    }

    if (Array.isArray(value)) {
      const normalized = value.filter((entry): entry is string => typeof entry === "string");
      normalizedEntries.push([questionId, { answers: normalized }]);
      continue;
    }

    const answerObject = asObject(value);
    const answerList = asArray(answerObject?.answers)?.filter(
      (entry): entry is string => typeof entry === "string",
    );
    if (!answerList) {
      continue;
    }

    normalizedEntries.push([questionId, { answers: answerList }]);
  }

  return Object.fromEntries(normalizedEntries);
}

function asProviderAdapterError(cause: unknown): ProviderAdapterError | undefined {
  const tag = asObject(cause)?._tag;
  return tag === "ProviderAdapterValidationError" ||
    tag === "ProviderAdapterSessionNotFoundError" ||
    tag === "ProviderAdapterSessionClosedError" ||
    tag === "ProviderAdapterRequestError" ||
    tag === "ProviderAdapterProcessError"
    ? (cause as ProviderAdapterError)
    : undefined;
}

function toUserInputQuestions(payload: Record<string, unknown> | undefined) {
  const questions = asArray(payload?.questions);
  if (!questions) {
    return undefined;
  }

  const parsedQuestions = questions
    .map((entry) => {
      const question = asObject(entry);
      if (!question) return undefined;
      const options = asArray(question.options)
        ?.map((option) => {
          const optionRecord = asObject(option);
          if (!optionRecord) return undefined;
          const label = nonEmptyTrimmed(optionRecord.label);
          const description = nonEmptyTrimmed(optionRecord.description);
          if (!label || !description) {
            return undefined;
          }
          return { label, description };
        })
        .filter((option): option is { label: string; description: string } => option !== undefined);
      const id = nonEmptyTrimmed(question.id);
      const header = nonEmptyTrimmed(question.header);
      const prompt = nonEmptyTrimmed(question.question);
      if (!id || !header || !prompt || !options || options.length === 0) {
        return undefined;
      }

      return {
        id,
        header,
        question: prompt,
        options,
        multiSelect: question.multiSelect === true,
      };
    })
    .filter(
      (
        question,
      ): question is {
        id: string;
        header: string;
        question: string;
        options: Array<{ label: string; description: string }>;
        multiSelect: boolean;
      } => question !== undefined,
    );

  return parsedQuestions.length > 0 ? parsedQuestions : undefined;
}

const makeEveryCodeAdapter = Effect.fn("makeEveryCodeAdapter")(function* (
  options?: EveryCodeAdapterLiveOptions,
) {
  const nativeEventLogger =
    options?.nativeEventLogger ??
    (options?.nativeEventLogPath !== undefined
      ? yield* makeEventNdjsonLogger(options.nativeEventLogPath, {
          stream: "native",
        })
      : undefined);
  const services = yield* Effect.context<never>();
  const runPromise = Effect.runPromiseWith(services);
  const serverConfig = yield* ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const serverSettingsService = yield* ServerSettingsService;
  const runtimeEventQueue = yield* Queue.unbounded<ProviderRuntimeEvent>();
  const sessions = new Map<ThreadId, EveryCodeSessionContext>();

  const writeNativeEvent = (event: ProviderRuntimeEvent): Effect.Effect<void> => {
    if (!nativeEventLogger) {
      return Effect.void;
    }
    return nativeEventLogger.write(event, event.threadId);
  };

  const offerRuntimeEvent = (event: ProviderRuntimeEvent): Effect.Effect<void> =>
    writeNativeEvent(event).pipe(
      Effect.andThen(Queue.offer(runtimeEventQueue, event)),
      Effect.asVoid,
    );

  const runBackground = (effect: Effect.Effect<void, never>) => {
    void runPromise(effect);
  };

  const initializeAppServerClient = async (client: AppServerClient): Promise<void> => {
    await client.request("initialize", buildAppServerInitializeParams());
    client.notify("initialized");
  };

  const sessionEventBase = (
    context: EveryCodeSessionContext,
    overrides?: {
      readonly turnId?: TurnId;
      readonly itemId?: RuntimeItemId;
      readonly requestId?: RuntimeRequestId;
      readonly raw?: ProviderRuntimeEvent["raw"];
      readonly providerRefs?: ProviderRuntimeEvent["providerRefs"];
    },
  ) => ({
    eventId: EventId.make(randomUUID()),
    provider: PROVIDER,
    threadId: context.session.threadId,
    createdAt: new Date().toISOString(),
    ...(overrides?.turnId ? { turnId: overrides.turnId } : {}),
    ...(overrides?.itemId ? { itemId: overrides.itemId } : {}),
    ...(overrides?.requestId ? { requestId: overrides.requestId } : {}),
    ...(overrides?.providerRefs ? { providerRefs: overrides.providerRefs } : {}),
    ...(overrides?.raw ? { raw: overrides.raw } : {}),
  });

  const updateSession = (
    context: EveryCodeSessionContext,
    updates: Partial<ProviderSession>,
  ): ProviderSession => {
    const nextSession: ProviderSession = {
      ...context.session,
      ...updates,
      updatedAt: new Date().toISOString(),
    };
    context.session = nextSession;
    return nextSession;
  };

  const emitSessionState = (
    context: EveryCodeSessionContext,
    state: Extract<ProviderRuntimeEvent, { type: "session.state.changed" }>["payload"]["state"],
    reason?: string,
  ) =>
    offerRuntimeEvent({
      ...sessionEventBase(context),
      type: "session.state.changed",
      payload: {
        state,
        ...(reason ? { reason } : {}),
      },
    });

  const resolvePendingTurnInteractions = (
    context: EveryCodeSessionContext,
    turnId: TurnId | undefined,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const approvalEntries = Array.from(context.pendingApprovals.entries()).filter(
        ([, pending]) => pending.turnId === turnId,
      );
      for (const [requestId, pending] of approvalEntries) {
        context.pendingApprovals.delete(requestId);
        yield* offerRuntimeEvent({
          ...sessionEventBase(context, {
            ...(pending.turnId ? { turnId: pending.turnId } : {}),
            ...(pending.itemId ? { itemId: RuntimeItemId.make(String(pending.itemId)) } : {}),
            requestId: RuntimeRequestId.make(String(requestId)),
          }),
          type: "request.resolved",
          payload: {
            requestType: pending.requestType,
            decision: "cancel",
          },
        });
      }

      const userInputEntries = Array.from(context.pendingUserInputs.entries()).filter(
        ([, pending]) => pending.turnId === turnId,
      );
      for (const [requestId, pending] of userInputEntries) {
        context.pendingUserInputs.delete(requestId);
        yield* offerRuntimeEvent({
          ...sessionEventBase(context, {
            ...(pending.turnId ? { turnId: pending.turnId } : {}),
            ...(pending.itemId ? { itemId: RuntimeItemId.make(String(pending.itemId)) } : {}),
            requestId: RuntimeRequestId.make(String(requestId)),
          }),
          type: "user-input.resolved",
          payload: {
            answers: {},
          },
        });
      }
    });

  const closeSession = Effect.fn("closeEveryCodeSession")(function* (
    context: EveryCodeSessionContext,
    input?: {
      readonly reason?: string;
      readonly graceful?: boolean;
      readonly deleteSession?: boolean;
    },
  ) {
    yield* resolvePendingTurnInteractions(context, context.session.activeTurnId);
    if (!context.stopping) {
      context.stopping = true;
      context.client.close(input?.reason ?? "Every Code session closed.");
    }
    context.pendingApprovals.clear();
    context.pendingUserInputs.clear();
    updateSession(context, {
      status: "closed",
      activeTurnId: undefined,
    });

    yield* offerRuntimeEvent({
      ...sessionEventBase(context),
      type: "session.exited",
      payload: {
        ...(input?.reason ? { reason: input.reason } : {}),
        ...(input?.graceful !== false ? { exitKind: "graceful" } : {}),
      },
    });

    if (input?.deleteSession !== false) {
      sessions.delete(context.session.threadId);
    }
  });

  const handleNotification = Effect.fn("handleEveryCodeNotification")(function* (
    context: EveryCodeSessionContext,
    notification: JsonRpcNotification,
  ) {
    const payload = asObject(notification.params);
    const msg = asObject(payload?.msg);
    const rawBase = {
      source: "everyCode.app-server.notification" as const,
      method: notification.method,
      payload: notification.params ?? {},
    };
    const emitCanonicalTurnStarted = (turnId: TurnId) =>
      Effect.gen(function* () {
        if (context.session.activeTurnId === turnId) {
          return;
        }
        updateSession(context, {
          status: "running",
          activeTurnId: turnId,
        });
        yield* offerRuntimeEvent({
          ...sessionEventBase(context, {
            turnId,
            raw: rawBase,
          }),
          type: "turn.started",
          payload: context.session.model ? { model: context.session.model } : {},
        });
      });

    if (notification.method === "thread/started") {
      const thread = asObject(payload?.thread);
      const providerThreadId = nonEmptyTrimmed(thread?.id ?? payload?.threadId);
      const cwd = nonEmptyTrimmed(thread?.cwd);
      if (providerThreadId) {
        context.conversationId = providerThreadId;
      }
      updateSession(context, {
        ...(cwd ? { cwd } : {}),
        ...(providerThreadId ? { resumeCursor: makeResumeCursor(context) } : {}),
      });
      if (!providerThreadId) {
        return;
      }
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          raw: rawBase,
        }),
        type: "thread.started",
        payload: {
          providerThreadId,
        },
      });
      return;
    }

    if (notification.method === "thread/name/updated") {
      const name = nonEmptyTrimmed(payload?.threadName);
      if (!name) {
        return;
      }
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          raw: rawBase,
        }),
        type: "thread.metadata.updated",
        payload: {
          name,
        },
      });
      return;
    }

    if (notification.method === "thread/ownership/updated") {
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          raw: rawBase,
        }),
        type: "thread.metadata.updated",
        payload: {
          metadata: {
            ownership: payload?.ownership ?? null,
          },
        },
      });
      return;
    }

    if (notification.method === "thread/tokenUsage/updated") {
      const usage = normalizeEveryCodeTokenUsage(payload?.tokenUsage ?? payload);
      const turnId = asTurnId(payload?.turnId) ?? context.session.activeTurnId;
      if (!usage) {
        return;
      }
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          ...(turnId ? { turnId } : {}),
          raw: rawBase,
        }),
        type: "thread.token-usage.updated",
        payload: {
          usage,
        },
      });
      return;
    }

    if (notification.method === "turn/started") {
      const turn = asObject(payload?.turn);
      const turnId = asTurnId(turn?.id ?? payload?.turnId) ?? context.session.activeTurnId;
      updateSession(context, {
        status: "running",
        ...(turnId ? { activeTurnId: turnId } : {}),
      });
      if (!turnId) {
        return;
      }
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          turnId,
          raw: rawBase,
        }),
        type: "turn.started",
        payload: {},
      });
      return;
    }

    if (notification.method === "turn/completed") {
      const turn = asObject(payload?.turn);
      const turnId = asTurnId(turn?.id ?? payload?.turnId) ?? context.session.activeTurnId;
      const errorMessage = nonEmptyTrimmed(asObject(turn?.error)?.message);
      updateSession(context, {
        status: "ready",
        activeTurnId: undefined,
      });
      if (!turnId) {
        return;
      }
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          turnId,
          raw: rawBase,
        }),
        type: "turn.completed",
        payload: {
          state: toEveryCodeRuntimeTurnState(turn?.status),
          ...(errorMessage ? { errorMessage } : {}),
        },
      });
      return;
    }

    if (notification.method === "turn/plan/updated") {
      const turnId = asTurnId(payload?.turnId) ?? context.session.activeTurnId;
      const plan = readRuntimePlan(payload?.plan);
      const explanation = nonEmptyTrimmed(payload?.explanation);
      const includeNullExplanation = payload?.explanation === null && explanation === undefined;
      if (!turnId || plan.length === 0) {
        return;
      }
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          turnId,
          raw: rawBase,
        }),
        type: "turn.plan.updated",
        payload: {
          plan,
          ...(includeNullExplanation ? { explanation: null } : {}),
          ...(explanation ? { explanation } : {}),
        },
      });
      return;
    }

    if (notification.method === "turn/diff/updated") {
      const turnId = asTurnId(payload?.turnId) ?? context.session.activeTurnId;
      const diff = asString(payload?.diff ?? payload?.unifiedDiff);
      if (!turnId || !diff) {
        return;
      }
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          turnId,
          raw: rawBase,
        }),
        type: "turn.diff.updated",
        payload: {
          unifiedDiff: diff,
        },
      });
      return;
    }

    if (notification.method === "item/started") {
      const turnId = asTurnId(payload?.turnId) ?? context.session.activeTurnId;
      const item = readEveryCodeTurnItem(payload?.item);
      if (!turnId || !item || item.itemType === "unknown") {
        return;
      }
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          turnId,
          ...(item.itemId ? { itemId: item.itemId } : {}),
          raw: rawBase,
        }),
        type: "item.started",
        payload: {
          itemType: item.itemType,
          status: "inProgress",
          ...(item.title ? { title: item.title } : {}),
          ...(item.detail ? { detail: item.detail } : {}),
          data: notification.params,
        },
      });
      return;
    }

    if (notification.method === "item/completed") {
      const turnId = asTurnId(payload?.turnId) ?? context.session.activeTurnId;
      const item = readEveryCodeTurnItem(payload?.item);
      if (!turnId || !item || item.itemType === "unknown") {
        return;
      }

      if (item.itemType === "plan") {
        const planMarkdown = item.detail;
        if (!planMarkdown) {
          return;
        }
        yield* offerRuntimeEvent({
          ...sessionEventBase(context, {
            turnId,
            ...(item.itemId ? { itemId: item.itemId } : {}),
            raw: rawBase,
          }),
          type: "turn.proposed.completed",
          payload: {
            planMarkdown,
          },
        });
        return;
      }

      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          turnId,
          ...(item.itemId ? { itemId: item.itemId } : {}),
          raw: rawBase,
        }),
        type: "item.completed",
        payload: {
          itemType: item.itemType,
          status: "completed",
          ...(item.title ? { title: item.title } : {}),
          ...(item.detail ? { detail: item.detail } : {}),
          data: notification.params,
        },
      });
      return;
    }

    if (notification.method === "rawResponseItem/completed") {
      const turnId = asTurnId(payload?.turnId) ?? context.session.activeTurnId;
      const item = readEveryCodeRawResponseItem(payload?.item);
      if (!turnId || !item) {
        return;
      }
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          turnId,
          ...(item.itemId ? { itemId: item.itemId } : {}),
          raw: rawBase,
        }),
        type: "item.completed",
        payload: {
          itemType: item.itemType,
          status: "completed",
          ...(item.title ? { title: item.title } : {}),
          ...(item.detail ? { detail: item.detail } : {}),
          data: notification.params,
        },
      });
      return;
    }

    if (notification.method === "item/plan/delta") {
      const turnId = asTurnId(payload?.turnId) ?? context.session.activeTurnId;
      const itemId = asRuntimeItemId(payload?.itemId);
      const delta = asString(payload?.delta);
      if (!turnId || !delta) {
        return;
      }
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          turnId,
          ...(itemId ? { itemId } : {}),
          raw: rawBase,
        }),
        type: "turn.proposed.delta",
        payload: {
          delta,
        },
      });
      return;
    }

    if (
      notification.method === "item/agentMessage/delta" ||
      notification.method === "item/commandExecution/outputDelta" ||
      notification.method === "item/fileChange/outputDelta" ||
      notification.method === "item/reasoning/summaryTextDelta" ||
      notification.method === "item/reasoning/textDelta"
    ) {
      const delta = asString(payload?.delta);
      const turnId = asTurnId(payload?.turnId) ?? context.session.activeTurnId;
      const itemId = asRuntimeItemId(payload?.itemId);
      const contentIndex = asNumber(payload?.contentIndex);
      const summaryIndex = asNumber(payload?.summaryIndex);
      if (!delta || !turnId) {
        return;
      }
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          turnId,
          ...(itemId ? { itemId } : {}),
          raw: rawBase,
        }),
        type: "content.delta",
        payload: {
          streamKind: everyCodeContentStreamKindFromMethod(notification.method),
          delta,
          ...(contentIndex !== undefined ? { contentIndex } : {}),
          ...(summaryIndex !== undefined ? { summaryIndex } : {}),
        },
      });
      return;
    }

    if (notification.method === "item/reasoning/summaryPartAdded") {
      const turnId = asTurnId(payload?.turnId) ?? context.session.activeTurnId;
      const itemId = asRuntimeItemId(payload?.itemId);
      const summaryIndex = asNumber(payload?.summaryIndex);
      if (!turnId) {
        return;
      }
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          turnId,
          ...(itemId ? { itemId } : {}),
          raw: rawBase,
        }),
        type: "item.updated",
        payload: {
          itemType: "reasoning",
          title: "Reasoning",
          ...(summaryIndex !== undefined
            ? { detail: `Summary part ${String(summaryIndex + 1)}` }
            : {}),
          data: notification.params,
        },
      });
      return;
    }

    if (notification.method === "item/commandExecution/terminalInteraction") {
      const turnId = asTurnId(payload?.turnId) ?? context.session.activeTurnId;
      const itemId = asRuntimeItemId(payload?.itemId);
      const detail = nonEmptyTrimmed(payload?.stdin);
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          ...(turnId ? { turnId } : {}),
          ...(itemId ? { itemId } : {}),
          raw: rawBase,
        }),
        type: "item.updated",
        payload: {
          itemType: "command_execution",
          title: "Ran command",
          ...(detail ? { detail } : {}),
          data: notification.params,
        },
      });
      return;
    }

    if (notification.method === "item/mcpToolCall/progress") {
      const turnId = asTurnId(payload?.turnId) ?? context.session.activeTurnId;
      const itemId = asRuntimeItemId(payload?.itemId);
      const summary = nonEmptyTrimmed(payload?.message);
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          ...(turnId ? { turnId } : {}),
          ...(itemId ? { itemId } : {}),
          raw: rawBase,
        }),
        type: "tool.progress",
        payload: {
          ...(itemId ? { toolUseId: String(itemId) } : {}),
          toolName: "mcp",
          ...(summary ? { summary } : {}),
        },
      });
      return;
    }

    if (notification.method === "thread/compacted") {
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          raw: rawBase,
        }),
        type: "thread.state.changed",
        payload: {
          state: "compacted",
        },
      });
      return;
    }

    if (notification.method === "error") {
      const error = asObject(payload?.error);
      const message = nonEmptyTrimmed(error?.message);
      const turnId = asTurnId(payload?.turnId) ?? context.session.activeTurnId;
      const willRetry = payload?.willRetry === true;
      if (!message) {
        return;
      }
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          ...(turnId ? { turnId } : {}),
          raw: rawBase,
        }),
        type: willRetry ? "runtime.warning" : "runtime.error",
        payload: {
          message,
          ...(!willRetry ? { class: "provider_error" as const } : {}),
          detail: notification.params ?? {},
        },
      });
      return;
    }

    if (notification.method === "codex/event/task_started") {
      const messageTurnId = asTurnId(msg?.turn_id);
      const taskTurnId = messageTurnId ?? context.session.activeTurnId ?? asTurnId(payload?.id);
      if (!taskTurnId) {
        return;
      }
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          turnId: taskTurnId,
          raw: rawBase,
        }),
        type: "task.started",
        payload: {
          taskId: RuntimeTaskId.make(taskTurnId),
          ...(nonEmptyTrimmed(msg?.collaboration_mode_kind)
            ? { taskType: nonEmptyTrimmed(msg?.collaboration_mode_kind) }
            : {}),
        },
      });
      if (messageTurnId) {
        yield* emitCanonicalTurnStarted(messageTurnId);
      }
      return;
    }

    if (
      notification.method === "codex/event/agent_message_delta" ||
      notification.method === "codex/event/agent_message_content_delta"
    ) {
      const delta = asString(asObject(payload?.msg)?.delta);
      const turnId = asTurnId(msg?.turn_id) ?? context.session.activeTurnId;
      const itemId = asRuntimeItemId(msg?.item_id ?? payload?.id);
      if (!delta || !turnId) {
        return;
      }
      if (asTurnId(msg?.turn_id)) {
        yield* emitCanonicalTurnStarted(turnId);
      }
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          turnId,
          ...(itemId ? { itemId } : {}),
          raw: rawBase,
        }),
        type: "content.delta",
        payload: {
          streamKind: "assistant_text",
          delta,
        },
      });
      return;
    }

    if (notification.method === "codex/event/item_started") {
      const turnId = asTurnId(msg?.turn_id) ?? context.session.activeTurnId;
      const item = readEveryCodeTurnItem(msg?.item);
      if (!turnId || !item || item.itemType === "unknown") {
        return;
      }
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          turnId,
          ...(item.itemId ? { itemId: item.itemId } : {}),
          raw: rawBase,
        }),
        type: "item.started",
        payload: {
          itemType: item.itemType,
          status: "inProgress",
          ...(item.title ? { title: item.title } : {}),
          ...(item.detail ? { detail: item.detail } : {}),
          data: notification.params,
        },
      });
      return;
    }

    if (notification.method === "codex/event/item_completed") {
      const turnId = asTurnId(msg?.turn_id) ?? context.session.activeTurnId;
      const item = readEveryCodeTurnItem(msg?.item);
      if (!turnId || !item || item.itemType === "unknown") {
        return;
      }

      if (item.itemType === "plan") {
        const planMarkdown = item.detail;
        if (!planMarkdown) {
          return;
        }
        yield* offerRuntimeEvent({
          ...sessionEventBase(context, {
            turnId,
            ...(item.itemId ? { itemId: item.itemId } : {}),
            raw: rawBase,
          }),
          type: "turn.proposed.completed",
          payload: {
            planMarkdown,
          },
        });
        return;
      }

      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          turnId,
          ...(item.itemId ? { itemId: item.itemId } : {}),
          raw: rawBase,
        }),
        type: "item.completed",
        payload: {
          itemType: item.itemType,
          status: "completed",
          ...(item.title ? { title: item.title } : {}),
          ...(item.detail ? { detail: item.detail } : {}),
          data: notification.params,
        },
      });
      return;
    }

    if (notification.method === "codex/event/raw_response_item") {
      const turnId = asTurnId(msg?.turn_id) ?? context.session.activeTurnId;
      const item = readEveryCodeRawResponseItem(msg?.item);
      if (!turnId || !item) {
        return;
      }
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          turnId,
          ...(item.itemId ? { itemId: item.itemId } : {}),
          raw: rawBase,
        }),
        type: "item.completed",
        payload: {
          itemType: item.itemType,
          status: "completed",
          ...(item.title ? { title: item.title } : {}),
          ...(item.detail ? { detail: item.detail } : {}),
          data: notification.params,
        },
      });
      return;
    }

    if (notification.method === "codex/event/agent_message") {
      const message = asString(asObject(payload?.msg)?.message);
      const itemId = asRuntimeItemId(payload?.id);
      if (!message || !context.session.activeTurnId) {
        return;
      }
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          turnId: context.session.activeTurnId,
          ...(itemId ? { itemId } : {}),
          raw: rawBase,
        }),
        type: "item.completed",
        payload: {
          itemType: "assistant_message",
          status: "completed",
          title: "Assistant message",
          detail: message,
          data: notification.params,
        },
      });
      return;
    }

    if (notification.method === "codex/event/token_count") {
      const usage = normalizeEveryCodeTokenUsage(asObject(payload?.msg)?.info);
      if (!usage) {
        return;
      }
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          ...(context.session.activeTurnId ? { turnId: context.session.activeTurnId } : {}),
          raw: rawBase,
        }),
        type: "thread.token-usage.updated",
        payload: {
          usage,
        },
      });
      return;
    }

    if (notification.method === "codex/event/session_configured") {
      const configuredModel = nonEmptyTrimmed(msg?.model);
      const configuredCwd = nonEmptyTrimmed(msg?.cwd);
      const rolloutPath = nonEmptyTrimmed(msg?.rollout_path);
      updateSession(context, {
        ...(configuredModel ? { model: configuredModel } : {}),
        ...(configuredCwd ? { cwd: configuredCwd } : {}),
        ...(rolloutPath ? { resumeCursor: { ...makeResumeCursor(context), rolloutPath } } : {}),
      });
      if (rolloutPath) {
        context.rolloutPath = rolloutPath;
      }
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          raw: rawBase,
        }),
        type: "session.configured",
        payload: {
          config: msg ?? payload ?? {},
        },
      });
      return;
    }

    if (notification.method === "codex/event/thread_name_updated") {
      const name = nonEmptyTrimmed(msg?.thread_name);
      if (!name) {
        return;
      }
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          raw: rawBase,
        }),
        type: "thread.metadata.updated",
        payload: {
          name,
        },
      });
      return;
    }

    if (notification.method === "codex/event/agent_reasoning") {
      const taskId = nonEmptyTrimmed(payload?.id) ?? nonEmptyTrimmed(msg?.turn_id);
      const description = nonEmptyTrimmed(msg?.text);
      const turnId = asTurnId(msg?.turn_id) ?? context.session.activeTurnId;
      if (!taskId || !description) {
        return;
      }
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          ...(turnId ? { turnId } : {}),
          raw: rawBase,
        }),
        type: "task.progress",
        payload: {
          taskId: RuntimeTaskId.make(taskId),
          description,
        },
      });
      return;
    }

    if (notification.method === "codex/event/agent_reasoning_raw_content") {
      const text = nonEmptyTrimmed(msg?.text);
      const turnId = asTurnId(msg?.turn_id) ?? context.session.activeTurnId;
      const itemId = asRuntimeItemId(msg?.item_id ?? payload?.id);
      if (!text || !turnId) {
        return;
      }
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          turnId,
          ...(itemId ? { itemId } : {}),
          raw: rawBase,
        }),
        type: "item.completed",
        payload: {
          itemType: "reasoning",
          status: "completed",
          title: "Reasoning",
          detail: text,
          data: notification.params,
        },
      });
      return;
    }

    if (
      notification.method === "codex/event/agent_reasoning_delta" ||
      notification.method === "codex/event/agent_reasoning_raw_content_delta"
    ) {
      const delta = asString(msg?.delta);
      const turnId = asTurnId(msg?.turn_id) ?? context.session.activeTurnId;
      const itemId = asRuntimeItemId(msg?.item_id);
      if (!delta || !turnId) {
        return;
      }
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          turnId,
          ...(itemId ? { itemId } : {}),
          raw: rawBase,
        }),
        type: "content.delta",
        payload: {
          streamKind:
            notification.method === "codex/event/agent_reasoning_raw_content_delta"
              ? "reasoning_text"
              : "reasoning_summary_text",
          delta,
        },
      });
      return;
    }

    if (notification.method === "codex/event/reasoning_content_delta") {
      const delta = asString(msg?.delta);
      const summaryIndex = asNumber(msg?.summary_index);
      const turnId = asTurnId(msg?.turn_id) ?? context.session.activeTurnId;
      const itemId = asRuntimeItemId(msg?.item_id);
      if (!delta || !turnId) {
        return;
      }
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          turnId,
          ...(itemId ? { itemId } : {}),
          raw: rawBase,
        }),
        type: "content.delta",
        payload: {
          streamKind: summaryIndex !== undefined ? "reasoning_summary_text" : "reasoning_text",
          delta,
          ...(summaryIndex !== undefined ? { summaryIndex } : {}),
        },
      });
      return;
    }

    if (notification.method === "codex/event/reasoning_raw_content_delta") {
      const delta = asString(msg?.delta);
      const turnId = asTurnId(msg?.turn_id) ?? context.session.activeTurnId;
      const itemId = asRuntimeItemId(msg?.item_id);
      const contentIndex = asNumber(msg?.content_index);
      if (!delta || !turnId) {
        return;
      }
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          turnId,
          ...(itemId ? { itemId } : {}),
          raw: rawBase,
        }),
        type: "content.delta",
        payload: {
          streamKind: "reasoning_text",
          delta,
          ...(contentIndex !== undefined ? { contentIndex } : {}),
        },
      });
      return;
    }

    if (notification.method === "codex/event/task_complete") {
      const turnId =
        asTurnId(msg?.turn_id) ?? context.session.activeTurnId ?? asTurnId(payload?.id);
      updateSession(context, {
        status: "ready",
        activeTurnId: undefined,
      });
      if (!turnId) {
        return;
      }
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          turnId,
          raw: rawBase,
        }),
        type: "task.completed",
        payload: {
          taskId: RuntimeTaskId.make(turnId),
          status: "completed",
          ...(nonEmptyTrimmed(msg?.last_agent_message)
            ? { summary: nonEmptyTrimmed(msg?.last_agent_message) }
            : {}),
        },
      });
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          turnId,
          raw: rawBase,
        }),
        type: "turn.completed",
        payload: {
          state: "completed",
        },
      });
      return;
    }

    if (notification.method === "codex/event/entered_review_mode") {
      const turnId = context.session.activeTurnId;
      const detail = summarizeEveryCodeReviewEntry(msg);
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          ...(turnId ? { turnId } : {}),
          raw: rawBase,
        }),
        type: "item.completed",
        payload: {
          itemType: "review_entered",
          status: "completed",
          title: "Code review started",
          ...(detail ? { detail } : {}),
          data: notification.params,
        },
      });
      return;
    }

    if (notification.method === "codex/event/exited_review_mode") {
      const turnId = context.session.activeTurnId;
      const detail = summarizeEveryCodeReviewEntry(msg);
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          ...(turnId ? { turnId } : {}),
          raw: rawBase,
        }),
        type: "item.completed",
        payload: {
          itemType: "review_exited",
          status: "completed",
          title: "Code review finished",
          ...(detail ? { detail } : {}),
          data: notification.params,
        },
      });
      return;
    }

    if (notification.method === "codex/event/context_compacted") {
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          raw: rawBase,
        }),
        type: "thread.state.changed",
        payload: {
          state: "compacted",
        },
      });
      return;
    }

    if (notification.method === "codex/event/plan_update") {
      const turnId = asTurnId(msg?.turn_id) ?? context.session.activeTurnId;
      const plan = readRuntimePlan(msg?.plan);
      const explanation = nonEmptyTrimmed(msg?.explanation ?? msg?.name);
      const includeNullExplanation =
        (msg?.explanation === null || msg?.name === null) && explanation === undefined;
      if (!turnId || plan.length === 0) {
        return;
      }
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          turnId,
          raw: rawBase,
        }),
        type: "turn.plan.updated",
        payload: {
          plan,
          ...(includeNullExplanation ? { explanation: null } : {}),
          ...(explanation ? { explanation } : {}),
        },
      });
      return;
    }

    if (notification.method === "codex/event/plan_delta") {
      const turnId = asTurnId(msg?.turn_id) ?? context.session.activeTurnId;
      const itemId = asRuntimeItemId(msg?.item_id);
      const delta = asString(msg?.delta);
      if (!turnId || !delta) {
        return;
      }
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          turnId,
          ...(itemId ? { itemId } : {}),
          raw: rawBase,
        }),
        type: "turn.proposed.delta",
        payload: {
          delta,
        },
      });
      return;
    }

    if (notification.method === "codex/event/turn_diff") {
      const turnId = asTurnId(msg?.turn_id) ?? context.session.activeTurnId;
      const diff = asString(msg?.unified_diff);
      if (!turnId || !diff) {
        return;
      }
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          turnId,
          raw: rawBase,
        }),
        type: "turn.diff.updated",
        payload: {
          unifiedDiff: diff,
        },
      });
      return;
    }

    if (notification.method === "codex/event/turn_aborted") {
      const turnId = asTurnId(msg?.turn_id) ?? context.session.activeTurnId;
      const reason = nonEmptyTrimmed(msg?.reason) ?? "interrupted";
      updateSession(context, {
        status: "ready",
        activeTurnId: undefined,
      });
      if (!turnId) {
        return;
      }
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          turnId,
          raw: rawBase,
        }),
        type: "turn.aborted",
        payload: {
          reason,
        },
      });
      return;
    }

    if (notification.method === "codex/event/exec_command_begin") {
      const turnId = asTurnId(msg?.turn_id) ?? context.session.activeTurnId;
      const itemId = asRuntimeItemId(msg?.call_id);
      const hook = readEveryCodeHook(msg?.call_id);
      if (hook) {
        yield* offerRuntimeEvent({
          ...sessionEventBase(context, {
            ...(turnId ? { turnId } : {}),
            ...(itemId ? { itemId } : {}),
            raw: rawBase,
          }),
          type: "hook.started",
          payload: hook,
        });
        return;
      }

      const summary = formatCommandSummary(msg?.command);
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          ...(turnId ? { turnId } : {}),
          ...(itemId ? { itemId } : {}),
          raw: rawBase,
        }),
        type: "tool.progress",
        payload: {
          ...(itemId ? { toolUseId: String(itemId) } : {}),
          toolName: "shell",
          ...(summary ? { summary } : {}),
        },
      });
      return;
    }

    if (notification.method === "codex/event/exec_command_output_delta") {
      const delta = asString(msg?.chunk);
      const stream = nonEmptyTrimmed(msg?.stream);
      const turnId = asTurnId(msg?.turn_id) ?? context.session.activeTurnId;
      const itemId = asRuntimeItemId(msg?.call_id);
      if (!delta) {
        return;
      }

      const hook = readEveryCodeHook(msg?.call_id);
      if (hook) {
        yield* offerRuntimeEvent({
          ...sessionEventBase(context, {
            ...(turnId ? { turnId } : {}),
            ...(itemId ? { itemId } : {}),
            raw: rawBase,
          }),
          type: "hook.progress",
          payload: {
            hookId: hook.hookId,
            output: delta,
            ...(stream === "stdout" ? { stdout: delta } : {}),
            ...(stream === "stderr" ? { stderr: delta } : {}),
          },
        });
        return;
      }

      if (!turnId) {
        return;
      }
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          turnId,
          ...(itemId ? { itemId } : {}),
          raw: rawBase,
        }),
        type: "content.delta",
        payload: {
          streamKind: "command_output",
          delta,
        },
      });
      return;
    }

    if (notification.method === "codex/event/terminal_interaction") {
      const itemId = asRuntimeItemId(msg?.call_id);
      const detail = nonEmptyTrimmed(msg?.stdin);
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          ...(context.session.activeTurnId ? { turnId: context.session.activeTurnId } : {}),
          ...(itemId ? { itemId } : {}),
          raw: rawBase,
        }),
        type: "item.updated",
        payload: {
          itemType: "command_execution",
          title: "Ran command",
          ...(detail ? { detail } : {}),
          data: notification.params,
        },
      });
      return;
    }

    if (notification.method === "codex/event/exec_command_end") {
      const turnId = asTurnId(msg?.turn_id) ?? context.session.activeTurnId;
      const itemId = asRuntimeItemId(msg?.call_id);
      const hook = readEveryCodeHook(msg?.call_id);
      if (hook) {
        const exitCode = asNumber(msg?.exit_code);
        yield* offerRuntimeEvent({
          ...sessionEventBase(context, {
            ...(turnId ? { turnId } : {}),
            ...(itemId ? { itemId } : {}),
            raw: rawBase,
          }),
          type: "hook.completed",
          payload: {
            hookId: hook.hookId,
            outcome: exitCode === undefined || exitCode === 0 ? "success" : "error",
            ...(asString(msg?.aggregated_output)
              ? { output: asString(msg?.aggregated_output) }
              : {}),
            ...(asString(msg?.stdout) ? { stdout: asString(msg?.stdout) } : {}),
            ...(asString(msg?.stderr) ? { stderr: asString(msg?.stderr) } : {}),
            ...(exitCode !== undefined ? { exitCode } : {}),
          },
        });
        return;
      }

      const summaryBase = formatCommandSummary(msg?.command) ?? "Command";
      const exitCode = asNumber(msg?.exit_code);
      const summary =
        exitCode !== undefined && exitCode !== 0
          ? `${summaryBase} failed (${String(exitCode)})`
          : `${summaryBase} completed`;
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          ...(turnId ? { turnId } : {}),
          ...(itemId ? { itemId } : {}),
          raw: rawBase,
        }),
        type: "tool.summary",
        payload: {
          summary,
          ...(itemId ? { precedingToolUseIds: [String(itemId)] } : {}),
        },
      });
      return;
    }

    if (notification.method === "codex/event/patch_apply_begin") {
      const turnId = asTurnId(msg?.turn_id) ?? context.session.activeTurnId;
      const itemId = asRuntimeItemId(msg?.call_id);
      const files = readPatchApplyFiles(msg?.changes);
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          ...(turnId ? { turnId } : {}),
          ...(itemId ? { itemId } : {}),
          raw: rawBase,
        }),
        type: "tool.progress",
        payload: {
          ...(itemId ? { toolUseId: String(itemId) } : {}),
          toolName: "apply_patch",
          summary: summarizePatchApply(files.length),
        },
      });
      return;
    }

    if (notification.method === "codex/event/patch_apply_end") {
      const turnId = asTurnId(msg?.turn_id) ?? context.session.activeTurnId;
      const itemId = asRuntimeItemId(msg?.call_id);
      const files = readPatchApplyFiles(msg?.changes);
      const success = asBoolean(msg?.success) ?? false;
      const failureMessage =
        nonEmptyTrimmed(msg?.stderr) ?? nonEmptyTrimmed(msg?.stdout) ?? "Patch apply failed";
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          ...(turnId ? { turnId } : {}),
          ...(itemId ? { itemId } : {}),
          raw: rawBase,
        }),
        type: "tool.summary",
        payload: {
          summary: success
            ? files.length === 1
              ? "Patch applied to 1 file"
              : `Patch applied to ${String(files.length)} files`
            : failureMessage,
          ...(itemId ? { precedingToolUseIds: [String(itemId)] } : {}),
        },
      });
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          ...(turnId ? { turnId } : {}),
          ...(itemId ? { itemId } : {}),
          raw: rawBase,
        }),
        type: "files.persisted",
        payload: success
          ? { files }
          : {
              files: [],
              ...(files.length > 0
                ? {
                    failed: files.map((file) => ({
                      filename: file.filename,
                      error: failureMessage,
                    })),
                  }
                : {}),
            },
      });
      return;
    }

    if (notification.method === "codex/event/mcp_tool_call_begin") {
      const itemId = asRuntimeItemId(msg?.call_id);
      const summary = summarizeMcpInvocation(msg?.invocation);
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          ...(context.session.activeTurnId ? { turnId: context.session.activeTurnId } : {}),
          ...(itemId ? { itemId } : {}),
          raw: rawBase,
        }),
        type: "tool.progress",
        payload: {
          ...(itemId ? { toolUseId: String(itemId) } : {}),
          toolName: "mcp",
          ...(summary ? { summary } : {}),
        },
      });
      return;
    }

    if (
      notification.method === "codex/event/mcp_startup_update" ||
      notification.method === "codex/event/mcp_startup_complete"
    ) {
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          raw: rawBase,
        }),
        type: "mcp.status.updated",
        payload: {
          status: msg ?? payload ?? {},
        },
      });
      return;
    }

    if (notification.method === "configWarning") {
      const summary = nonEmptyTrimmed(payload?.summary) ?? "Configuration warning";
      const details = nonEmptyTrimmed(payload?.details);
      const path = nonEmptyTrimmed(payload?.path);
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          raw: rawBase,
        }),
        type: "config.warning",
        payload: {
          summary,
          ...(details ? { details } : {}),
          ...(path ? { path } : {}),
          ...(payload?.range !== undefined ? { range: payload.range } : {}),
        },
      });
      return;
    }

    if (notification.method === "windows/worldWritableWarning") {
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          raw: rawBase,
        }),
        type: "runtime.warning",
        payload: {
          message: "Windows world-writable warning",
          detail: notification.params ?? {},
        },
      });
      return;
    }

    if (notification.method === "sessionConfigured") {
      const sessionId = nonEmptyTrimmed(payload?.sessionId);
      const configuredModel = nonEmptyTrimmed(payload?.model);
      const rolloutPath = nonEmptyTrimmed(payload?.rolloutPath);
      if (sessionId) {
        context.conversationId = sessionId;
      }
      if (rolloutPath) {
        context.rolloutPath = rolloutPath;
      }
      updateSession(context, {
        ...(configuredModel ? { model: configuredModel } : {}),
        ...(sessionId || rolloutPath
          ? {
              resumeCursor: makeResumeCursor(context),
            }
          : {}),
      });
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          raw: rawBase,
        }),
        type: "session.configured",
        payload: {
          config: payload ?? {},
        },
      });
      return;
    }

    if (notification.method === "deprecationNotice") {
      const summary = nonEmptyTrimmed(payload?.summary) ?? "Deprecation notice";
      const details = nonEmptyTrimmed(payload?.details);
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          ...(context.session.activeTurnId ? { turnId: context.session.activeTurnId } : {}),
          raw: rawBase,
        }),
        type: "deprecation.notice",
        payload: {
          summary,
          ...(details ? { details } : {}),
        },
      });
      return;
    }

    if (notification.method === "account/updated") {
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          raw: rawBase,
        }),
        type: "account.updated",
        payload: {
          account: payload ?? {},
        },
      });
      return;
    }

    if (notification.method === "account/rateLimits/updated") {
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          raw: rawBase,
        }),
        type: "account.rate-limits.updated",
        payload: {
          rateLimits: payload?.rateLimits ?? payload ?? {},
        },
      });
      return;
    }

    if (notification.method === "account/login/completed") {
      const success = payload?.success === true;
      const error = nonEmptyTrimmed(payload?.error);
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          raw: rawBase,
        }),
        type: "auth.status",
        payload: {
          isAuthenticating: false,
          output: [success ? "Login completed." : "Login failed."],
          ...(error ? { error } : {}),
        },
      });
      return;
    }

    if (notification.method === "authStatusChange") {
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          raw: rawBase,
        }),
        type: "account.updated",
        payload: {
          account: {
            authMode: payload?.authMethod ?? null,
          },
        },
      });
      return;
    }

    if (notification.method === "loginChatGptComplete") {
      const success = payload?.success === true;
      const error = nonEmptyTrimmed(payload?.error);
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          raw: rawBase,
        }),
        type: "auth.status",
        payload: {
          isAuthenticating: false,
          output: [success ? "ChatGPT login completed." : "ChatGPT login failed."],
          ...(error ? { error } : {}),
        },
      });
      return;
    }

    if (notification.method === "mcpServer/oauthLogin/completed") {
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          raw: rawBase,
        }),
        type: "mcp.oauth.completed",
        payload: {
          success: payload?.success === true,
          ...(nonEmptyTrimmed(payload?.name) ? { name: nonEmptyTrimmed(payload?.name) } : {}),
          ...(nonEmptyTrimmed(payload?.error) ? { error: nonEmptyTrimmed(payload?.error) } : {}),
        },
      });
      return;
    }

    if (notification.method === "codex/event/mcp_tool_call_end") {
      const itemId = asRuntimeItemId(msg?.call_id);
      const summaryBase = summarizeMcpInvocation(msg?.invocation) ?? "MCP tool call";
      const result = asObject(msg?.result);
      const errorMessage = nonEmptyTrimmed(result?.Err);
      const elapsedSeconds = parseDurationSeconds(msg?.duration);
      const summary = errorMessage
        ? `${summaryBase} failed: ${errorMessage}`
        : elapsedSeconds !== undefined
          ? `${summaryBase} completed in ${elapsedSeconds.toFixed(1)}s`
          : `${summaryBase} completed`;
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          ...(context.session.activeTurnId ? { turnId: context.session.activeTurnId } : {}),
          ...(itemId ? { itemId } : {}),
          raw: rawBase,
        }),
        type: "tool.summary",
        payload: {
          summary,
          ...(itemId ? { precedingToolUseIds: [String(itemId)] } : {}),
        },
      });
      return;
    }

    if (notification.method === "codex/event/web_search_begin") {
      const itemId = asRuntimeItemId(msg?.call_id);
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          ...(context.session.activeTurnId ? { turnId: context.session.activeTurnId } : {}),
          ...(itemId ? { itemId } : {}),
          raw: rawBase,
        }),
        type: "tool.progress",
        payload: {
          ...(itemId ? { toolUseId: String(itemId) } : {}),
          toolName: "web_search",
          summary: "Web search started",
        },
      });
      return;
    }

    if (notification.method === "codex/event/web_search_end") {
      const itemId = asRuntimeItemId(msg?.call_id);
      const query = nonEmptyTrimmed(msg?.query);
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          ...(context.session.activeTurnId ? { turnId: context.session.activeTurnId } : {}),
          ...(itemId ? { itemId } : {}),
          raw: rawBase,
        }),
        type: "tool.summary",
        payload: {
          summary: query ? `Web search completed: ${query}` : "Web search completed",
          ...(itemId ? { precedingToolUseIds: [String(itemId)] } : {}),
        },
      });
      return;
    }

    if (notification.method === "codex/event/view_image_tool_call") {
      const itemId = asRuntimeItemId(msg?.call_id);
      const path = nonEmptyTrimmed(msg?.path);
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          ...(context.session.activeTurnId ? { turnId: context.session.activeTurnId } : {}),
          ...(itemId ? { itemId } : {}),
          raw: rawBase,
        }),
        type: "tool.summary",
        payload: {
          summary: path ? `Viewed image: ${path}` : "Viewed image",
          ...(itemId ? { precedingToolUseIds: [String(itemId)] } : {}),
        },
      });
      return;
    }

    if (notification.method === "codex/event/deprecation_notice") {
      const summary = nonEmptyTrimmed(msg?.summary);
      const details = nonEmptyTrimmed(msg?.details);
      if (!summary) {
        return;
      }
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          ...(context.session.activeTurnId ? { turnId: context.session.activeTurnId } : {}),
          raw: rawBase,
        }),
        type: "deprecation.notice",
        payload: {
          summary,
          ...(details ? { details } : {}),
        },
      });
      return;
    }

    if (notification.method === "codex/event/warning") {
      const message = nonEmptyTrimmed(msg?.message) ?? nonEmptyTrimmed(payload?.message);
      const turnId = asTurnId(msg?.turn_id) ?? context.session.activeTurnId;
      if (!message) {
        return;
      }
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          ...(turnId ? { turnId } : {}),
          raw: rawBase,
        }),
        type: "runtime.warning",
        payload: {
          message,
        },
      });
      return;
    }

    if (notification.method === "codex/event/error") {
      const message = nonEmptyTrimmed(msg?.message) ?? nonEmptyTrimmed(payload?.message);
      const turnId = asTurnId(msg?.turn_id) ?? context.session.activeTurnId;
      if (!message) {
        return;
      }
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          ...(turnId ? { turnId } : {}),
          raw: rawBase,
        }),
        type: "runtime.error",
        payload: {
          message,
          class: "provider_error",
        },
      });
      return;
    }

    if (notification.method === "codex/event/stream_error") {
      const message = nonEmptyTrimmed(msg?.message) ?? "Provider stream error";
      const turnId = asTurnId(msg?.turn_id) ?? context.session.activeTurnId;
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          ...(turnId ? { turnId } : {}),
          raw: rawBase,
        }),
        type: "runtime.error",
        payload: {
          message,
          class: "provider_error",
          detail: notification.params ?? {},
        },
      });
      return;
    }

    const legacyInfoMessage = everyCodeLegacyInfoMessage(notification.method, msg);
    if (legacyInfoMessage) {
      const turnId = asTurnId(msg?.turn_id) ?? context.session.activeTurnId;
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          ...(turnId ? { turnId } : {}),
          raw: rawBase,
        }),
        type: "runtime.info",
        payload: {
          message: legacyInfoMessage,
          detail: notification.params ?? {},
        },
      });
      return;
    }

    const unsupportedCallbackWarning = unsupportedLegacyCallbackWarning(notification.method);
    if (unsupportedCallbackWarning) {
      const turnId = asTurnId(msg?.turn_id ?? msg?.turnId) ?? context.session.activeTurnId;
      const itemId = asRuntimeItemId(msg?.call_id ?? msg?.callId);
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          ...(turnId ? { turnId } : {}),
          ...(itemId ? { itemId } : {}),
          raw: rawBase,
        }),
        type: "runtime.warning",
        payload: {
          message: unsupportedCallbackWarning,
          detail: notification.params ?? {},
        },
      });
      return;
    }

    if (notification.method.startsWith("codex/event/collab_")) {
      const turnId = asTurnId(msg?.turn_id) ?? context.session.activeTurnId;
      const itemId = asRuntimeItemId(msg?.call_id);
      const title = everyCodeCollabTitle(notification.method);
      const detail = readEveryCodeCollabDetail(msg);
      const completed = notification.method.endsWith("_end");
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          ...(turnId ? { turnId } : {}),
          ...(itemId ? { itemId } : {}),
          raw: rawBase,
        }),
        type: completed ? "item.completed" : "item.started",
        payload: {
          itemType: "collab_agent_tool_call",
          status: completed ? "completed" : "inProgress",
          title,
          ...(detail ? { detail } : {}),
          data: notification.params,
        },
      });
      return;
    }

    const ignoredReason = ignoredEveryCodeNotificationReason(notification.method);
    if (ignoredReason) {
      yield* Effect.logDebug("ignoring Every Code provider notification", {
        method: notification.method,
        reason: ignoredReason,
        threadId: context.session.threadId,
        activeTurnId: context.session.activeTurnId,
      });
      return;
    }

    yield* Effect.logDebug("unhandled Every Code provider notification", {
      method: notification.method,
      threadId: context.session.threadId,
      activeTurnId: context.session.activeTurnId,
    });
  });

  const handleRequest = Effect.fn("handleEveryCodeRequest")(function* (
    context: EveryCodeSessionContext,
    request: JsonRpcRequest,
  ) {
    const payload = asObject(request.params);
    const turnId = asTurnId(payload?.turnId ?? payload?.turn_id) ?? context.session.activeTurnId;
    const itemIdValue =
      nonEmptyTrimmed(payload?.callId ?? payload?.call_id ?? payload?.itemId) ??
      nonEmptyTrimmed(payload?.approvalId);
    const providerRequestIdValue =
      nonEmptyTrimmed(payload?.approvalId) ?? nonEmptyTrimmed(payload?.callId ?? payload?.call_id);
    const itemId = itemIdValue ? ProviderItemId.make(itemIdValue) : undefined;
    const providerRequestId = providerRequestIdValue
      ? RuntimeRequestId.make(providerRequestIdValue)
      : undefined;
    const rawBase = {
      source: "everyCode.app-server.request" as const,
      method: request.method,
      payload: request.params ?? {},
    };

    if (request.method === "dynamicToolCall" || request.method === "item/tool/call") {
      const requestId = ApprovalRequestId.make(randomUUID());
      const message = "Dynamic tool calls are not supported by T3 Code yet.";
      const toolName = nonEmptyTrimmed(payload?.tool) ?? "Dynamic tool call";
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          ...(turnId ? { turnId } : {}),
          ...(itemId ? { itemId: RuntimeItemId.make(String(itemId)) } : {}),
          requestId: RuntimeRequestId.make(String(requestId)),
          ...(providerRequestIdValue
            ? { providerRefs: { providerRequestId: providerRequestIdValue } }
            : {}),
          raw: rawBase,
        }),
        type: "request.opened",
        payload: {
          requestType: "dynamic_tool_call",
          detail: toolName,
          args: request.params ?? {},
        },
      });
      context.client.respond(request.id, {
        result: {
          output: message,
          contentItems: [
            {
              type: "inputText",
              text: message,
            },
          ],
          success: false,
        },
      });
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          ...(turnId ? { turnId } : {}),
          ...(itemId ? { itemId: RuntimeItemId.make(String(itemId)) } : {}),
          requestId: RuntimeRequestId.make(String(requestId)),
          ...(providerRequestIdValue
            ? { providerRefs: { providerRequestId: providerRequestIdValue } }
            : {}),
          raw: rawBase,
        }),
        type: "request.resolved",
        payload: {
          requestType: "dynamic_tool_call",
          decision: "unsupported",
          resolution: {
            success: false,
            message,
          },
        },
      });
      return;
    }

    if (request.method === "item/tool/requestUserInput") {
      const questions = toUserInputQuestions(payload);
      if (!questions) {
        context.client.respond(request.id, {
          error: {
            code: -32602,
            message: "Unsupported user-input request payload.",
          },
        });
        return;
      }

      const requestId = ApprovalRequestId.make(randomUUID());
      context.pendingUserInputs.set(requestId, {
        requestId,
        jsonRpcId: request.id,
        ...(turnId ? { turnId } : {}),
        ...(itemId ? { itemId } : {}),
      });
      yield* offerRuntimeEvent({
        ...sessionEventBase(context, {
          ...(turnId ? { turnId } : {}),
          ...(itemId ? { itemId: RuntimeItemId.make(String(itemId)) } : {}),
          requestId: RuntimeRequestId.make(String(requestId)),
          ...(providerRequestId
            ? { providerRefs: { providerRequestId: String(providerRequestId) } }
            : {}),
          raw: rawBase,
        }),
        type: "user-input.requested",
        payload: {
          questions,
        },
      });
      return;
    }

    const requestKind = pendingRequestKind(request.method);
    const requestType = pendingRequestType(request.method);
    if (!requestKind || !requestType) {
      context.client.respond(request.id, {
        error: {
          code: -32601,
          message: `Unsupported server request: ${request.method}`,
        },
      });
      return;
    }

    const requestId = ApprovalRequestId.make(randomUUID());
    context.pendingApprovals.set(requestId, {
      requestId,
      jsonRpcId: request.id,
      requestKind,
      requestType,
      legacyDecisionShape:
        request.method === "execCommandApproval" || request.method === "applyPatchApproval",
      ...(turnId ? { turnId } : {}),
      ...(itemId ? { itemId } : {}),
    });

    const detail =
      requestKind === "command"
        ? asArray(payload?.command)
            ?.filter((entry): entry is string => typeof entry === "string")
            .join(" ") || nonEmptyTrimmed(payload?.reason)
        : nonEmptyTrimmed(payload?.reason);

    yield* offerRuntimeEvent({
      ...sessionEventBase(context, {
        ...(turnId ? { turnId } : {}),
        ...(itemId ? { itemId: RuntimeItemId.make(String(itemId)) } : {}),
        requestId: RuntimeRequestId.make(String(requestId)),
        ...(providerRequestIdValue
          ? { providerRefs: { providerRequestId: providerRequestIdValue } }
          : {}),
        raw: rawBase,
      }),
      type: "request.opened",
      payload: {
        requestType,
        ...(detail ? { detail } : {}),
        args: request.params ?? {},
      },
    });
  });

  const attachListeners = (context: EveryCodeSessionContext) => {
    context.client.on("notification", (notification) => {
      runBackground(
        handleNotification(context, notification).pipe(Effect.catchCause(() => Effect.void)),
      );
    });

    context.client.on("request", (request) => {
      runBackground(handleRequest(context, request).pipe(Effect.catchCause(() => Effect.void)));
    });

    context.client.on("protocolError", (message) => {
      runBackground(
        offerRuntimeEvent({
          ...sessionEventBase(context),
          type: "runtime.error",
          payload: {
            message,
            class: "transport_error",
          },
        }).pipe(Effect.catchCause(() => Effect.void)),
      );
    });

    context.client.on("stderr", (message) => {
      const normalized = message.toLowerCase();
      if (normalized.includes("parsed conversation id from rollout file")) {
        return;
      }

      runBackground(
        offerRuntimeEvent({
          ...sessionEventBase(context),
          type: "runtime.warning",
          payload: {
            message,
          },
        }).pipe(Effect.catchCause(() => Effect.void)),
      );
    });

    context.client.on("error", (error) => {
      runBackground(
        Effect.gen(function* () {
          updateSession(context, {
            status: "error",
            lastError: error.message,
          });
          yield* offerRuntimeEvent({
            ...sessionEventBase(context),
            type: "runtime.error",
            payload: {
              message: error.message,
              class: "transport_error",
            },
          });
          yield* emitSessionState(context, "error", error.message);
        }).pipe(Effect.catchCause(() => Effect.void)),
      );
    });

    context.client.on("exit", (code, signal) => {
      if (context.stopping) {
        return;
      }

      const reason = `Every Code app-server exited (code=${code ?? "null"}, signal=${signal ?? "null"}).`;
      runBackground(
        Effect.gen(function* () {
          updateSession(context, {
            status: "closed",
            activeTurnId: undefined,
            lastError: code === 0 ? context.session.lastError : reason,
          });
          yield* offerRuntimeEvent({
            ...sessionEventBase(context),
            type: "session.exited",
            payload: {
              reason,
            },
          });
          sessions.delete(context.session.threadId);
        }).pipe(Effect.catchCause(() => Effect.void)),
      );
    });
  };

  const requireSession = (threadId: ThreadId): EveryCodeSessionContext => {
    const context = sessions.get(threadId);
    if (!context) {
      throw new ProviderAdapterSessionNotFoundError({
        provider: PROVIDER,
        threadId,
      });
    }
    if (context.session.status === "closed") {
      throw new ProviderAdapterSessionClosedError({
        provider: PROVIDER,
        threadId,
      });
    }
    return context;
  };

  const startSession: EveryCodeAdapterShape["startSession"] = Effect.fn("startEveryCodeSession")(
    function* (input) {
      if (input.provider !== undefined && input.provider !== PROVIDER) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "startSession",
          issue: `Expected provider '${PROVIDER}' but received '${input.provider}'.`,
        });
      }

      const everyCodeSettings = yield* serverSettingsService.getSettings.pipe(
        Effect.map((settings) => settings.providers.everyCode),
        Effect.mapError(
          (error) =>
            new ProviderAdapterProcessError({
              provider: PROVIDER,
              threadId: input.threadId,
              detail: error.message,
              cause: error,
            }),
        ),
      );

      let startedClient: AppServerClient | undefined;

      return yield* Effect.tryPromise({
        try: async () => {
          const now = new Date().toISOString();
          const resolvedCwd = input.cwd ?? process.cwd();
          const requestedModel =
            input.modelSelection?.provider === PROVIDER ? input.modelSelection.model : undefined;
          const client = new AppServerClient({
            label: "Every Code",
            binaryPath: everyCodeSettings.binaryPath,
            cwd: resolvedCwd,
            env: process.env,
          });
          startedClient = client;
          const context: EveryCodeSessionContext = {
            session: {
              provider: PROVIDER,
              status: "connecting",
              runtimeMode: input.runtimeMode,
              cwd: resolvedCwd,
              ...(requestedModel ? { model: requestedModel } : {}),
              threadId: input.threadId,
              createdAt: now,
              updatedAt: now,
            },
            client,
            conversationId: "",
            pendingApprovals: new Map(),
            pendingUserInputs: new Map(),
            supportsTurnStart: false,
            stopping: false,
          };
          sessions.set(input.threadId, context);
          attachListeners(context);

          await runPromise(emitSessionState(context, "starting"));
          await initializeAppServerClient(client);
          context.supportsTurnStart = await probeEveryCodeTurnStartSupport(client);

          const resumeCursor = readResumeCursor(input.resumeCursor);
          const conversationOverrides = makeEveryCodeNewConversationParams({
            ...(requestedModel ? { model: requestedModel } : {}),
            cwd: resolvedCwd,
            runtimeMode: input.runtimeMode,
          });
          const response = resumeCursor
            ? await client.request<unknown>("resumeConversation", {
                conversationId: resumeCursor.conversationId ?? null,
                path: resumeCursor.rolloutPath ?? null,
                history: null,
                overrides: conversationOverrides,
              })
            : await client.request<unknown>("newConversation", conversationOverrides);

          const responseRecord = asObject(response);
          const conversationId = nonEmptyTrimmed(responseRecord?.conversationId);
          if (!conversationId) {
            throw new Error("Every Code session start did not return a conversation id.");
          }
          context.conversationId = conversationId;
          const rolloutPath =
            nonEmptyTrimmed(responseRecord?.rolloutPath) ?? resumeCursor?.rolloutPath;
          if (rolloutPath) {
            context.rolloutPath = rolloutPath;
          }

          const listenerResponse = await client.request<unknown>("addConversationListener", {
            conversationId,
            experimentalRawEvents: false,
          });
          const subscriptionId = nonEmptyTrimmed(asObject(listenerResponse)?.subscriptionId);
          if (subscriptionId) {
            context.subscriptionId = subscriptionId;
          }

          updateSession(context, {
            status: "ready",
            model:
              nonEmptyTrimmed(responseRecord?.model) ?? requestedModel ?? context.session.model,
            resumeCursor: makeResumeCursor(context),
          });

          await runPromise(
            offerRuntimeEvent({
              ...sessionEventBase(context),
              type: "session.started",
              payload: {
                message: resumeCursor
                  ? "Resumed Every Code conversation"
                  : "Started Every Code conversation",
                resume: makeResumeCursor(context),
              },
            }),
          );
          await runPromise(
            offerRuntimeEvent({
              ...sessionEventBase(context),
              type: "thread.started",
              payload: {
                providerThreadId: conversationId,
              },
            }),
          );
          await runPromise(emitSessionState(context, "ready"));
          return { ...context.session };
        },
        catch: (cause) => {
          const pendingContext = sessions.get(input.threadId);
          (pendingContext?.client ?? startedClient)?.close(
            `Every Code session failed to start: ${cause instanceof Error ? cause.message : String(cause)}.`,
          );
          sessions.delete(input.threadId);
          return new ProviderAdapterProcessError({
            provider: PROVIDER,
            threadId: input.threadId,
            detail: `Failed to start Every Code adapter session: ${cause instanceof Error ? cause.message : String(cause)}.`,
            cause,
          });
        },
      });
    },
  );

  const resolveAttachment = Effect.fn("resolveEveryCodeAttachment")(function* (
    input: ProviderSendTurnInput,
    attachment: NonNullable<ProviderSendTurnInput["attachments"]>[number],
  ) {
    const attachmentPath = resolveAttachmentPath({
      attachmentsDir: serverConfig.attachmentsDir,
      attachment,
    });
    if (!attachmentPath) {
      return yield* new ProviderAdapterRequestError({
        provider: PROVIDER,
        method: "sendUserTurn",
        detail: `Invalid attachment id '${attachment.id}'.`,
      });
    }

    yield* fileSystem.readFile(attachmentPath).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "sendUserTurn",
            detail: `Failed to read attachment file: ${cause.message}.`,
            cause,
          }),
      ),
    );

    return {
      type: "localImage" as const,
      data: {
        path: attachmentPath,
      },
    };
  });

  const sendTurn: EveryCodeAdapterShape["sendTurn"] = Effect.fn("sendEveryCodeTurn")(
    function* (input) {
      const context = requireSession(input.threadId);
      if (input.interactionMode === "plan" && !context.supportsTurnStart) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "sendTurn",
          issue: "Every Code plan mode requires an app-server binary with turn/start support.",
        });
      }

      const everyCodeAttachments = yield* Effect.forEach(
        input.attachments ?? [],
        (attachment) => resolveAttachment(input, attachment),
        { concurrency: 1 },
      );

      const items = [
        ...(input.input
          ? [
              {
                type: "text" as const,
                data: {
                  text: input.input,
                  text_elements: [],
                },
              },
            ]
          : []),
        ...everyCodeAttachments,
      ];
      if (items.length === 0) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "sendTurn",
          issue: "Turn input must include text or attachments.",
        });
      }

      const turnId = TurnId.make(randomUUID());
      const sendCwd = context.session.cwd ?? process.cwd();
      const everyCodeSettings = mapRuntimeModeToEveryCodeSettings(
        context.session.runtimeMode,
        sendCwd,
      );
      const selectedModel =
        input.modelSelection?.provider === PROVIDER
          ? input.modelSelection.model
          : (context.session.model ?? "gpt-5.4");
      const selectedEffort =
        input.modelSelection?.provider === PROVIDER
          ? input.modelSelection.options?.reasoningEffort
          : undefined;
      const collaborationMode = makeEveryCodeV2CollaborationMode({
        interactionMode: input.interactionMode,
        model: selectedModel,
        ...(selectedEffort ? { effort: selectedEffort } : {}),
      });

      return yield* Effect.tryPromise({
        try: async () => {
          updateSession(context, {
            status: "running",
            activeTurnId: turnId,
            model: selectedModel,
            resumeCursor: makeResumeCursor(context),
          });
          if (collaborationMode) {
            const turnStartInput: unknown[] = [];
            for (const item of items) {
              const record = asObject(item);
              const data = asObject(record?.data);
              if (record?.type === "text") {
                const text = nonEmptyTrimmed(data?.text);
                if (text) {
                  turnStartInput.push({ type: "text", text, textElements: [] });
                }
                continue;
              }
              if (record?.type === "localImage") {
                const path = nonEmptyTrimmed(data?.path);
                if (path) {
                  turnStartInput.push({ type: "localImage", path });
                }
              }
            }
            const response = await context.client.request("turn/start", {
              threadId: context.conversationId,
              input: turnStartInput,
              cwd: sendCwd,
              approvalPolicy: everyCodeSettings.approvalPolicy,
              sandboxPolicy: makeEveryCodeV2SandboxPolicy(context.session.runtimeMode, sendCwd),
              model: selectedModel,
              ...(selectedEffort ? { effort: selectedEffort } : {}),
              summary: "auto",
              outputSchema: null,
              collaborationMode,
            });
            const startedTurnId = readTurnStartResponseTurnId(response);
            if (startedTurnId) {
              updateSession(context, { activeTurnId: startedTurnId });
              return {
                threadId: input.threadId,
                turnId: startedTurnId,
                resumeCursor: makeResumeCursor(context),
              };
            }
          } else {
            await context.client.request("sendUserTurn", {
              conversationId: context.conversationId,
              items,
              cwd: sendCwd,
              approvalPolicy: everyCodeSettings.approvalPolicy,
              sandboxPolicy: everyCodeSettings.sandboxPolicy,
              model: selectedModel,
              ...(selectedEffort ? { effort: selectedEffort } : {}),
              summary: "auto",
              outputSchema: null,
            });
          }
          return {
            threadId: input.threadId,
            turnId,
            resumeCursor: makeResumeCursor(context),
          };
        },
        catch: (cause) => {
          updateSession(context, {
            status: "ready",
            activeTurnId: undefined,
          });
          return new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "sendUserTurn",
            detail: cause instanceof Error ? cause.message : String(cause),
            cause,
          });
        },
      });
    },
  );

  const interruptTurn: EveryCodeAdapterShape["interruptTurn"] = (threadId) =>
    Effect.tryPromise({
      try: async () => {
        const context = requireSession(threadId);
        const interruptedTurnId = context.session.activeTurnId;
        if (!interruptedTurnId) {
          return;
        }
        await context.client.request("interruptConversation", {
          conversationId: context.conversationId,
        });
        await runPromise(resolvePendingTurnInteractions(context, interruptedTurnId));
        updateSession(context, {
          status: "ready",
          activeTurnId: undefined,
        });
        await runPromise(
          offerRuntimeEvent({
            ...sessionEventBase(context, { turnId: interruptedTurnId }),
            type: "turn.aborted",
            payload: {
              reason: "Conversation interrupted",
            },
          }),
        );
      },
      catch: (cause) =>
        asProviderAdapterError(cause) ??
        new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "interruptConversation",
          detail: cause instanceof Error ? cause.message : String(cause),
          cause,
        }),
    });

  const respondToRequest: EveryCodeAdapterShape["respondToRequest"] = (
    threadId,
    requestId,
    decision,
  ) =>
    Effect.tryPromise({
      try: async () => {
        const context = requireSession(threadId);
        const pending = context.pendingApprovals.get(requestId);
        if (!pending) {
          throw new Error(`Unknown pending approval request: ${String(requestId)}`);
        }

        context.pendingApprovals.delete(requestId);
        context.client.respond(pending.jsonRpcId, {
          result: {
            decision: toEveryCodeDecision(decision, pending.legacyDecisionShape),
          },
        });

        await runPromise(
          offerRuntimeEvent({
            ...sessionEventBase(context, {
              ...(pending.turnId ? { turnId: pending.turnId } : {}),
              ...(pending.itemId ? { itemId: RuntimeItemId.make(String(pending.itemId)) } : {}),
              requestId: RuntimeRequestId.make(String(requestId)),
            }),
            type: "request.resolved",
            payload: {
              requestType: pending.requestType,
              decision,
            },
          }),
        );
      },
      catch: (cause) =>
        asProviderAdapterError(cause) ??
        new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "request/respond",
          detail: cause instanceof Error ? cause.message : String(cause),
          cause,
        }),
    });

  const respondToUserInput: EveryCodeAdapterShape["respondToUserInput"] = (
    threadId,
    requestId,
    answers,
  ) =>
    Effect.tryPromise({
      try: async () => {
        const context = requireSession(threadId);
        const pending = context.pendingUserInputs.get(requestId);
        if (!pending) {
          throw new Error(`Unknown pending user input request: ${String(requestId)}`);
        }

        context.pendingUserInputs.delete(requestId);
        context.client.respond(pending.jsonRpcId, {
          result: {
            answers: toCanonicalUserInputAnswers(answers),
          },
        });

        await runPromise(
          offerRuntimeEvent({
            ...sessionEventBase(context, {
              ...(pending.turnId ? { turnId: pending.turnId } : {}),
              ...(pending.itemId ? { itemId: RuntimeItemId.make(String(pending.itemId)) } : {}),
              requestId: RuntimeRequestId.make(String(requestId)),
            }),
            type: "user-input.resolved",
            payload: {
              answers,
            },
          }),
        );
      },
      catch: (cause) =>
        asProviderAdapterError(cause) ??
        new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "user-input/respond",
          detail: cause instanceof Error ? cause.message : String(cause),
          cause,
        }),
    });

  const stopSession: EveryCodeAdapterShape["stopSession"] = (threadId) =>
    Effect.gen(function* () {
      const context = requireSession(threadId);
      yield* closeSession(context, {
        reason: "Session stopped",
        graceful: true,
      });
    });

  const setThreadOwnership: EveryCodeAdapterShape["setThreadOwnership"] = Effect.fn(
    "setEveryCodeThreadOwnership",
  )(function* (input) {
    const everyCodeSettings = yield* serverSettingsService.getSettings.pipe(
      Effect.map((settings) => settings.providers.everyCode),
      Effect.mapError(
        (error) =>
          new ProviderAdapterProcessError({
            provider: PROVIDER,
            threadId: input.threadId,
            detail: error.message,
            cause: error,
          }),
      ),
    );

    return yield* Effect.tryPromise({
      try: async () => {
        const activeContext = sessions.get(input.threadId);
        const client =
          activeContext?.client ??
          new AppServerClient({
            label: "Every Code",
            binaryPath: everyCodeSettings.binaryPath,
            cwd: input.cwd ?? process.cwd(),
            env: process.env,
          });
        const usedEphemeralClient = activeContext === undefined;

        try {
          if (usedEphemeralClient) {
            await initializeAppServerClient(client);
          }

          const response = await client.request("thread/ownership/set", {
            threadId: input.conversationId,
            owner: toAppServerThreadOwner(input.owner),
          });
          const ownership = readSessionOwnershipFromThreadResult(response);
          if (!ownership) {
            throw new Error("Every Code ownership update did not return thread ownership.");
          }
          return ownership;
        } finally {
          if (usedEphemeralClient) {
            client.close("Every Code ownership update completed.");
          }
        }
      },
      catch: (cause) =>
        asProviderAdapterError(cause) ??
        new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "thread/ownership/set",
          detail: cause instanceof Error ? cause.message : String(cause),
          cause,
        }),
    });
  });

  const listSessions: EveryCodeAdapterShape["listSessions"] = () =>
    Effect.sync(() => Array.from(sessions.values(), ({ session }) => ({ ...session })));

  const hasSession: EveryCodeAdapterShape["hasSession"] = (threadId) =>
    Effect.sync(() => sessions.has(threadId));

  const unsupportedMethodError = (threadId: ThreadId, method: string) =>
    new ProviderAdapterRequestError({
      provider: PROVIDER,
      method,
      detail: `Every Code does not expose ${method} through the current adapter.`,
      cause: new Error(`${method} is unsupported for Every Code.`),
    });

  const readThread: EveryCodeAdapterShape["readThread"] = (threadId) =>
    Effect.fail(unsupportedMethodError(threadId, "conversation/read"));

  const rollbackThread: EveryCodeAdapterShape["rollbackThread"] = (threadId) =>
    Effect.fail(unsupportedMethodError(threadId, "conversation/rollback"));

  const stopAll: EveryCodeAdapterShape["stopAll"] = () =>
    Effect.forEach(Array.from(sessions.values()), (context) =>
      closeSession(context, {
        reason: "Session stopped",
        graceful: true,
      }),
    ).pipe(Effect.asVoid);

  return {
    provider: PROVIDER,
    capabilities: getProviderAdapterCapabilities(PROVIDER),
    startSession,
    sendTurn,
    interruptTurn,
    respondToRequest,
    respondToUserInput,
    stopSession,
    setThreadOwnership,
    listSessions,
    hasSession,
    readThread,
    rollbackThread,
    stopAll,
    streamEvents: Stream.fromQueue(runtimeEventQueue),
  } satisfies EveryCodeAdapterShape;
});

export const EveryCodeAdapterLive = Layer.effect(EveryCodeAdapter, makeEveryCodeAdapter());

export function makeEveryCodeAdapterLive(options?: EveryCodeAdapterLiveOptions) {
  return Layer.effect(EveryCodeAdapter, makeEveryCodeAdapter(options));
}
