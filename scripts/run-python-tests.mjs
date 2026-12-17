import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const cwd = process.cwd();
const candidates = [
  process.env.UNKNOWN_AI_PYTHON,
  path.join(cwd, "desktop_agent", ".venv", "Scripts", "python.exe"),
  path.join(cwd, "desktop_agent", ".venv", "bin", "python"),
  path.join(cwd, ".venv", "Scripts", "python.exe"),
  path.join(cwd, ".venv", "bin", "python"),
  "python",
  "python3",
].filter((p) => Boolean(p && (!path.isAbsolute(p) || fs.existsSync(p))));

function canRun(cmd, args) {
  try {
    execFileSync(cmd, args, { stdio: "ignore", windowsHide: true, timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

let chosen = candidates.find((c) => canRun(c, ["-c", "import fastapi, uvicorn, PIL, comtypes, win32gui"]))
  || candidates.find((c) => canRun(c, ["-c", "import PIL, comtypes, win32gui"]))
  || candidates.find((c) => canRun(c, ["-c", "import PIL"]));

let prefixArgs = [];
if (!chosen && process.platform === "win32" && canRun("py", ["-3.13", "-c", "import PIL"])) {
  chosen = "py";
  prefixArgs = ["-3.13"];
}
if (!chosen) {
  chosen = candidates.find((c) => canRun(c, ["--version"])) || "python";
}

const args = [...prefixArgs, "-m", "unittest", "discover", "-s", "desktop_agent", "-p", "test_*.py"];
const result = spawnSync(chosen, args, { stdio: "inherit", windowsHide: true });
process.exit(result.status ?? 1);
