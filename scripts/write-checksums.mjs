/**
 * Generate `SHA256SUMS.txt` inside a release output directory (`release` or `release-public`).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const targetDir = path.resolve(process.argv[2] || "release");
if (!fs.existsSync(targetDir)) {
  console.error(`Release directory not found: ${targetDir}`);
  process.exit(1);
}

const pkg = JSON.parse(fs.readFileSync(path.resolve("package.json"), "utf8"));
const version = pkg.version || "2.0.0";
const candidates = [
  `Unknown-AI-Setup-${version}.exe`,
  `Unknown-AI-Portable-${version}.exe`,
].filter((name) => fs.existsSync(path.join(targetDir, name)));

if (candidates.length === 0) {
  console.error(`No release installers found in ${targetDir} for v${version}`);
  process.exit(1);
}

const lines = [];
for (const file of candidates) {
  const fullPath = path.join(targetDir, file);
  const hash = crypto.createHash("sha256").update(fs.readFileSync(fullPath)).digest("hex").toUpperCase();
  lines.push(`${hash}  ${file}`);
}

const outPath = path.join(targetDir, "SHA256SUMS.txt");
fs.writeFileSync(outPath, `${lines.join("\n")}\n`, "utf8");
console.log(`Wrote ${outPath}:\n${lines.join("\n")}`);
