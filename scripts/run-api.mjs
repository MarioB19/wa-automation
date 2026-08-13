import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";

const build = spawn(npmBin, ["run", "build:api"], {
  cwd: projectRoot,
  env: process.env,
  stdio: "inherit",
});

build.on("exit", (code, signal) => {
  if (code !== 0 || signal) {
    process.exitCode = code ?? 1;
    return;
  }

  const api = spawn(
    process.execPath,
    [resolve(projectRoot, "dist/apps/api/src/server.js")],
    { cwd: projectRoot, env: process.env, stdio: "inherit" },
  );

  for (const forwardedSignal of ["SIGINT", "SIGTERM"]) {
    process.on(forwardedSignal, () => api.kill(forwardedSignal));
  }

  api.on("exit", (apiCode) => {
    process.exitCode = apiCode ?? 0;
  });
});
