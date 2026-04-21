export type DevElectronSignal = "TERM" | "KILL";

export interface DevElectronAppProcess {
  pid?: number;
  kill(signal?: NodeJS.Signals): boolean;
  once(event: "error", listener: () => void): this;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
}

export interface DevElectronWatchTarget {
  directory: string;
  files: ReadonlySet<string>;
}

export interface DevElectronWatcher {
  close(): void;
}

export interface DevElectronSupervisorDeps {
  cleanupStaleDevApps(): void;
  createWatcher(
    target: DevElectronWatchTarget,
    onFileChange: (filename: string) => void,
  ): DevElectronWatcher;
  exitProcess(code: number): void;
  killChildTree(signal: DevElectronSignal): void;
  killChildTreeByPid(pid: number | undefined, signal: DevElectronSignal): void;
  sleep(ms: number): Promise<void>;
  spawnApp(): DevElectronAppProcess;
}

export interface DevElectronSupervisorOptions {
  childTreeGracePeriodMs?: number;
  deps: DevElectronSupervisorDeps;
  forcedShutdownTimeoutMs?: number;
  restartDebounceMs?: number;
  watchedDirectories: readonly DevElectronWatchTarget[];
}

const DEFAULT_FORCED_SHUTDOWN_TIMEOUT_MS = 1_500;
const DEFAULT_RESTART_DEBOUNCE_MS = 120;
const DEFAULT_CHILD_TREE_GRACE_PERIOD_MS = 1_200;

export function createDevElectronSupervisor({
  childTreeGracePeriodMs = DEFAULT_CHILD_TREE_GRACE_PERIOD_MS,
  deps,
  forcedShutdownTimeoutMs = DEFAULT_FORCED_SHUTDOWN_TIMEOUT_MS,
  restartDebounceMs = DEFAULT_RESTART_DEBOUNCE_MS,
  watchedDirectories,
}: DevElectronSupervisorOptions) {
  let shuttingDown = false;
  let restartTimer: ReturnType<typeof setTimeout> | null = null;
  let currentApp: DevElectronAppProcess | null = null;
  let restartQueue = Promise.resolve();
  const expectedExits = new WeakSet<DevElectronAppProcess>();
  const watchers: DevElectronWatcher[] = [];

  function startApp() {
    if (shuttingDown || currentApp !== null) {
      return;
    }

    const app = deps.spawnApp();
    currentApp = app;

    app.once("error", () => {
      if (currentApp === app) {
        currentApp = null;
      }

      if (!shuttingDown) {
        scheduleRestart();
      }
    });

    app.once("exit", (code: number | null, signal: NodeJS.Signals | null) => {
      if (currentApp === app) {
        currentApp = null;
      }

      const exitedAbnormally = signal !== null || code !== 0;
      if (!shuttingDown && !expectedExits.has(app) && exitedAbnormally) {
        scheduleRestart();
      }
    });
  }

  async function stopApp() {
    const app = currentApp;
    if (!app) {
      return;
    }

    currentApp = null;
    expectedExits.add(app);

    await new Promise<void>((resolve) => {
      let settled = false;

      const finish = () => {
        if (settled) {
          return;
        }

        settled = true;
        resolve();
      };

      app.once("exit", finish);
      app.kill("SIGTERM");
      deps.killChildTreeByPid(app.pid, "TERM");

      const timeout = setTimeout(() => {
        if (settled) {
          return;
        }

        app.kill("SIGKILL");
        deps.killChildTreeByPid(app.pid, "KILL");
        finish();
      }, forcedShutdownTimeoutMs);

      timeout.unref?.();
    });
  }

  function scheduleRestart() {
    if (shuttingDown) {
      return;
    }

    if (restartTimer) {
      clearTimeout(restartTimer);
    }

    restartTimer = setTimeout(() => {
      restartTimer = null;
      restartQueue = restartQueue
        .catch(() => undefined)
        .then(async () => {
          await stopApp();
          if (!shuttingDown) {
            startApp();
          }
        });
    }, restartDebounceMs);
  }

  function startWatchers() {
    for (const target of watchedDirectories) {
      const watcher = deps.createWatcher(target, (filename) => {
        if (!target.files.has(filename)) {
          return;
        }

        scheduleRestart();
      });

      watchers.push(watcher);
    }
  }

  async function shutdown(exitCode: number) {
    if (shuttingDown) {
      return;
    }

    shuttingDown = true;

    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }

    for (const watcher of watchers) {
      watcher.close();
    }

    await stopApp();
    deps.killChildTree("TERM");
    await deps.sleep(childTreeGracePeriodMs);
    deps.killChildTree("KILL");
    deps.exitProcess(exitCode);
  }

  return {
    handleSignal(exitCode: number) {
      void shutdown(exitCode);
    },
    start() {
      startWatchers();
      deps.cleanupStaleDevApps();
      startApp();
    },
  };
}
