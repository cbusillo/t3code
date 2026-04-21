import { spawn, spawnSync } from "node:child_process";
import { watch } from "node:fs";
import { join } from "node:path";

import { desktopDir, resolveElectronPath } from "./electron-launcher.mjs";
import { createDevElectronSupervisor } from "../src/devElectronSupervisor.ts";
import { waitForResources } from "./wait-for-resources.mjs";

const devServerUrl = process.env.VITE_DEV_SERVER_URL?.trim();
if (!devServerUrl) {
  throw new Error("VITE_DEV_SERVER_URL is required for desktop development.");
}

const devServer = new URL(devServerUrl);
const port = Number.parseInt(devServer.port, 10);
if (!Number.isInteger(port) || port <= 0) {
  throw new Error(`VITE_DEV_SERVER_URL must include an explicit port: ${devServerUrl}`);
}

const requiredFiles = [
  "dist-electron/main.js",
  "dist-electron/preload.js",
  "../server/dist/bin.mjs",
];
const watchedDirectories = [
  { directory: "dist-electron", files: new Set(["main.js", "preload.js"]) },
  { directory: "../server/dist", files: new Set(["bin.mjs"]) },
];
const forcedShutdownTimeoutMs = 1_500;
const restartDebounceMs = 120;
const childTreeGracePeriodMs = 1_200;

await waitForResources({
  baseDir: desktopDir,
  files: requiredFiles,
  tcpHost: devServer.hostname,
  tcpPort: port,
});

const childEnv = { ...process.env };
delete childEnv.ELECTRON_RUN_AS_NODE;

function killChildTreeByPid(pid, signal) {
  if (process.platform === "win32" || typeof pid !== "number") {
    return;
  }

  spawnSync("pkill", [`-${signal}`, "-P", String(pid)], { stdio: "ignore" });
}

function cleanupStaleDevApps() {
  if (process.platform === "win32") {
    return;
  }

  spawnSync("pkill", ["-f", "--", `--t3code-dev-root=${desktopDir}`], { stdio: "ignore" });
}

function killChildTree(signal) {
  if (process.platform === "win32") {
    return;
  }

  // Kill direct children as a final fallback in case normal shutdown leaves stragglers.
  spawnSync("pkill", [`-${signal}`, "-P", String(process.pid)], { stdio: "ignore" });
}

const supervisor = createDevElectronSupervisor({
  watchedDirectories,
  forcedShutdownTimeoutMs,
  restartDebounceMs,
  childTreeGracePeriodMs,
  deps: {
    cleanupStaleDevApps,
    createWatcher(target, onFileChange) {
      return watch(
        join(desktopDir, target.directory),
        { persistent: true },
        (_eventType, filename) => {
          if (typeof filename !== "string") {
            return;
          }

          onFileChange(filename);
        },
      );
    },
    exitProcess(code) {
      process.exit(code);
    },
    killChildTree,
    killChildTreeByPid,
    sleep(ms) {
      return new Promise((resolve) => {
        setTimeout(resolve, ms);
      });
    },
    spawnApp() {
      return spawn(
        resolveElectronPath(),
        [`--t3code-dev-root=${desktopDir}`, "dist-electron/main.js"],
        {
          cwd: desktopDir,
          env: childEnv,
          stdio: "inherit",
        },
      );
    },
  },
});

supervisor.start();

process.once("SIGINT", () => {
  supervisor.handleSignal(130);
});
process.once("SIGTERM", () => {
  supervisor.handleSignal(143);
});
process.once("SIGHUP", () => {
  supervisor.handleSignal(129);
});
