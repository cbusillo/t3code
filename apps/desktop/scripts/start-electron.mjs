import { spawn, spawnSync } from "node:child_process";

import { desktopDir, resolveElectronPath } from "./electron-launcher.mjs";

const shouldDetachFromTerminal = process.platform !== "win32";
const FORCE_SHUTDOWN_TIMEOUT_MS = 1_500;
const launchSignals = {
  SIGINT: 130,
  SIGTERM: 143,
  SIGHUP: 129,
};

const childEnv = { ...process.env };
delete childEnv.ELECTRON_RUN_AS_NODE;

const child = spawn(resolveElectronPath(), ["dist-electron/main.js"], {
  stdio: shouldDetachFromTerminal ? "ignore" : "inherit",
  detached: shouldDetachFromTerminal,
  cwd: desktopDir,
  env: childEnv,
});

if (shouldDetachFromTerminal) {
  let isShuttingDown = false;

  const childPid = child.pid;

  const killChildTree = (signal) => {
    if (!childPid) {
      return;
    }

    const signalName = signal.startsWith("SIG") ? signal.slice(3) : signal;
    spawnSync("pkill", [`-${signalName}`, "-P", String(childPid)], { stdio: "ignore" });
    child.kill(signal);
  };

  const shutdown = (signal) => {
    if (isShuttingDown) {
      return;
    }

    isShuttingDown = true;
    const defaultExitCode = launchSignals[signal] ?? 1;
    const timeout = setTimeout(() => {
      killChildTree("SIGKILL");
      process.exit(defaultExitCode);
    }, FORCE_SHUTDOWN_TIMEOUT_MS);

    child.once("exit", () => {
      clearTimeout(timeout);
      try {
        process.kill(process.pid, signal);
      } catch {
        process.exit(defaultExitCode);
      }
    });

    killChildTree(signal);
  };

  child.once("error", () => {
    process.exit(1);
  });

  child.once("exit", (code, signal) => {
    if (isShuttingDown) {
      return;
    }

    if (signal) {
      try {
        process.kill(process.pid, signal);
      } catch {
        process.exit(128 + (signal === "SIGKILL" ? 9 : 1));
      }
      return;
    }

    process.exit(code ?? 0);
  });

  process.once("SIGINT", () => {
    shutdown("SIGINT");
  });
  process.once("SIGTERM", () => {
    shutdown("SIGTERM");
  });
  process.once("SIGHUP", () => {
    shutdown("SIGHUP");
  });
} else {
  child.on("exit", (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 0);
  });
}
