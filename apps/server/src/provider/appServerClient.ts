import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import readline from "node:readline";

export interface JsonRpcError {
  readonly code?: number;
  readonly message?: string;
}

export interface JsonRpcRequest {
  readonly id: string | number;
  readonly method: string;
  readonly params?: unknown;
}

export interface JsonRpcResponse {
  readonly id: string | number;
  readonly result?: unknown;
  readonly error?: JsonRpcError;
}

export interface JsonRpcNotification {
  readonly method: string;
  readonly params?: unknown;
}

type PendingRequestKey = string;

interface PendingRequest {
  readonly method: string;
  readonly timeout: ReturnType<typeof setTimeout>;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
}

export interface AppServerClientEvents {
  readonly request: [request: JsonRpcRequest];
  readonly notification: [notification: JsonRpcNotification];
  readonly protocolError: [message: string];
  readonly stderr: [message: string];
  readonly error: [error: Error];
  readonly exit: [code: number | null, signal: NodeJS.Signals | null];
}

export interface AppServerClientOptions {
  readonly label: string;
  readonly binaryPath: string;
  readonly args?: ReadonlyArray<string>;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
}

export interface AppServerClientResponse {
  readonly result?: unknown;
  readonly error?: JsonRpcError;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;

export function buildAppServerInitializeParams() {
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

export function killAppServerChildProcess(child: ChildProcessWithoutNullStreams): void {
  if (process.platform === "win32" && child.pid !== undefined) {
    try {
      spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
      return;
    } catch {
      // Fall through to direct kill when taskkill is unavailable.
    }
  }

  child.kill();
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function isJsonRpcRequest(value: unknown): value is JsonRpcRequest {
  return (
    isObjectRecord(value) && typeof value.id !== "undefined" && typeof value.method === "string"
  );
}

function isJsonRpcNotification(value: unknown): value is JsonRpcNotification {
  return (
    isObjectRecord(value) && typeof value.id === "undefined" && typeof value.method === "string"
  );
}

function isJsonRpcResponse(value: unknown): value is JsonRpcResponse {
  return (
    isObjectRecord(value) && typeof value.id !== "undefined" && typeof value.method === "undefined"
  );
}

export class AppServerClient extends EventEmitter<AppServerClientEvents> {
  readonly child: ChildProcessWithoutNullStreams;

  private readonly label: string;
  private readonly output: readline.Interface;
  private readonly pending = new Map<PendingRequestKey, PendingRequest>();
  private nextRequestId = 1;
  private closed = false;
  private readonly abortSignal?: AbortSignal;
  private readonly abortListener?: () => void;

  constructor(options: AppServerClientOptions) {
    super();
    this.label = options.label;
    this.child = spawn(options.binaryPath, options.args ?? ["app-server"], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      shell: process.platform === "win32",
    });
    this.output = readline.createInterface({ input: this.child.stdout });

    this.output.on("line", (line) => {
      this.handleStdoutLine(line);
    });

    this.child.stderr.on("data", (chunk: Buffer) => {
      const raw = chunk.toString();
      const lines = raw.split(/\r?\n/g);
      for (const line of lines) {
        if (line.length === 0) {
          continue;
        }
        this.emit("stderr", line);
      }
    });

    this.child.on("error", (error) => {
      this.emit("error", error instanceof Error ? error : new Error(String(error)));
    });

    this.child.on("exit", (code, signal) => {
      if (!this.closed) {
        this.rejectPending(
          new Error(
            `${this.label} app-server exited before request completed (code=${code ?? "null"}, signal=${signal ?? "null"}).`,
          ),
        );
      }
      this.emit("exit", code, signal);
    });

    if (options.signal) {
      this.abortSignal = options.signal;
      this.abortListener = () => {
        this.close(`${this.label} app-server client aborted.`);
      };

      if (options.signal.aborted) {
        this.abortListener();
      } else {
        options.signal.addEventListener("abort", this.abortListener, { once: true });
      }
    }
  }

  async request<TResponse>(
    method: string,
    params: unknown,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<TResponse> {
    if (this.closed) {
      throw new Error(`${this.label} app-server client is closed.`);
    }

    const id = this.nextRequestId;
    this.nextRequestId += 1;

    const result = await new Promise<unknown>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(String(id));
        reject(new Error(`Timed out waiting for ${method}.`));
      }, timeoutMs);

      this.pending.set(String(id), {
        method,
        timeout,
        resolve,
        reject,
      });

      try {
        this.sendMessage({ id, method, params });
      } catch (error) {
        clearTimeout(timeout);
        this.pending.delete(String(id));
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });

    return result as TResponse;
  }

  notify(method: string, params?: unknown): void {
    this.sendMessage(params === undefined ? { method } : { method, params });
  }

  respond(id: string | number, response: AppServerClientResponse): void {
    this.sendMessage({ id, ...response });
  }

  sendMessage(message: unknown): void {
    const encoded = JSON.stringify(message);
    if (this.closed || !this.child.stdin.writable) {
      throw new Error(`Cannot write to ${this.label} app-server stdin.`);
    }

    this.child.stdin.write(`${encoded}\n`);
  }

  close(reason = `${this.label} app-server client closed.`): void {
    if (this.closed) {
      return;
    }

    this.closed = true;
    this.rejectPending(new Error(reason));

    if (this.abortSignal && this.abortListener) {
      this.abortSignal.removeEventListener("abort", this.abortListener);
    }

    this.output.close();
    if (!this.child.killed) {
      killAppServerChildProcess(this.child);
    }
  }

  private handleStdoutLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.emit("protocolError", `Received invalid JSON from ${this.label} app-server.`);
      return;
    }

    if (!isObjectRecord(parsed)) {
      this.emit("protocolError", "Received non-object protocol message.");
      return;
    }

    if (isJsonRpcResponse(parsed)) {
      this.handleResponse(parsed);
      return;
    }

    if (isJsonRpcRequest(parsed)) {
      this.emit("request", parsed);
      return;
    }

    if (isJsonRpcNotification(parsed)) {
      this.emit("notification", parsed);
      return;
    }

    this.emit("protocolError", "Received protocol message in an unknown shape.");
  }

  private handleResponse(response: JsonRpcResponse): void {
    const key = String(response.id);
    const pending = this.pending.get(key);
    if (!pending) {
      return;
    }

    clearTimeout(pending.timeout);
    this.pending.delete(key);

    if (response.error?.message) {
      pending.reject(new Error(`${pending.method} failed: ${String(response.error.message)}`));
      return;
    }

    pending.resolve(response.result);
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timeout);
      pending.reject(error);
    }
    this.pending.clear();
  }
}

export async function withInitializedAppServerClient<T>(input: {
  readonly label: string;
  readonly binaryPath: string;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  readonly initializeParams?: unknown;
  readonly run: (client: AppServerClient) => Promise<T>;
}): Promise<T> {
  const client = new AppServerClient({
    label: input.label,
    binaryPath: input.binaryPath,
    ...(input.cwd ? { cwd: input.cwd } : {}),
    ...(input.env ? { env: input.env } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  });

  try {
    await client.request("initialize", input.initializeParams ?? buildAppServerInitializeParams());
    client.notify("initialized");
    return await input.run(client);
  } finally {
    client.close();
  }
}
