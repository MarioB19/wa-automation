import { spawn } from "node:child_process";
import { resolve } from "node:path";

const projectRoot = resolve(import.meta.dirname, "..");
const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
const children = [
  spawn(process.execPath, [resolve(projectRoot, "dist/apps/api/src/server.js")], {
    cwd: projectRoot,
    env: process.env,
    stdio: "inherit",
  }),
  spawn(
    npmBin,
    ["run", "start", "--prefix", "apps/dashboard", "--", "--port", "3000", "--hostname", "0.0.0.0"],
    { cwd: projectRoot, env: process.env, stdio: "inherit" },
  ),
];

let stopping = false;
function stop(signal = "SIGTERM") {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill(signal);
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => stop(signal));
}

for (const child of children) {
  child.on("exit", (code) => {
    if (!stopping) {
      stop();
      process.exitCode = code ?? 1;
    }
  });
}

process.on("exit", () => stop());
