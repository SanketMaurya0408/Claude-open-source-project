/**
 * Command execution policy.
 *
 * - Allowlisted read-only diagnostics run without confirmation, and only
 *   when the line contains no shell metacharacters.
 * - Commands that would weaken OS security are refused outright.
 * - Everything else is RUN_COMMAND and needs the user's confirmation; it runs
 *   with a timeout and capped output.
 */
import { spawn } from "node:child_process";

const SAFE: RegExp[] = [
  /^ipconfig(\s+\/all)?$/i,
  /^systeminfo$/i,
  /^hostname$/i,
  /^whoami(\s+\/(user|groups|priv))?$/i,
  /^ver$/i,
  /^tasklist(\s+\/fi\s+"[^"&|<>^%\r\n\0]{1,60}")?$/i,
  /^where\s+[\w.\-]{1,60}$/i,
  /^ping\s+(-n\s+[1-4]\s+)?[\w.\-]{1,100}$/i,
  /^nslookup\s+[\w.\-]{1,100}$/i,
  /^netstat\s+-an?o?$/i,
  /^dir(\s+"?[^"&|<>^%\r\n\0]{1,200}"?)?(\s+\/[a-z]+)*$/i,
  /^(node|python|py|git|npm)\s+(--version|-v|-V)$/i,
];

const FORBIDDEN: Array<[RegExp, string]> = [
  [/set-mppreference|disable(realtime|behavior|ioav)monitoring|add-mppreference\s+-exclusion/i, "disabling or bypassing Microsoft Defender"],
  [/netsh\s+(adv)?firewall.*(state\s+off|disable)/i, "turning off the firewall"],
  [/enablelua|consentpromptbehavior|\buac\b/i, "changing User Account Control"],
  [/bcdedit|diskpart|format\s+[a-z]:|cipher\s+\/w/i, "disk or boot configuration changes"],
  [/vssadmin\s+delete|wbadmin\s+delete|shadowcopy/i, "deleting system backups"],
  [/(rm\s+-rf\s+[\/~]|(rd|rmdir)\s+\/s\s+\/q\s+[a-z]:\\?.*|del\s+\/[fsq].*[a-z]:\\\*)/i, "mass deletion"],
];

export type ShellVerdict = { kind: "safe" } | { kind: "needs_confirmation"; reason: string } | { kind: "forbidden"; reason: string };

const ENCODED_PS_FLAG_RE = /(?:^|\s)-(?:e|ec|enc|encodedcommand)\s+([A-Za-z0-9+/=]{8,})/gi;

function extractDecodedCommandVariants(command: string): string[] {
  const variants = [command];
  for (const match of command.matchAll(ENCODED_PS_FLAG_RE)) {
    const raw = match[1];
    try {
      const decoded = Buffer.from(raw, "base64").toString("utf16le").replace(/\0/g, "").trim();
      if (decoded) variants.push(decoded);
    } catch {
      /* ignore invalid base64 */
    }
  }
  return variants;
}

export function classifyCommand(command: string): ShellVerdict {
  const trimmed = command.trim();
  const variants = extractDecodedCommandVariants(trimmed);
  for (const variant of variants) {
    for (const [pattern, reason] of FORBIDDEN) {
      if (pattern.test(variant)) return { kind: "forbidden", reason: `Refused: ${reason} is never automated.` };
    }
  }
  if (/[\r\n\0]/.test(trimmed)) {
    return { kind: "needs_confirmation", reason: "Multi-line or control-character commands require confirmation." };
  }
  if (variants.length === 1 && !/[&|<>^`;$%\r\n\0]/.test(trimmed) && SAFE.some((pattern) => pattern.test(trimmed))) return { kind: "safe" };
  return { kind: "needs_confirmation", reason: "This command is not on the read-only list." };
}

export function isDangerousCommand(command: string): boolean {
  return classifyCommand(command).kind === "forbidden";
}

export function killProcessTree(pid: number): void {
  if (!pid) return;
  if (process.platform === "win32") {
    try {
      spawn("taskkill.exe", ["/pid", String(pid), "/T", "/F"], { windowsHide: true });
    } catch {
      try { process.kill(pid); } catch {}
    }
  } else {
    try {
      process.kill(-pid);
    } catch {
      try { process.kill(pid); } catch {}
    }
  }
}

export async function runCommand(command: string, options: { signal?: AbortSignal; timeoutMs?: number; cwd?: string } = {}): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  if (options.signal?.aborted) {
    return { exitCode: null, stdout: "", stderr: "Command aborted before start.", timedOut: false };
  }
  return await new Promise((resolve, reject) => {
    // On Windows cmd.exe /s /c strips the first and last quote if multiple quotes exist.
    // Wrapping in outer quotes with windowsVerbatimArguments ensures paths with spaces are preserved.
    const cmdArg = `"${command}"`;
    const child = spawn("cmd.exe", ["/d", "/s", "/c", cmdArg], {
      cwd: options.cwd,
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const cap = (current: string, chunk: Buffer) => (current.length > 20_000 ? current : current + chunk.toString("utf8"));
    child.stdout.on("data", (chunk: Buffer) => { stdout = cap(stdout, chunk); });
    child.stderr.on("data", (chunk: Buffer) => { stderr = cap(stderr, chunk); });
    
    const killChild = () => {
      if (child.pid) {
        killProcessTree(child.pid);
      } else {
        try { child.kill(); } catch {}
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, options.timeoutMs ?? 60_000);
    const onAbort = () => killChild();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve({ exitCode: code, stdout: stdout.slice(0, 20_000), stderr: stderr.slice(0, 5_000), timedOut });
    });
  });
}
