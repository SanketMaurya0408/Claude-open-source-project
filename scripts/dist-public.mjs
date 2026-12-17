/**
 * Cross-shell runner for `npm run dist:public`.
 *
 * Sets `VITE_UNKNOWN_AI_PUBLIC=1` cleanly across PowerShell, cmd.exe, and POSIX
 * shells before building production assets, launcher PE, and public NSIS/Portable
 * installers via `electron-builder.public.yml`.
 */
import { execSync } from "node:child_process";

const env = { ...process.env, VITE_UNKNOWN_AI_PUBLIC: "1" };
const steps = [
  "npm run build",
  "npm run build:launcher",
  "npx electron-builder --config electron-builder.public.yml --win nsis portable --publish never",
  "node scripts/write-checksums.mjs release-public",
];

for (const cmd of steps) {
  execSync(cmd, { stdio: "inherit", env });
}
