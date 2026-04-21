import { EventEmitter } from "node:events";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createDevElectronSupervisor,
  type DevElectronAppProcess,
  type DevElectronWatchTarget,
} from "./devElectronSupervisor.js";

class FakeAppProcess extends EventEmitter implements DevElectronAppProcess {
  readonly killCalls: NodeJS.Signals[] = [];
  readonly pid: number;
  private readonly exitOnKill: boolean;

  constructor(pid: number, exitOnKill = false) {
    super();
    this.pid = pid;
    this.exitOnKill = exitOnKill;
  }

  override once(event: "error", listener: () => void): this;
  override once(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): this;
  override once(
    event: "error" | "exit",
    listener: ((code: number | null, signal: NodeJS.Signals | null) => void) | (() => void),
  ): this {
    return super.once(event, listener);
  }

  kill(signal: NodeJS.Signals = "SIGTERM") {
    this.killCalls.push(signal);
    if (this.exitOnKill) {
      this.emit("exit", 0, null);
    }

    return true;
  }
}

describe("createDevElectronSupervisor", () => {
  const watchedDirectories: readonly DevElectronWatchTarget[] = [
    { directory: "dist-electron", files: new Set(["main.js", "preload.js"]) },
  ];

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not restart after an unexpected clean app exit", async () => {
    const firstApp = new FakeAppProcess(101);
    const secondApp = new FakeAppProcess(202);
    const spawnApp = vi.fn().mockReturnValueOnce(firstApp).mockReturnValueOnce(secondApp);

    const supervisor = createDevElectronSupervisor({
      watchedDirectories,
      restartDebounceMs: 25,
      deps: {
        cleanupStaleDevApps: vi.fn(),
        createWatcher: vi.fn((_target, _onFileChange) => ({ close: vi.fn() })),
        exitProcess: vi.fn(),
        killChildTree: vi.fn(),
        killChildTreeByPid: vi.fn(),
        sleep: vi.fn().mockResolvedValue(undefined),
        spawnApp,
      },
    });

    supervisor.start();
    firstApp.emit("exit", 0, null);

    await vi.advanceTimersByTimeAsync(25);
    await Promise.resolve();

    expect(spawnApp).toHaveBeenCalledTimes(1);
  });

  it("restarts after an abnormal app exit", async () => {
    const firstApp = new FakeAppProcess(101);
    const secondApp = new FakeAppProcess(202);
    const spawnApp = vi.fn().mockReturnValueOnce(firstApp).mockReturnValueOnce(secondApp);

    const supervisor = createDevElectronSupervisor({
      watchedDirectories,
      restartDebounceMs: 25,
      deps: {
        cleanupStaleDevApps: vi.fn(),
        createWatcher: vi.fn((_target, _onFileChange) => ({ close: vi.fn() })),
        exitProcess: vi.fn(),
        killChildTree: vi.fn(),
        killChildTreeByPid: vi.fn(),
        sleep: vi.fn().mockResolvedValue(undefined),
        spawnApp,
      },
    });

    supervisor.start();
    firstApp.emit("exit", 1, null);

    await vi.advanceTimersByTimeAsync(25);
    await Promise.resolve();

    expect(spawnApp).toHaveBeenCalledTimes(2);
  });

  it("does not schedule a second restart for the expected exit during a file-triggered bounce", async () => {
    const firstApp = new FakeAppProcess(101, true);
    const secondApp = new FakeAppProcess(202);
    const watcherState: { onFileChange?: (filename: string) => void } = {};

    const spawnApp = vi.fn().mockReturnValueOnce(firstApp).mockReturnValueOnce(secondApp);
    const supervisor = createDevElectronSupervisor({
      watchedDirectories,
      restartDebounceMs: 25,
      deps: {
        cleanupStaleDevApps: vi.fn(),
        createWatcher: vi.fn((_target, onFileChange) => {
          watcherState.onFileChange = onFileChange;
          return { close: vi.fn() };
        }),
        exitProcess: vi.fn(),
        killChildTree: vi.fn(),
        killChildTreeByPid: vi.fn(),
        sleep: vi.fn().mockResolvedValue(undefined),
        spawnApp,
      },
    });

    supervisor.start();
    expect(watcherState.onFileChange).toBeDefined();
    if (!watcherState.onFileChange) {
      throw new Error("Expected watcher callback to be registered");
    }

    watcherState.onFileChange("main.js");

    await vi.advanceTimersByTimeAsync(25);
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(25);
    await Promise.resolve();

    expect(firstApp.killCalls).toEqual(["SIGTERM"]);
    expect(spawnApp).toHaveBeenCalledTimes(2);
  });
});
