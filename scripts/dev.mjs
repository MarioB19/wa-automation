import { spawn } from "node:child_process";

const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";

const children = [
  spawn(npmBin, ["run", "dev:api"], { stdio: "inherit", env: process.env }),
  spawn(npmBin, ["run", "dev:dashboard"], { stdio: "inherit", env: process.env }),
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
    if (!stopping && code && code !== 0) {
      stop();
      process.exitCode = code;
    }
  });
}

process.on("exit", () => stop());
