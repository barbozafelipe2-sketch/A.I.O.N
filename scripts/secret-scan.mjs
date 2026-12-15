#!/usr/bin/env node
/**
 * Secret scan (AION-007). Fails the CI when a credential-shaped value is
 * found anywhere in the tracked tree or in the built browser bundle.
 *
 * Two layers:
 *  1. Token shapes — provider key formats that are never legitimate in
 *     source, whatever the surrounding context.
 *  2. Suspicious assignments — SECRET/PASSWORD/TOKEN/API_KEY bound to a
 *     long literal that is not an obvious fixture. The repository's test
 *     fixtures use the `fixture-`/`fictional-` prefixes by convention;
 *     those, placeholders and env references are allowed.
 *
 * No external service and no dependency: plain Node, so the scan runs
 * identically in CI and on a developer machine (`node scripts/secret-scan.mjs`).
 */
import { closeSync, fstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join, relative, sep } from "node:path";

const ROOT = process.cwd();
const SKIP_DIRS = new Set(["node_modules", "dist", ".git"]);
const SKIP_FILES = new Set(["package-lock.json", "scripts/secret-scan.mjs"]);
// Inspect ordinary large bundles without unbounded allocation. A file we
// cannot inspect under this bound is a CI failure, never a clean result.
const MAX_BYTES = 16 * 1024 * 1024;

const TOKEN_PATTERNS = [
  ["private key block", /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/],
  ["AWS access key id", /\bAKIA[0-9A-Z]{16}\b/],
  ["GitHub token", /\bgh[pousr]_[A-Za-z0-9]{36,}\b/],
  ["GitHub fine-grained PAT", /\bgithub_pat_[A-Za-z0-9_]{22,}\b/],
  ["Google API key", /\bAIza[0-9A-Za-z_-]{35}\b/],
  ["Anthropic API key", /\bsk-ant-[A-Za-z0-9_-]{20,}\b/],
  ["OpenAI API key", /\bsk-(?:proj-)?[A-Za-z0-9]{32,}\b/],
  ["Slack token", /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/],
];

const ASSIGNMENT = /(?:SECRET|PASSWORD|PASSWD|TOKEN|API_KEY|PRIVATE_KEY)\s*[:=]\s*["'`]([^"'`\s]{12,})["'`]/g;
const ALLOWED_VALUE = /^(?:(?:fixture|fictional|example|placeholder|dummy|sample|your)[-_][a-z0-9_.-]+|changeme|x{12,})$/i;

const findings = [];

function scanFile(path) {
  const rel = relative(ROOT, path);
  let fd;
  let text;
  try {
    fd = openSync(path, "r");
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_BYTES) {
      findings.push(`${rel}: file exceeds scan coverage or is not regular`);
      return;
    }
    const buf = Buffer.allocUnsafe(st.size + 1);
    let bytes = 0;
    while (bytes < buf.length) {
      const count = readSync(fd, buf, bytes, buf.length - bytes, null);
      if (count === 0) break;
      bytes += count;
    }
    if (bytes !== st.size) {
      findings.push(`${rel}: file changed size during scan`);
      return;
    }
    const content = buf.subarray(0, bytes);
    // A NUL byte does not exempt embedded plaintext credentials.
    text = content.toString("utf8");
  } catch {
    findings.push(`${rel}: unable to scan file`);
    return;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  for (const [label, pattern] of TOKEN_PATTERNS) {
    if (pattern.test(text)) findings.push(`${rel}: ${label}`);
  }
  for (const match of text.matchAll(ASSIGNMENT)) {
    const value = match[1] ?? "";
    if (!ALLOWED_VALUE.test(value)) {
      findings.push(`${rel}: suspicious credential assignment`);
      break;
    }
  }
}

function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    const rel = relative(ROOT, full);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(full);
    } else if (entry.isFile() && !SKIP_FILES.has(rel.split(sep).join("/"))) {
      scanFile(full);
    } else if (entry.isSymbolicLink()) {
      findings.push(`${rel}: symbolic link outside regular-file scan coverage`);
    }
  }
}

walk(ROOT);

// The bundle gets the token-shape layer too: a secret baked into dist/
// is a leak even when the source that produced it was later cleaned.
function walkDist(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === "ENOENT" && dir === join(ROOT, "dist")) return;
    findings.push(`${relative(ROOT,dir)}: unable to scan build directory`);
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkDist(full);
    else if (entry.isFile()) scanFile(full);
    else findings.push(`${relative(ROOT,full)}: non-regular build entry`);
  }
}
walkDist(join(ROOT, "dist"));

if (findings.length) {
  console.error("::error::secret scan found credential-shaped values:");
  for (const f of findings) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("secret scan clean");
