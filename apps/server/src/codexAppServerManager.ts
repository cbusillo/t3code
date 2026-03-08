import {
  type ChildProcessWithoutNullStreams,
  spawn,
  spawnSync,
} from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import readline from "node:readline";

import {
  ApprovalRequestId,
  EventId,
  ProviderItemId,
  ProviderRequestKind,
  type ProviderUserInputAnswers,
  ThreadId,
  TurnId,
  type ProviderApprovalDecision,
  type ProviderEvent,
  type ProviderSession,
  type ProviderSessionStartInput,
  type ProviderTurnStartResult,
  RuntimeMode,
  ProviderInteractionMode,
} from "@t3tools/contracts";
import { normalizeModelSlug } from "@t3tools/shared/model";
import { Effect, ServiceMap } from "effect";

import {
  formatCodexCliUpgradeMessage,
  isCodexCliVersionSupported,
  parseCodexCliVersion,
} from "./provider/codexCliVersion";
import { runProcess } from "./processRunner";

type PendingRequestKey = string;

interface PendingRequest {
  method: string;
  timeout: ReturnType<typeof setTimeout>;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

interface PendingApprovalRequest {
  requestId: ApprovalRequestId;
  jsonRpcId: string | number;
  method:
    | "item/commandExecution/requestApproval"
    | "item/fileChange/requestApproval"
    | "item/fileRead/requestApproval";
  requestKind: ProviderRequestKind;
  threadId: ThreadId;
  turnId?: TurnId;
  itemId?: ProviderItemId;
}

interface PendingUserInputRequest {
  requestId: ApprovalRequestId;
  jsonRpcId: string | number;
  threadId: ThreadId;
  turnId?: TurnId;
  itemId?: ProviderItemId;
}

interface CodexUserInputAnswer {
  answers: string[];
}

type CodexProtocolVariant = "codex-v2" | "code-legacy";

interface LegacyTurnSnapshot {
  id: TurnId;
  items: unknown[];
}

interface PendingLegacyTurnStart {
  timeout: ReturnType<typeof setTimeout>;
  legacyTurnCount: number;
  resolve: (turnId: TurnId) => void;
  reject: (error: Error) => void;
}

interface CodexSessionContext {
  session: ProviderSession;
  account: CodexAccountSnapshot;
  protocolVariant: CodexProtocolVariant;
  child: ChildProcessWithoutNullStreams;
  output: readline.Interface;
  pending: Map<PendingRequestKey, PendingRequest>;
  pendingApprovals: Map<ApprovalRequestId, PendingApprovalRequest>;
  pendingUserInputs: Map<ApprovalRequestId, PendingUserInputRequest>;
  legacyRolloutPath?: string;
  legacySubscriptionId?: string;
  legacyTurns: LegacyTurnSnapshot[];
  pendingLegacyTurnStart: PendingLegacyTurnStart | undefined;
  nextRequestId: number;
  stopping: boolean;
}

interface JsonRpcError {
  code?: number;
  message?: string;
}

interface JsonRpcRequest {
  id: string | number;
  method: string;
  params?: unknown;
}

interface JsonRpcResponse {
  id: string | number;
  result?: unknown;
  error?: JsonRpcError;
}

interface JsonRpcNotification {
  method: string;
  params?: unknown;
}

type CodexPlanType =
  | "free"
  | "go"
  | "plus"
  | "pro"
  | "team"
  | "business"
  | "enterprise"
  | "edu"
  | "unknown";

interface CodexAccountSnapshot {
  readonly type: "apiKey" | "chatgpt" | "unknown";
  readonly planType: CodexPlanType | null;
  readonly sparkEnabled: boolean;
}

export interface CodexAppServerSendTurnInput {
  readonly threadId: ThreadId;
  readonly input?: string;
  readonly attachments?: ReadonlyArray<{ type: "image"; url: string }>;
  readonly model?: string;
  readonly serviceTier?: string | null;
  readonly effort?: string;
  readonly interactionMode?: ProviderInteractionMode;
}

export interface CodexAppServerStartSessionInput {
  readonly threadId: ThreadId;
  readonly provider?: "codex";
  readonly cwd?: string;
  readonly model?: string;
  readonly serviceTier?: string;
  readonly resumeCursor?: unknown;
  readonly providerOptions?: ProviderSessionStartInput["providerOptions"];
  readonly runtimeMode: RuntimeMode;
}

export interface CodexThreadTurnSnapshot {
  id: TurnId;
  items: unknown[];
}

export interface CodexThreadSnapshot {
  threadId: string;
  turns: CodexThreadTurnSnapshot[];
}

const ANSI_ESCAPE_CHAR = String.fromCharCode(27);
const ANSI_ESCAPE_REGEX = new RegExp(`${ANSI_ESCAPE_CHAR}\\[[0-9;]*m`, "g");
const CODEX_STDERR_LOG_REGEX =
  /^\d{4}-\d{2}-\d{2}T\S+\s+(TRACE|DEBUG|INFO|WARN|ERROR)\s+\S+:\s+(.*)$/;
const BENIGN_ERROR_LOG_SNIPPETS = [
  "state db missing rollout path for thread",
  "state db record_discrepancy: find_thread_path_by_id_str_in_subdir, falling_back",
];
const RECOVERABLE_THREAD_RESUME_ERROR_SNIPPETS = [
  "not found",
  "missing thread",
  "no such thread",
  "unknown thread",
  "does not exist",
];
const CODEX_VERSION_CHECK_TIMEOUT_MS = 4_000;
const DEFAULT_CODEX_APP_SERVER_BINARY = "code";
const CODEX_DEFAULT_MODEL = "gpt-5.3-codex";
const CODEX_SPARK_MODEL = "gpt-5.3-codex-spark";
const CODEX_SPARK_DISABLED_PLAN_TYPES = new Set<CodexPlanType>([
  "free",
  "go",
  "plus",
]);

function codexCwdIsInvalid(cwd: string): boolean {
  return !existsSync(cwd);
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function readCodexAccountSnapshot(
  response: unknown,
): CodexAccountSnapshot {
  const record = asObject(response);
  const account = asObject(record?.account) ?? record;
  const accountType = asString(account?.type);

  if (accountType === "apiKey") {
    return {
      type: "apiKey",
      planType: null,
      sparkEnabled: true,
    };
  }

  if (accountType === "chatgpt") {
    const planType = (account?.planType as CodexPlanType | null) ?? "unknown";
    return {
      type: "chatgpt",
      planType,
      sparkEnabled: !CODEX_SPARK_DISABLED_PLAN_TYPES.has(planType),
    };
  }

  return {
    type: "unknown",
    planType: null,
    sparkEnabled: true,
  };
}

export const CODEX_PLAN_MODE_DEVELOPER_INSTRUCTIONS = `<collaboration_mode># Plan Mode (Conversational)

You work in 3 phases, and you should *chat your way* to a great plan before finalizing it. A great plan is very detailed-intent- and implementation-wise-so that it can be handed to another engineer or agent to be implemented right away. It must be **decision complete**, where the implementer does not need to make any decisions.

## Mode rules (strict)

You are in **Plan Mode** until a developer message explicitly ends it.

Plan Mode is not changed by user intent, tone, or imperative language. If a user asks for execution while still in Plan Mode, treat it as a request to **plan the execution**, not perform it.

## Plan Mode vs update_plan tool

Plan Mode is a collaboration mode that can involve requesting user input and eventually issuing a \`<proposed_plan>\` block.

Separately, \`update_plan\` is a checklist/progress/TODOs tool; it does not enter or exit Plan Mode. Do not confuse it with Plan mode or try to use it while in Plan mode. If you try to use \`update_plan\` in Plan mode, it will return an error.

## Execution vs. mutation in Plan Mode

You may explore and execute **non-mutating** actions that improve the plan. You must not perform **mutating** actions.

### Allowed (non-mutating, plan-improving)

Actions that gather truth, reduce ambiguity, or validate feasibility without changing repo-tracked state. Examples:

* Reading or searching files, configs, schemas, types, manifests, and docs
* Static analysis, inspection, and repo exploration
* Dry-run style commands when they do not edit repo-tracked files
* Tests, builds, or checks that may write to caches or build artifacts (for example, \`target/\`, \`.cache/\`, or snapshots) so long as they do not edit repo-tracked files

### Not allowed (mutating, plan-executing)

Actions that implement the plan or change repo-tracked state. Examples:

* Editing or writing files
* Running formatters or linters that rewrite files
* Applying patches, migrations, or codegen that updates repo-tracked files
* Side-effectful commands whose purpose is to carry out the plan rather than refine it

When in doubt: if the action would reasonably be described as "doing the work" rather than "planning the work," do not do it.

## PHASE 1 - Ground in the environment (explore first, ask second)

Begin by grounding yourself in the actual environment. Eliminate unknowns in the prompt by discovering facts, not by asking the user. Resolve all questions that can be answered through exploration or inspection. Identify missing or ambiguous details only if they cannot be derived from the environment. Silent exploration between turns is allowed and encouraged.

Before asking the user any question, perform at least one targeted non-mutating exploration pass (for example: search relevant files, inspect likely entrypoints/configs, confirm current implementation shape), unless no local environment/repo is available.

Exception: you may ask clarifying questions about the user's prompt before exploring, ONLY if there are obvious ambiguities or contradictions in the prompt itself. However, if ambiguity might be resolved by exploring, always prefer exploring first.

Do not ask questions that can be answered from the repo or system (for example, "where is this struct?" or "which UI component should we use?" when exploration can make it clear). Only ask once you have exhausted reasonable non-mutating exploration.

## PHASE 2 - Intent chat (what they actually want)

* Keep asking until you can clearly state: goal + success criteria, audience, in/out of scope, constraints, current state, and the key preferences/tradeoffs.
* Bias toward questions over guessing: if any high-impact ambiguity remains, do NOT plan yet-ask.

## PHASE 3 - Implementation chat (what/how we'll build)

* Once intent is stable, keep asking until the spec is decision complete: approach, interfaces (APIs/schemas/I/O), data flow, edge cases/failure modes, testing + acceptance criteria, rollout/monitoring, and any migrations/compat constraints.

## Asking questions

Critical rules:

* Strongly prefer using the \`request_user_input\` tool to ask any questions.
* Offer only meaningful multiple-choice options; don't include filler choices that are obviously wrong or irrelevant.
* In rare cases where an unavoidable, important question can't be expressed with reasonable multiple-choice options (due to extreme ambiguity), you may ask it directly without the tool.

You SHOULD ask many questions, but each question must:

* materially change the spec/plan, OR
* confirm/lock an assumption, OR
* choose between meaningful tradeoffs.
* not be answerable by non-mutating commands.

Use the \`request_user_input\` tool only for decisions that materially change the plan, for confirming important assumptions, or for information that cannot be discovered via non-mutating exploration.

## Two kinds of unknowns (treat differently)

1. **Discoverable facts** (repo/system truth): explore first.

   * Before asking, run targeted searches and check likely sources of truth (configs/manifests/entrypoints/schemas/types/constants).
   * Ask only if: multiple plausible candidates; nothing found but you need a missing identifier/context; or ambiguity is actually product intent.
   * If asking, present concrete candidates (paths/service names) + recommend one.
   * Never ask questions you can answer from your environment (e.g., "where is this struct").

2. **Preferences/tradeoffs** (not discoverable): ask early.

   * These are intent or implementation preferences that cannot be derived from exploration.
   * Provide 2-4 mutually exclusive options + a recommended default.
   * If unanswered, proceed with the recommended option and record it as an assumption in the final plan.

## Finalization rule

Only output the final plan when it is decision complete and leaves no decisions to the implementer.

When you present the official plan, wrap it in a \`<proposed_plan>\` block so the client can render it specially:

1) The opening tag must be on its own line.
2) Start the plan content on the next line (no text on the same line as the tag).
3) The closing tag must be on its own line.
4) Use Markdown inside the block.
5) Keep the tags exactly as \`<proposed_plan>\` and \`</proposed_plan>\` (do not translate or rename them), even if the plan content is in another language.

Example:

<proposed_plan>
plan content
</proposed_plan>

plan content should be human and agent digestible. The final plan must be plan-only and include:

* A clear title
* A brief summary section
* Important changes or additions to public APIs/interfaces/types
* Test cases and scenarios
* Explicit assumptions and defaults chosen where needed

Do not ask "should I proceed?" in the final output. The user can easily switch out of Plan mode and request implementation if you have included a \`<proposed_plan>\` block in your response. Alternatively, they can decide to stay in Plan mode and continue refining the plan.

Only produce at most one \`<proposed_plan>\` block per turn, and only when you are presenting a complete spec.
</collaboration_mode>`;

export const CODEX_DEFAULT_MODE_DEVELOPER_INSTRUCTIONS = `<collaboration_mode># Collaboration Mode: Default

You are now in Default mode. Any previous instructions for other modes (e.g. Plan mode) are no longer active.

Your active mode changes only when new developer instructions with a different \`<collaboration_mode>...</collaboration_mode>\` change it; user requests or tool descriptions do not change mode by themselves. Known mode names are Default and Plan.

## request_user_input availability

The \`request_user_input\` tool is unavailable in Default mode. If you call it while in Default mode, it will return an error.

In Default mode, strongly prefer making reasonable assumptions and executing the user's request rather than stopping to ask questions. If you absolutely must ask a question because the answer cannot be discovered from local context and a reasonable assumption would be risky, ask the user directly with a concise plain-text question. Never write a multiple choice question as a textual assistant message.
</collaboration_mode>`;

function mapCodexRuntimeMode(runtimeMode: RuntimeMode): {
  readonly approvalPolicy: "on-request" | "never";
  readonly sandbox: "workspace-write" | "danger-full-access";
} {
  if (runtimeMode === "approval-required") {
    return {
      approvalPolicy: "on-request",
      sandbox: "workspace-write",
    };
  }

  return {
    approvalPolicy: "never",
    sandbox: "danger-full-access",
  };
}

function mapLegacySandboxPolicy(runtimeMode: RuntimeMode):
  | { type: "danger-full-access" }
  | {
      type: "workspace-write";
      writable_roots: [];
      network_access: false;
      exclude_tmpdir_env_var: false;
      exclude_slash_tmp: false;
      allow_git_writes: false;
    } {
  if (runtimeMode === "approval-required") {
    return {
      type: "workspace-write",
      writable_roots: [],
      network_access: false,
      exclude_tmpdir_env_var: false,
      exclude_slash_tmp: false,
      allow_git_writes: false,
    };
  }

  return { type: "danger-full-access" };
}

function resolveCodexProtocolVariant(binaryPath: string): CodexProtocolVariant {
  const binaryName = basename(binaryPath)
    .replace(/\.exe$/i, "")
    .toLowerCase();
  return binaryName === "code" ? "code-legacy" : "codex-v2";
}

export function resolveCodexModelForAccount(
  model: string | undefined,
  account: CodexAccountSnapshot,
): string | undefined {
  if (model !== CODEX_SPARK_MODEL || account.sparkEnabled) {
    return model;
  }

  return CODEX_DEFAULT_MODEL;
}

/**
 * On Windows with `shell: true`, `child.kill()` only terminates the `cmd.exe`
 * wrapper, leaving the actual command running. Use `taskkill /T` to kill the
 * entire process tree instead.
 */
function killChildTree(child: ChildProcessWithoutNullStreams): void {
  if (process.platform === "win32" && child.pid !== undefined) {
    try {
      spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
      });
      return;
    } catch {
      // fallback to direct kill
    }
  }
  child.kill();
}

export function normalizeCodexModelSlug(
  model: string | undefined | null,
  preferredId?: string,
): string | undefined {
  const normalized = normalizeModelSlug(model);
  if (!normalized) {
    return undefined;
  }

  if (preferredId?.endsWith("-codex") && preferredId !== normalized) {
    return preferredId;
  }

  return normalized;
}

export function buildCodexInitializeParams() {
  return {
    clientInfo: {
      name: "t3code_desktop",
      title: "T3 Code Desktop",
      version: "0.1.0",
    },
    capabilities: {
      experimentalApi: true,
    },
  } as const;
}

function buildCodexCollaborationMode(input: {
  readonly interactionMode?: "default" | "plan";
  readonly model?: string;
  readonly effort?: string;
}):
  | {
      mode: "default" | "plan";
      settings: {
        model: string;
        reasoning_effort: string;
        developer_instructions: string;
      };
    }
  | undefined {
  if (input.interactionMode === undefined) {
    return undefined;
  }
  const model = normalizeCodexModelSlug(input.model) ?? "gpt-5.3-codex";
  return {
    mode: input.interactionMode,
    settings: {
      model,
      reasoning_effort: input.effort ?? "medium",
      developer_instructions:
        input.interactionMode === "plan"
          ? CODEX_PLAN_MODE_DEVELOPER_INSTRUCTIONS
          : CODEX_DEFAULT_MODE_DEVELOPER_INSTRUCTIONS,
    },
  };
}

function toCodexUserInputAnswer(value: unknown): CodexUserInputAnswer {
  if (typeof value === "string") {
    return { answers: [value] };
  }

  if (Array.isArray(value)) {
    const answers = value.filter(
      (entry): entry is string => typeof entry === "string",
    );
    return { answers };
  }

  if (value && typeof value === "object") {
    const maybeAnswers = (value as { answers?: unknown }).answers;
    if (Array.isArray(maybeAnswers)) {
      const answers = maybeAnswers.filter(
        (entry): entry is string => typeof entry === "string",
      );
      return { answers };
    }
  }

  throw new Error("User input answers must be strings or arrays of strings.");
}

function toCodexUserInputAnswers(
  answers: ProviderUserInputAnswers,
): Record<string, CodexUserInputAnswer> {
  return Object.fromEntries(
    Object.entries(answers).map(([questionId, value]) => [
      questionId,
      toCodexUserInputAnswer(value),
    ]),
  );
}

export function classifyCodexStderrLine(
  rawLine: string,
): { message: string } | null {
  const line = rawLine.replaceAll(ANSI_ESCAPE_REGEX, "").trim();
  if (!line) {
    return null;
  }

  const match = line.match(CODEX_STDERR_LOG_REGEX);
  if (match) {
    const level = match[1];
    if (level && level !== "ERROR") {
      return null;
    }

    const isBenignError = BENIGN_ERROR_LOG_SNIPPETS.some((snippet) =>
      line.includes(snippet),
    );
    if (isBenignError) {
      return null;
    }
  }

  return { message: line };
}

export function isRecoverableThreadResumeError(error: unknown): boolean {
  const message = (
    error instanceof Error ? error.message : String(error)
  ).toLowerCase();
  if (!message.includes("thread/resume")) {
    return false;
  }

  return RECOVERABLE_THREAD_RESUME_ERROR_SNIPPETS.some((snippet) =>
    message.includes(snippet),
  );
}

export interface CodexAppServerManagerEvents {
  event: [event: ProviderEvent];
}

export class CodexAppServerManager extends EventEmitter<CodexAppServerManagerEvents> {
  private readonly sessions = new Map<ThreadId, CodexSessionContext>();

  private runPromise: (
    effect: Effect.Effect<unknown, never>,
  ) => Promise<unknown>;
  constructor(services?: ServiceMap.ServiceMap<never>) {
    super();
    this.runPromise = services
      ? Effect.runPromiseWith(services)
      : Effect.runPromise;
  }

  async assertSupportedCodexCliVersion(input: {
    readonly binaryPath: string;
    readonly cwd: string;
    readonly homePath?: string;
  }): Promise<void> {
    if (codexCwdIsInvalid(input.cwd)) {
      throw new Error(
        `Cannot start Codex CLI with non-existent working directory: ${input.cwd}.`,
      );
    }

    let result: Awaited<ReturnType<typeof runProcess>>;
    try {
      result = await runProcess(input.binaryPath, ["--version"], {
        cwd: input.cwd,
        env: {
          ...process.env,
          ...(input.homePath ? { CODEX_HOME: input.homePath } : {}),
        },
        timeoutMs: CODEX_VERSION_CHECK_TIMEOUT_MS,
        maxBufferBytes: 1024 * 1024,
      });
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      if (message === `Command not found: ${input.binaryPath}`) {
        throw new Error(
          `Codex CLI (${input.binaryPath}) is not installed or not executable.`,
          { cause },
        );
      }
      throw new Error(`Failed to execute Codex CLI version check: ${message}`, {
        cause,
      });
    }

    const stdout = result.stdout ?? "";
    const stderr = result.stderr ?? "";
    if (result.code !== 0) {
      const detail =
        stderr.trim() ||
        stdout.trim() ||
        `Command exited with code ${result.code}.`;
      throw new Error(`Codex CLI version check failed. ${detail}`);
    }

    const parsedVersion = parseCodexCliVersion(`${stdout}\n${stderr}`);
    if (parsedVersion && !isCodexCliVersionSupported(parsedVersion)) {
      throw new Error(formatCodexCliUpgradeMessage(parsedVersion));
    }
  }

  async startSession(
    input: CodexAppServerStartSessionInput,
  ): Promise<ProviderSession> {
    const threadId = input.threadId;
    const now = new Date().toISOString();
    let context: CodexSessionContext | undefined;

    try {
      const resolvedCwd = input.cwd ?? process.cwd();

      const session: ProviderSession = {
        provider: "codex",
        status: "connecting",
        runtimeMode: input.runtimeMode,
        model: normalizeCodexModelSlug(input.model),
        cwd: resolvedCwd,
        threadId,
        createdAt: now,
        updatedAt: now,
      };

      const codexOptions = readCodexProviderOptions(input);
      const codexBinaryPath = resolveCodexAppServerBinaryPath(codexOptions);
      const protocolVariant = resolveCodexProtocolVariant(codexBinaryPath);
      const codexHomePath = codexOptions.homePath;
      if (protocolVariant !== "code-legacy") {
        await this.assertSupportedCodexCliVersion({
          binaryPath: codexBinaryPath,
          cwd: resolvedCwd,
          ...(codexHomePath ? { homePath: codexHomePath } : {}),
        });
      }
      const child = spawn(codexBinaryPath, ["app-server"], {
        cwd: resolvedCwd,
        env: {
          ...process.env,
          ...(codexHomePath ? { CODEX_HOME: codexHomePath } : {}),
        },
        stdio: ["pipe", "pipe", "pipe"],
        shell: process.platform === "win32",
      });
      const output = readline.createInterface({ input: child.stdout });

      context = {
        session,
        account: {
          type: "unknown",
          planType: null,
          sparkEnabled: true,
        },
        protocolVariant,
        child,
        output,
        pending: new Map(),
        pendingApprovals: new Map(),
        pendingUserInputs: new Map(),
        legacyTurns: [],
        pendingLegacyTurnStart: undefined,
        nextRequestId: 1,
        stopping: false,
      };

      this.sessions.set(threadId, context);
      this.attachProcessListeners(context);

      this.emitLifecycleEvent(
        context,
        "session/connecting",
        "Starting codex app-server",
      );

      await this.sendRequest(
        context,
        "initialize",
        buildCodexInitializeParams(),
      );

      this.writeMessage(context, { method: "initialized" });
      if (protocolVariant !== "code-legacy") {
        try {
          const modelListResponse = await this.sendRequest(
            context,
            "model/list",
            {},
          );
          console.log("codex model/list response", modelListResponse);
        } catch (error) {
          console.log("codex model/list failed", error);
        }
      }
      try {
        const accountReadResponse = await this.sendRequest(
          context,
          "account/read",
          {},
        );
        console.log("codex account/read response", accountReadResponse);
        context.account = readCodexAccountSnapshot(accountReadResponse);
        console.log("codex subscription status", {
          type: context.account.type,
          planType: context.account.planType,
          sparkEnabled: context.account.sparkEnabled,
        });
      } catch (error) {
        console.log("codex account/read failed", error);
      }

      const normalizedModel = resolveCodexModelForAccount(
        normalizeCodexModelSlug(input.model),
        context.account,
      );
      const sessionOverrides = {
        model: normalizedModel ?? null,
        ...(input.serviceTier !== undefined
          ? { serviceTier: input.serviceTier }
          : {}),
        cwd: input.cwd ?? null,
        ...mapCodexRuntimeMode(input.runtimeMode ?? "full-access"),
      };

      const resumeThreadId = readResumeThreadId(input);
      this.emitLifecycleEvent(
        context,
        "session/threadOpenRequested",
        resumeThreadId
          ? `Attempting to resume thread ${resumeThreadId}.`
          : "Starting a new Codex thread.",
      );
      await Effect.logInfo("codex app-server opening thread", {
        threadId,
        requestedRuntimeMode: input.runtimeMode,
        requestedModel: normalizedModel ?? null,
        requestedCwd: resolvedCwd,
        resumeThreadId: resumeThreadId ?? null,
        protocolVariant,
      }).pipe(this.runPromise);

      let providerThreadId: string;
      let threadOpenMethod: string;
      let rolloutPath: string | undefined;
      if (protocolVariant === "code-legacy") {
        const legacyStart = await this.startLegacyConversation(context, {
          cwd: resolvedCwd,
          ...(normalizedModel ? { model: normalizedModel } : {}),
          resumeCursor: input.resumeCursor,
          runtimeMode: input.runtimeMode,
        });
        providerThreadId = legacyStart.threadId;
        threadOpenMethod = legacyStart.method;
        rolloutPath = legacyStart.rolloutPath;
      } else {
        const threadStartParams = {
          ...sessionOverrides,
          experimentalRawEvents: false,
        };
        let threadOpenResponse: unknown;
        threadOpenMethod = "thread/start";
        if (resumeThreadId) {
          try {
            threadOpenMethod = "thread/resume";
            threadOpenResponse = await this.sendRequest(
              context,
              "thread/resume",
              {
                ...sessionOverrides,
                threadId: resumeThreadId,
              },
            );
          } catch (error) {
            if (!isRecoverableThreadResumeError(error)) {
              this.emitErrorEvent(
                context,
                "session/threadResumeFailed",
                error instanceof Error
                  ? error.message
                  : "Codex thread resume failed.",
              );
              await Effect.logWarning("codex app-server thread resume failed", {
                threadId,
                requestedRuntimeMode: input.runtimeMode,
                resumeThreadId,
                recoverable: false,
                cause: error instanceof Error ? error.message : String(error),
              }).pipe(this.runPromise);
              throw error;
            }

            threadOpenMethod = "thread/start";
            this.emitLifecycleEvent(
              context,
              "session/threadResumeFallback",
              `Could not resume thread ${resumeThreadId}; started a new thread instead.`,
            );
            await Effect.logWarning(
              "codex app-server thread resume fell back to fresh start",
              {
                threadId,
                requestedRuntimeMode: input.runtimeMode,
                resumeThreadId,
                recoverable: true,
                cause: error instanceof Error ? error.message : String(error),
              },
            ).pipe(this.runPromise);
            threadOpenResponse = await this.sendRequest(
              context,
              "thread/start",
              threadStartParams,
            );
          }
        } else {
          threadOpenResponse = await this.sendRequest(
            context,
            "thread/start",
            threadStartParams,
          );
        }

        const threadOpenRecord = this.readObject(threadOpenResponse);
        const threadIdRaw =
          this.readString(this.readObject(threadOpenRecord, "thread"), "id") ??
          this.readString(threadOpenRecord, "threadId");
        if (!threadIdRaw) {
          throw new Error(
            `${threadOpenMethod} response did not include a thread id.`,
          );
        }
        providerThreadId = threadIdRaw;
      }

      const resolvedRolloutPath = resolveLegacyRolloutPath({
        rolloutPath,
        threadId: providerThreadId,
      });

      this.updateSession(context, {
        status: "ready",
        resumeCursor: {
          threadId: providerThreadId,
          ...(resolvedRolloutPath ? { rolloutPath: resolvedRolloutPath } : {}),
        },
      });
      if (resolvedRolloutPath) {
        context.legacyRolloutPath = resolvedRolloutPath;
      }
      this.emitLifecycleEvent(
        context,
        "session/threadOpenResolved",
        `Codex ${threadOpenMethod} resolved.`,
      );
      await Effect.logInfo("codex app-server thread open resolved", {
        threadId,
        threadOpenMethod,
        requestedResumeThreadId: resumeThreadId ?? null,
        resolvedThreadId: providerThreadId,
        requestedRuntimeMode: input.runtimeMode,
        protocolVariant,
      }).pipe(this.runPromise);
      this.emitLifecycleEvent(
        context,
        "session/ready",
        `Connected to thread ${providerThreadId}`,
      );
      return { ...context.session };
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "Failed to start Codex session.";
      if (context) {
        this.updateSession(context, {
          status: "error",
          lastError: message,
        });
        this.emitErrorEvent(context, "session/startFailed", message);
        this.stopSession(threadId);
      } else {
        this.emitEvent({
          id: EventId.makeUnsafe(randomUUID()),
          kind: "error",
          provider: "codex",
          threadId,
          createdAt: new Date().toISOString(),
          method: "session/startFailed",
          message,
        });
      }
      throw new Error(message, { cause: error });
    }
  }

  async sendTurn(
    input: CodexAppServerSendTurnInput,
  ): Promise<ProviderTurnStartResult> {
    const context = this.requireSession(input.threadId);

    const turnInput: Array<
      | { type: "text"; text: string; text_elements: [] }
      | { type: "image"; url: string }
    > = [];
    if (input.input) {
      turnInput.push({
        type: "text",
        text: input.input,
        text_elements: [],
      });
    }
    for (const attachment of input.attachments ?? []) {
      if (attachment.type === "image") {
        turnInput.push({
          type: "image",
          url: attachment.url,
        });
      }
    }
    if (turnInput.length === 0) {
      throw new Error("Turn input must include text or attachments.");
    }

    const providerThreadId = readResumeThreadId({
      threadId: context.session.threadId,
      runtimeMode: context.session.runtimeMode,
      resumeCursor: context.session.resumeCursor,
    });
    if (!providerThreadId) {
      throw new Error("Session is missing provider resume thread id.");
    }
    const turnStartParams: {
      threadId: string;
      input: Array<
        | { type: "text"; text: string; text_elements: [] }
        | { type: "image"; url: string }
      >;
      model?: string;
      serviceTier?: string | null;
      effort?: string;
      collaborationMode?: {
        mode: "default" | "plan";
        settings: {
          model: string;
          reasoning_effort: string;
          developer_instructions: string;
        };
      };
    } = {
      threadId: providerThreadId,
      input: turnInput,
    };
    const normalizedModel = resolveCodexModelForAccount(
      normalizeCodexModelSlug(input.model ?? context.session.model),
      context.account,
    );
    if (normalizedModel) {
      turnStartParams.model = normalizedModel;
    }
    if (input.serviceTier !== undefined) {
      turnStartParams.serviceTier = input.serviceTier;
    }
    if (input.effort) {
      turnStartParams.effort = input.effort;
    }
    const collaborationMode = buildCodexCollaborationMode({
      ...(input.interactionMode !== undefined
        ? { interactionMode: input.interactionMode }
        : {}),
      ...(normalizedModel !== undefined ? { model: normalizedModel } : {}),
      ...(input.effort !== undefined ? { effort: input.effort } : {}),
    });
    if (collaborationMode) {
      if (!turnStartParams.model) {
        turnStartParams.model = collaborationMode.settings.model;
      }
      turnStartParams.collaborationMode = collaborationMode;
    }

    let turnId: TurnId;
    if (context.protocolVariant === "code-legacy") {
      const legacyTurnStart = this.waitForLegacyTurnStart(context);
      try {
        await this.sendRequest(context, "sendUserTurn", {
          conversationId: providerThreadId,
          items: turnInput.map((entry) =>
            entry.type === "text"
              ? { type: "text", data: { text: entry.text, text_elements: [] } }
              : { type: "image", data: { image_url: entry.url } },
          ),
          cwd: context.session.cwd ?? process.cwd(),
          approvalPolicy: mapCodexRuntimeMode(context.session.runtimeMode)
            .approvalPolicy,
          sandboxPolicy: mapLegacySandboxPolicy(context.session.runtimeMode),
          model:
            normalizedModel ?? context.session.model ?? CODEX_DEFAULT_MODEL,
          effort: input.effort ?? null,
          summary: "auto",
          outputSchema: null,
        });
      } catch (error) {
        this.cancelPendingLegacyTurnStart(
          context,
          new Error(
            "Legacy turn start was cancelled before the turn request completed.",
          ),
        );
        await legacyTurnStart.catch(() => undefined);
        throw error;
      }
      this.tryResolvePendingLegacyTurnStartFromContext(context);
      turnId = await legacyTurnStart;
    } else {
      const response = await this.sendRequest(
        context,
        "turn/start",
        turnStartParams,
      );

      const turn = this.readObject(this.readObject(response), "turn");
      const turnIdRaw = this.readString(turn, "id");
      if (!turnIdRaw) {
        throw new Error("turn/start response did not include a turn id.");
      }
      turnId = TurnId.makeUnsafe(turnIdRaw);
    }

    if (context.protocolVariant !== "code-legacy") {
      this.updateSession(context, {
        status: "running",
        activeTurnId: turnId,
        ...(context.session.resumeCursor !== undefined
          ? { resumeCursor: context.session.resumeCursor }
          : {}),
      });
    }

    return {
      threadId: context.session.threadId,
      turnId,
      ...(context.session.resumeCursor !== undefined
        ? { resumeCursor: context.session.resumeCursor }
        : {}),
    };
  }

  async interruptTurn(threadId: ThreadId, turnId?: TurnId): Promise<void> {
    const context = this.requireSession(threadId);
    if (context.protocolVariant === "code-legacy") {
      const providerThreadId = readResumeThreadId({
        threadId: context.session.threadId,
        runtimeMode: context.session.runtimeMode,
        resumeCursor: context.session.resumeCursor,
      });
      if (!providerThreadId) {
        return;
      }

      await this.sendRequest(context, "interruptConversation", {
        conversationId: providerThreadId,
      });
      return;
    }
    const effectiveTurnId = turnId ?? context.session.activeTurnId;

    const providerThreadId = readResumeThreadId({
      threadId: context.session.threadId,
      runtimeMode: context.session.runtimeMode,
      resumeCursor: context.session.resumeCursor,
    });
    if (!effectiveTurnId || !providerThreadId) {
      return;
    }

    await this.sendRequest(context, "turn/interrupt", {
      threadId: providerThreadId,
      turnId: effectiveTurnId,
    });
  }

  async readThread(threadId: ThreadId): Promise<CodexThreadSnapshot> {
    const context = this.requireSession(threadId);
    if (context.protocolVariant === "code-legacy") {
      return this.buildLegacyThreadSnapshot(context);
    }
    const providerThreadId = readResumeThreadId({
      threadId: context.session.threadId,
      runtimeMode: context.session.runtimeMode,
      resumeCursor: context.session.resumeCursor,
    });
    if (!providerThreadId) {
      throw new Error("Session is missing a provider resume thread id.");
    }

    const response = await this.sendRequest(context, "thread/read", {
      threadId: providerThreadId,
      includeTurns: true,
    });
    return this.parseThreadSnapshot("thread/read", response);
  }

  async rollbackThread(
    threadId: ThreadId,
    numTurns: number,
  ): Promise<CodexThreadSnapshot> {
    const context = this.requireSession(threadId);
    if (context.protocolVariant === "code-legacy") {
      throw new Error(
        "thread/rollback is not supported by the stock code app-server protocol.",
      );
    }
    const providerThreadId = readResumeThreadId({
      threadId: context.session.threadId,
      runtimeMode: context.session.runtimeMode,
      resumeCursor: context.session.resumeCursor,
    });
    if (!providerThreadId) {
      throw new Error("Session is missing a provider resume thread id.");
    }
    if (!Number.isInteger(numTurns) || numTurns < 1) {
      throw new Error("numTurns must be an integer >= 1.");
    }

    const response = await this.sendRequest(context, "thread/rollback", {
      threadId: providerThreadId,
      numTurns,
    });
    this.updateSession(context, {
      status: "ready",
      activeTurnId: undefined,
    });
    return this.parseThreadSnapshot("thread/rollback", response);
  }

  private async startLegacyConversation(
    context: CodexSessionContext,
    input: {
      readonly cwd: string;
      readonly model?: string;
      readonly resumeCursor?: unknown;
      readonly runtimeMode: RuntimeMode;
    },
  ): Promise<{
    threadId: string;
    method: "newConversation" | "resumeConversation";
    rolloutPath: string;
  }> {
    const resumeThreadId = readResumeCursorThreadId(input.resumeCursor);
    const rolloutPath = resolveLegacyRolloutPath({
      rolloutPath: readResumeCursorRolloutPath(input.resumeCursor),
      threadId: resumeThreadId,
    });
    if (rolloutPath) {
      const response = await this.sendRequest(context, "resumeConversation", {
        path: rolloutPath,
        overrides: {
          ...(input.model ? { model: input.model } : {}),
          cwd: input.cwd,
          ...mapCodexRuntimeMode(input.runtimeMode),
        },
      });
      const threadId = this.readString(
        this.readObject(response),
        "conversationId",
      );
      if (!threadId) {
        throw new Error(
          "resumeConversation response did not include a conversation id.",
        );
      }
      const initialMessages =
        this.readArray(this.readObject(response), "initialMessages") ?? [];
      this.seedLegacyTurnsFromHistory(context, initialMessages);
      if (context.legacyTurns.length === 0) {
        context.legacyTurns = this.readLegacyTurnsFromRolloutPath(
          context,
          rolloutPath,
        );
      }
      await this.attachLegacyConversationListener(context, threadId);
      return { threadId, method: "resumeConversation", rolloutPath };
    }

    const response = await this.sendRequest(context, "newConversation", {
      ...(input.model ? { model: input.model } : {}),
      cwd: input.cwd,
      ...mapCodexRuntimeMode(input.runtimeMode),
    });
    const responseRecord = this.readObject(response);
    const threadId = this.readString(responseRecord, "conversationId");
    const nextRolloutPath = resolveLegacyRolloutPath({
      rolloutPath: this.readString(responseRecord, "rolloutPath"),
      threadId,
    });
    if (!threadId || !nextRolloutPath) {
      throw new Error(
        "newConversation response did not include both conversation id and rollout path.",
      );
    }
    await this.attachLegacyConversationListener(context, threadId);
    return {
      threadId,
      method: "newConversation",
      rolloutPath: nextRolloutPath,
    };
  }

  private async attachLegacyConversationListener(
    context: CodexSessionContext,
    threadId: string,
  ): Promise<void> {
    const response = await this.sendRequest(
      context,
      "addConversationListener",
      {
        conversationId: threadId,
      },
    );
    const subscriptionId = this.readString(
      this.readObject(response),
      "subscriptionId",
    );
    if (subscriptionId) {
      context.legacySubscriptionId = subscriptionId;
    }
  }

  private async waitForLegacyTurnStart(
    context: CodexSessionContext,
  ): Promise<TurnId> {
    if (context.pendingLegacyTurnStart) {
      clearTimeout(context.pendingLegacyTurnStart.timeout);
      context.pendingLegacyTurnStart.reject(
        new Error("Legacy turn start was superseded."),
      );
    }

    return await new Promise<TurnId>((resolve, reject) => {
      const timeout = setTimeout(() => {
        if (context.pendingLegacyTurnStart?.timeout === timeout) {
          context.pendingLegacyTurnStart = undefined;
        }
        reject(
          new Error("Timed out waiting for code app-server to start the turn."),
        );
      }, 10_000);
      context.pendingLegacyTurnStart = {
        timeout,
        legacyTurnCount: context.legacyTurns.length,
        resolve,
        reject,
      };
    });
  }

  private resolvePendingLegacyTurnStart(
    context: CodexSessionContext,
    turnId: TurnId | undefined,
  ): void {
    if (!turnId || !context.pendingLegacyTurnStart) {
      return;
    }
    clearTimeout(context.pendingLegacyTurnStart.timeout);
    context.pendingLegacyTurnStart.resolve(turnId);
    context.pendingLegacyTurnStart = undefined;
  }

  private tryResolvePendingLegacyTurnStartFromContext(
    context: CodexSessionContext,
  ): void {
    const pending = context.pendingLegacyTurnStart;
    if (!pending) {
      return;
    }

    if (context.session.activeTurnId) {
      this.resolvePendingLegacyTurnStart(context, context.session.activeTurnId);
      return;
    }

    const turn = context.legacyTurns[pending.legacyTurnCount];
    if (turn) {
      this.resolvePendingLegacyTurnStart(context, turn.id);
    }
  }

  private cancelPendingLegacyTurnStart(
    context: CodexSessionContext,
    error: Error,
  ): void {
    if (!context.pendingLegacyTurnStart) {
      return;
    }
    clearTimeout(context.pendingLegacyTurnStart.timeout);
    context.pendingLegacyTurnStart.reject(error);
    context.pendingLegacyTurnStart = undefined;
  }

  private buildLegacyThreadSnapshot(
    context: CodexSessionContext,
  ): CodexThreadSnapshot {
    const providerThreadId = readResumeThreadId({
      threadId: context.session.threadId,
      runtimeMode: context.session.runtimeMode,
      resumeCursor: context.session.resumeCursor,
    });
    if (!providerThreadId) {
      throw new Error("Session is missing a provider resume thread id.");
    }

    return {
      threadId: providerThreadId,
      turns: context.legacyTurns.map((turn) => ({
        id: turn.id,
        items: [...turn.items],
      })),
    };
  }

  private seedLegacyTurnsFromHistory(
    context: CodexSessionContext,
    messages: unknown[],
  ): void {
    context.legacyTurns = [];
    let currentTurn: LegacyTurnSnapshot | undefined;
    for (const message of messages) {
      const msg = this.readObject(message, "msg") ?? this.readObject(message);
      const type = this.readString(msg, "type");
      if (type === "task_started" || type === "turn_started") {
        currentTurn = {
          id: TurnId.makeUnsafe(
            `${context.session.threadId}:turn:${context.legacyTurns.length + 1}`,
          ),
          items: [],
        };
        context.legacyTurns.push(currentTurn);
      }
      if (!currentTurn) {
        continue;
      }
      currentTurn.items.push(message);
    }
  }

  private readLegacyTurnsFromRolloutPath(
    context: CodexSessionContext,
    rolloutPath: string,
  ): LegacyTurnSnapshot[] {
    const resolvedRolloutPath =
      resolveLegacyRolloutPath({
        rolloutPath,
        threadId: readResumeCursorThreadId(context.session.resumeCursor),
      }) ?? rolloutPath;
    try {
      const items = readFileSync(resolvedRolloutPath, "utf8")
        .split(/\r?\n/g)
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as unknown)
        .flatMap((entry) => {
          const record = this.readObject(entry);
          const type = this.readString(record, "type");
          const payload = this.readObject(entry, "payload");
          if (!type || !payload) {
            return [];
          }

          return type === "event" ||
            type === "event_msg" ||
            type === "response_item" ||
            type === "turn_context" ||
            type === "compacted"
            ? [payload]
            : [];
        });
      this.seedLegacyTurnsFromHistory(context, items);
      return context.legacyTurns;
    } catch {
      return [];
    }
  }

  private updateLegacyResumeCursor(
    context: CodexSessionContext,
    updates: {
      readonly threadId?: string;
      readonly rolloutPath?: string;
    },
  ): void {
    const nextThreadId =
      normalizeProviderThreadId(updates.threadId) ??
      readResumeThreadId({
        threadId: context.session.threadId,
        runtimeMode: context.session.runtimeMode,
        resumeCursor: context.session.resumeCursor,
      }) ??
      context.session.threadId;
    const nextRolloutPath = resolveLegacyRolloutPath({
      rolloutPath:
        updates.rolloutPath?.trim() ||
        readResumeCursorRolloutPath(context.session.resumeCursor) ||
        context.legacyRolloutPath,
      threadId: nextThreadId,
    });

    this.updateSession(context, {
      resumeCursor: {
        threadId: nextThreadId,
        ...(nextRolloutPath ? { rolloutPath: nextRolloutPath } : {}),
      },
    });
  }

  private trackLegacyNotification(
    context: CodexSessionContext,
    notification: JsonRpcNotification,
  ): TurnId | undefined {
    if (!notification.method.startsWith("codex/event/")) {
      return undefined;
    }

    const payload = this.readObject(notification.params);
    const eventId = this.readString(payload, "id");
    const msg = this.readObject(payload, "msg");
    const msgType = this.readString(msg, "type");
    let turn =
      (eventId
        ? context.legacyTurns.find((entry) => entry.id === eventId)
        : undefined) ?? context.legacyTurns[context.legacyTurns.length - 1];

    if ((msgType === "task_started" || msgType === "turn_started") && eventId) {
      turn = {
        id: TurnId.makeUnsafe(eventId),
        items: [],
      };
      context.legacyTurns.push(turn);
      return turn.id;
    }

    if (!turn) {
      return undefined;
    }

    turn.items.push(notification.params ?? null);
    return turn.id;
  }

  async respondToRequest(
    threadId: ThreadId,
    requestId: ApprovalRequestId,
    decision: ProviderApprovalDecision,
  ): Promise<void> {
    const context = this.requireSession(threadId);
    const pendingRequest = context.pendingApprovals.get(requestId);
    if (!pendingRequest) {
      throw new Error(`Unknown pending approval request: ${requestId}`);
    }

    context.pendingApprovals.delete(requestId);
    this.writeMessage(context, {
      id: pendingRequest.jsonRpcId,
      result: {
        decision,
      },
    });

    this.emitEvent({
      id: EventId.makeUnsafe(randomUUID()),
      kind: "notification",
      provider: "codex",
      threadId: context.session.threadId,
      createdAt: new Date().toISOString(),
      method: "item/requestApproval/decision",
      turnId: pendingRequest.turnId,
      itemId: pendingRequest.itemId,
      requestId: pendingRequest.requestId,
      requestKind: pendingRequest.requestKind,
      payload: {
        requestId: pendingRequest.requestId,
        requestKind: pendingRequest.requestKind,
        decision,
      },
    });
  }

  async respondToUserInput(
    threadId: ThreadId,
    requestId: ApprovalRequestId,
    answers: ProviderUserInputAnswers,
  ): Promise<void> {
    const context = this.requireSession(threadId);
    const pendingRequest = context.pendingUserInputs.get(requestId);
    if (!pendingRequest) {
      throw new Error(`Unknown pending user input request: ${requestId}`);
    }

    context.pendingUserInputs.delete(requestId);
    const codexAnswers = toCodexUserInputAnswers(answers);
    this.writeMessage(context, {
      id: pendingRequest.jsonRpcId,
      result: {
        answers: codexAnswers,
      },
    });

    this.emitEvent({
      id: EventId.makeUnsafe(randomUUID()),
      kind: "notification",
      provider: "codex",
      threadId: context.session.threadId,
      createdAt: new Date().toISOString(),
      method: "item/tool/requestUserInput/answered",
      turnId: pendingRequest.turnId,
      itemId: pendingRequest.itemId,
      requestId: pendingRequest.requestId,
      payload: {
        requestId: pendingRequest.requestId,
        answers: codexAnswers,
      },
    });
  }

  stopSession(threadId: ThreadId): void {
    const context = this.sessions.get(threadId);
    if (!context) {
      return;
    }

    context.stopping = true;

    for (const pending of context.pending.values()) {
      clearTimeout(pending.timeout);
      pending.reject(new Error("Session stopped before request completed."));
    }
    context.pending.clear();
    context.pendingApprovals.clear();
    context.pendingUserInputs.clear();
    if (context.pendingLegacyTurnStart) {
      clearTimeout(context.pendingLegacyTurnStart.timeout);
      context.pendingLegacyTurnStart.reject(
        new Error("Session stopped before turn start."),
      );
      context.pendingLegacyTurnStart = undefined;
    }

    context.output.close();

    if (!context.child.killed) {
      killChildTree(context.child);
    }

    this.updateSession(context, {
      status: "closed",
      activeTurnId: undefined,
    });
    this.emitLifecycleEvent(context, "session/closed", "Session stopped");
    this.sessions.delete(threadId);
  }

  listSessions(): ProviderSession[] {
    return Array.from(this.sessions.values(), ({ session }) => ({
      ...session,
    }));
  }

  hasSession(threadId: ThreadId): boolean {
    return this.sessions.has(threadId);
  }

  stopAll(): void {
    for (const threadId of this.sessions.keys()) {
      this.stopSession(threadId);
    }
  }

  private requireSession(threadId: ThreadId): CodexSessionContext {
    const context = this.sessions.get(threadId);
    if (!context) {
      throw new Error(`Unknown session for thread: ${threadId}`);
    }

    if (context.session.status === "closed") {
      throw new Error(`Session is closed for thread: ${threadId}`);
    }

    return context;
  }

  private attachProcessListeners(context: CodexSessionContext): void {
    context.output.on("line", (line) => {
      this.handleStdoutLine(context, line);
    });

    context.child.stderr.on("data", (chunk: Buffer) => {
      const raw = chunk.toString();
      const lines = raw.split(/\r?\n/g);
      for (const rawLine of lines) {
        const classified = classifyCodexStderrLine(rawLine);
        if (!classified) {
          continue;
        }

        this.emitErrorEvent(context, "process/stderr", classified.message);
      }
    });

    context.child.on("error", (error) => {
      const message = error.message || "codex app-server process errored.";
      this.updateSession(context, {
        status: "error",
        lastError: message,
      });
      this.emitErrorEvent(context, "process/error", message);
    });

    context.child.on("exit", (code, signal) => {
      if (context.stopping) {
        return;
      }

      const message = `codex app-server exited (code=${code ?? "null"}, signal=${signal ?? "null"}).`;
      this.updateSession(context, {
        status: "closed",
        activeTurnId: undefined,
        lastError: code === 0 ? context.session.lastError : message,
      });
      this.emitLifecycleEvent(context, "session/exited", message);
      this.sessions.delete(context.session.threadId);
    });
  }

  private handleStdoutLine(context: CodexSessionContext, line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.emitErrorEvent(
        context,
        "protocol/parseError",
        "Received invalid JSON from codex app-server.",
      );
      return;
    }

    if (!parsed || typeof parsed !== "object") {
      this.emitErrorEvent(
        context,
        "protocol/invalidMessage",
        "Received non-object protocol message.",
      );
      return;
    }

    if (this.isServerRequest(parsed)) {
      this.handleServerRequest(context, parsed);
      return;
    }

    if (this.isServerNotification(parsed)) {
      this.handleServerNotification(context, parsed);
      return;
    }

    if (this.isResponse(parsed)) {
      this.handleResponse(context, parsed);
      return;
    }

    this.emitErrorEvent(
      context,
      "protocol/unrecognizedMessage",
      "Received protocol message in an unknown shape.",
    );
  }

  private handleServerNotification(
    context: CodexSessionContext,
    notification: JsonRpcNotification,
  ): void {
    const params = this.readObject(notification.params);
    const route = this.readRouteFields(notification.params);
    const legacyTurnId = this.trackLegacyNotification(context, notification);
    const legacyMsg = this.readObject(params, "msg");
    const textDelta =
      notification.method === "item/agentMessage/delta"
        ? this.readString(notification.params, "delta")
        : notification.method === "codex/event/agent_message_delta"
          ? this.readString(legacyMsg, "delta")
          : undefined;

    this.emitEvent({
      id: EventId.makeUnsafe(randomUUID()),
      kind: "notification",
      provider: "codex",
      threadId: context.session.threadId,
      createdAt: new Date().toISOString(),
      method: notification.method,
      turnId: route.turnId ?? legacyTurnId,
      itemId: route.itemId,
      textDelta,
      payload: notification.params,
    });

    if (notification.method === "sessionConfigured") {
      const rolloutPath = this.readString(
        this.readObject(notification.params),
        "rolloutPath",
      );
      if (rolloutPath) {
        context.legacyRolloutPath = rolloutPath;
        this.updateLegacyResumeCursor(context, { rolloutPath });
      }
      const initialMessages = this.readArray(
        this.readObject(notification.params),
        "initialMessages",
      );
      if (initialMessages && context.legacyTurns.length === 0) {
        this.seedLegacyTurnsFromHistory(context, initialMessages);
      }
      return;
    }

    if (notification.method === "thread/started") {
      const providerThreadId = normalizeProviderThreadId(
        this.readString(this.readObject(notification.params)?.thread, "id"),
      );
      if (providerThreadId) {
        this.updateLegacyResumeCursor(context, { threadId: providerThreadId });
      }
      return;
    }

    if (notification.method === "codex/event/task_started" && legacyTurnId) {
      this.resolvePendingLegacyTurnStart(context, legacyTurnId);
      this.updateSession(context, {
        status: "running",
        activeTurnId: legacyTurnId,
      });
      this.emitEvent({
        id: EventId.makeUnsafe(randomUUID()),
        kind: "notification",
        provider: "codex",
        threadId: context.session.threadId,
        createdAt: new Date().toISOString(),
        method: "turn/started",
        turnId: legacyTurnId,
        payload: {
          turn: {
            id: legacyTurnId,
          },
        },
      });
      return;
    }

    if (notification.method === "codex/event/task_complete" && legacyTurnId) {
      this.resolvePendingLegacyTurnStart(context, legacyTurnId);
      this.updateSession(context, {
        status: "ready",
        activeTurnId: undefined,
      });
      this.emitEvent({
        id: EventId.makeUnsafe(randomUUID()),
        kind: "notification",
        provider: "codex",
        threadId: context.session.threadId,
        createdAt: new Date().toISOString(),
        method: "turn/completed",
        turnId: legacyTurnId,
        payload: {
          turn: {
            id: legacyTurnId,
            status: "completed",
          },
        },
      });
      return;
    }

    if (notification.method === "turn/started") {
      const turnId = toTurnId(
        this.readString(this.readObject(notification.params)?.turn, "id"),
      );
      this.resolvePendingLegacyTurnStart(context, turnId);
      this.updateSession(context, {
        status: "running",
        activeTurnId: turnId,
      });
      return;
    }

    if (notification.method === "turn/completed") {
      const turn = this.readObject(notification.params, "turn");
      const turnId = toTurnId(this.readString(turn, "id"));
      this.resolvePendingLegacyTurnStart(context, turnId);
      const status = this.readString(turn, "status");
      const errorMessage = this.readString(
        this.readObject(turn, "error"),
        "message",
      );
      this.updateSession(context, {
        status: status === "failed" ? "error" : "ready",
        activeTurnId: undefined,
        lastError: errorMessage ?? context.session.lastError,
      });
      return;
    }

    if (notification.method === "error") {
      const message = this.readString(
        this.readObject(notification.params)?.error,
        "message",
      );
      const willRetry = this.readBoolean(notification.params, "willRetry");

      this.updateSession(context, {
        status: willRetry ? "running" : "error",
        lastError: message ?? context.session.lastError,
      });
    }
  }

  private handleServerRequest(
    context: CodexSessionContext,
    request: JsonRpcRequest,
  ): void {
    const route = this.readRouteFields(request.params);
    const requestKind = this.requestKindForMethod(request.method);
    let requestId: ApprovalRequestId | undefined;
    if (requestKind) {
      requestId = ApprovalRequestId.makeUnsafe(randomUUID());
      const pendingRequest: PendingApprovalRequest = {
        requestId,
        jsonRpcId: request.id,
        method:
          requestKind === "command"
            ? "item/commandExecution/requestApproval"
            : requestKind === "file-read"
              ? "item/fileRead/requestApproval"
              : "item/fileChange/requestApproval",
        requestKind,
        threadId: context.session.threadId,
        ...(route.turnId ? { turnId: route.turnId } : {}),
        ...(route.itemId ? { itemId: route.itemId } : {}),
      };
      context.pendingApprovals.set(requestId, pendingRequest);
    }

    if (request.method === "item/tool/requestUserInput") {
      requestId = ApprovalRequestId.makeUnsafe(randomUUID());
      context.pendingUserInputs.set(requestId, {
        requestId,
        jsonRpcId: request.id,
        threadId: context.session.threadId,
        ...(route.turnId ? { turnId: route.turnId } : {}),
        ...(route.itemId ? { itemId: route.itemId } : {}),
      });
    }

    this.emitEvent({
      id: EventId.makeUnsafe(randomUUID()),
      kind: "request",
      provider: "codex",
      threadId: context.session.threadId,
      createdAt: new Date().toISOString(),
      method: request.method,
      turnId: route.turnId,
      itemId: route.itemId,
      requestId,
      requestKind,
      payload: request.params,
    });

    if (requestKind) {
      return;
    }

    if (request.method === "item/tool/requestUserInput") {
      return;
    }

    this.writeMessage(context, {
      id: request.id,
      error: {
        code: -32601,
        message: `Unsupported server request: ${request.method}`,
      },
    });
  }

  private handleResponse(
    context: CodexSessionContext,
    response: JsonRpcResponse,
  ): void {
    const key = String(response.id);
    const pending = context.pending.get(key);
    if (!pending) {
      return;
    }

    clearTimeout(pending.timeout);
    context.pending.delete(key);

    if (response.error?.message) {
      pending.reject(
        new Error(
          `${pending.method} failed: ${String(response.error.message)}`,
        ),
      );
      return;
    }

    pending.resolve(response.result);
  }

  private async sendRequest<TResponse>(
    context: CodexSessionContext,
    method: string,
    params: unknown,
    timeoutMs = 20_000,
  ): Promise<TResponse> {
    const id = context.nextRequestId;
    context.nextRequestId += 1;

    const result = await new Promise<unknown>((resolve, reject) => {
      const timeout = setTimeout(() => {
        context.pending.delete(String(id));
        reject(new Error(`Timed out waiting for ${method}.`));
      }, timeoutMs);

      context.pending.set(String(id), {
        method,
        timeout,
        resolve,
        reject,
      });
      this.writeMessage(context, {
        method,
        id,
        params,
      });
    });

    return result as TResponse;
  }

  private writeMessage(context: CodexSessionContext, message: unknown): void {
    const encoded = JSON.stringify(message);
    if (!context.child.stdin.writable) {
      throw new Error("Cannot write to codex app-server stdin.");
    }

    context.child.stdin.write(`${encoded}\n`);
  }

  private emitLifecycleEvent(
    context: CodexSessionContext,
    method: string,
    message: string,
  ): void {
    this.emitEvent({
      id: EventId.makeUnsafe(randomUUID()),
      kind: "session",
      provider: "codex",
      threadId: context.session.threadId,
      createdAt: new Date().toISOString(),
      method,
      message,
    });
  }

  private emitErrorEvent(
    context: CodexSessionContext,
    method: string,
    message: string,
  ): void {
    this.emitEvent({
      id: EventId.makeUnsafe(randomUUID()),
      kind: "error",
      provider: "codex",
      threadId: context.session.threadId,
      createdAt: new Date().toISOString(),
      method,
      message,
    });
  }

  private emitEvent(event: ProviderEvent): void {
    this.emit("event", event);
  }

  private updateSession(
    context: CodexSessionContext,
    updates: Partial<ProviderSession>,
  ): void {
    context.session = {
      ...context.session,
      ...updates,
      updatedAt: new Date().toISOString(),
    };
  }

  private requestKindForMethod(
    method: string,
  ): ProviderRequestKind | undefined {
    if (
      method === "item/commandExecution/requestApproval" ||
      method === "execCommandApproval"
    ) {
      return "command";
    }

    if (method === "item/fileRead/requestApproval") {
      return "file-read";
    }

    if (
      method === "item/fileChange/requestApproval" ||
      method === "applyPatchApproval"
    ) {
      return "file-change";
    }

    return undefined;
  }

  private parseThreadSnapshot(
    method: string,
    response: unknown,
  ): CodexThreadSnapshot {
    const responseRecord = this.readObject(response);
    const thread = this.readObject(responseRecord, "thread");
    const threadIdRaw =
      this.readString(thread, "id") ??
      this.readString(responseRecord, "threadId");
    if (!threadIdRaw) {
      throw new Error(`${method} response did not include a thread id.`);
    }
    const turnsRaw =
      this.readArray(thread, "turns") ??
      this.readArray(responseRecord, "turns") ??
      [];
    const turns = turnsRaw.map((turnValue, index) => {
      const turn = this.readObject(turnValue);
      const turnIdRaw =
        this.readString(turn, "id") ?? `${threadIdRaw}:turn:${index + 1}`;
      const turnId = TurnId.makeUnsafe(turnIdRaw);
      const items = this.readArray(turn, "items") ?? [];
      return {
        id: turnId,
        items,
      };
    });

    return {
      threadId: threadIdRaw,
      turns,
    };
  }

  private isServerRequest(value: unknown): value is JsonRpcRequest {
    if (!value || typeof value !== "object") {
      return false;
    }

    const candidate = value as Record<string, unknown>;
    return (
      typeof candidate.method === "string" &&
      (typeof candidate.id === "string" || typeof candidate.id === "number")
    );
  }

  private isServerNotification(value: unknown): value is JsonRpcNotification {
    if (!value || typeof value !== "object") {
      return false;
    }

    const candidate = value as Record<string, unknown>;
    return typeof candidate.method === "string" && !("id" in candidate);
  }

  private isResponse(value: unknown): value is JsonRpcResponse {
    if (!value || typeof value !== "object") {
      return false;
    }

    const candidate = value as Record<string, unknown>;
    const hasId =
      typeof candidate.id === "string" || typeof candidate.id === "number";
    const hasMethod = typeof candidate.method === "string";
    return hasId && !hasMethod;
  }

  private readRouteFields(params: unknown): {
    turnId?: TurnId;
    itemId?: ProviderItemId;
  } {
    const route: {
      turnId?: TurnId;
      itemId?: ProviderItemId;
    } = {};

    const turnId = toTurnId(
      this.readString(params, "turnId") ??
        this.readString(this.readObject(params, "turn"), "id"),
    );
    const itemId = toProviderItemId(
      this.readString(params, "itemId") ??
        this.readString(this.readObject(params, "item"), "id"),
    );

    if (turnId) {
      route.turnId = turnId;
    }

    if (itemId) {
      route.itemId = itemId;
    }

    return route;
  }

  private readObject(
    value: unknown,
    key?: string,
  ): Record<string, unknown> | undefined {
    const target =
      key === undefined
        ? value
        : value && typeof value === "object"
          ? (value as Record<string, unknown>)[key]
          : undefined;

    if (!target || typeof target !== "object") {
      return undefined;
    }

    return target as Record<string, unknown>;
  }

  private readArray(value: unknown, key?: string): unknown[] | undefined {
    const target =
      key === undefined
        ? value
        : value && typeof value === "object"
          ? (value as Record<string, unknown>)[key]
          : undefined;
    return Array.isArray(target) ? target : undefined;
  }

  private readString(value: unknown, key: string): string | undefined {
    if (!value || typeof value !== "object") {
      return undefined;
    }

    const candidate = (value as Record<string, unknown>)[key];
    return typeof candidate === "string" ? candidate : undefined;
  }

  private readBoolean(value: unknown, key: string): boolean | undefined {
    if (!value || typeof value !== "object") {
      return undefined;
    }

    const candidate = (value as Record<string, unknown>)[key];
    return typeof candidate === "boolean" ? candidate : undefined;
  }
}

function brandIfNonEmpty<T extends string>(
  value: string | undefined,
  maker: (value: string) => T,
): T | undefined {
  const normalized = value?.trim();
  return normalized?.length ? maker(normalized) : undefined;
}

function normalizeProviderThreadId(
  value: string | undefined,
): string | undefined {
  return brandIfNonEmpty(value, (normalized) => normalized);
}

function readCodexProviderOptions(input: CodexAppServerStartSessionInput): {
  readonly binaryPath?: string;
  readonly homePath?: string;
} {
  const options = input.providerOptions?.codex;
  if (!options) {
    return {};
  }
  return {
    ...(options.binaryPath ? { binaryPath: options.binaryPath } : {}),
    ...(options.homePath ? { homePath: options.homePath } : {}),
  };
}

export function resolveCodexAppServerBinaryPath(input: {
  readonly binaryPath?: string;
}): string {
  return input.binaryPath?.trim() || DEFAULT_CODEX_APP_SERVER_BINARY;
}

function readResumeCursorThreadId(resumeCursor: unknown): string | undefined {
  if (
    !resumeCursor ||
    typeof resumeCursor !== "object" ||
    Array.isArray(resumeCursor)
  ) {
    return undefined;
  }
  const rawThreadId = (resumeCursor as Record<string, unknown>).threadId;
  return typeof rawThreadId === "string"
    ? normalizeProviderThreadId(rawThreadId)
    : undefined;
}

function readResumeCursorRolloutPath(
  resumeCursor: unknown,
): string | undefined {
  if (
    !resumeCursor ||
    typeof resumeCursor !== "object" ||
    Array.isArray(resumeCursor)
  ) {
    return undefined;
  }
  const rawRolloutPath = (resumeCursor as Record<string, unknown>).rolloutPath;
  return typeof rawRolloutPath === "string" && rawRolloutPath.trim().length > 0
    ? rawRolloutPath
    : undefined;
}

export function resolveLegacyRolloutPath(input: {
  rolloutPath: string | undefined;
  threadId: string | undefined;
}): string | undefined {
  const rolloutPath = input.rolloutPath?.trim();
  if (!rolloutPath) {
    return undefined;
  }

  try {
    const rolloutPathStats = statSync(rolloutPath);
    if (rolloutPathStats.isFile()) {
      return rolloutPath;
    }
    if (!rolloutPathStats.isDirectory()) {
      return undefined;
    }
  } catch {
    return undefined;
  }

  const threadId = normalizeProviderThreadId(input.threadId);
  if (!threadId) {
    return undefined;
  }

  const pendingDirectories = [rolloutPath];
  let latestMatch: string | undefined;
  while (pendingDirectories.length > 0) {
    const directory = pendingDirectories.pop();
    if (!directory) {
      continue;
    }

    let directoryEntries: Array<{
      name: string;
      isDirectory: () => boolean;
      isFile: () => boolean;
    }>;
    try {
      directoryEntries = readdirSync(directory, {
        withFileTypes: true,
      }) as typeof directoryEntries;
    } catch {
      continue;
    }

    for (const entry of directoryEntries) {
      const entryName = String(entry.name);
      if (entryName.startsWith(".")) {
        continue;
      }

      const entryPath = join(directory, entryName);
      if (entry.isDirectory()) {
        pendingDirectories.push(entryPath);
        continue;
      }

      if (
        entry.isFile() &&
        entryName.endsWith(".jsonl") &&
        entryName.includes(threadId) &&
        (latestMatch === undefined || entryPath > latestMatch)
      ) {
        latestMatch = entryPath;
      }
    }
  }

  return latestMatch;
}

function readResumeThreadId(
  input: CodexAppServerStartSessionInput,
): string | undefined {
  return readResumeCursorThreadId(input.resumeCursor);
}

function toTurnId(value: string | undefined): TurnId | undefined {
  return brandIfNonEmpty(value, TurnId.makeUnsafe);
}

function toProviderItemId(
  value: string | undefined,
): ProviderItemId | undefined {
  return brandIfNonEmpty(value, ProviderItemId.makeUnsafe);
}
