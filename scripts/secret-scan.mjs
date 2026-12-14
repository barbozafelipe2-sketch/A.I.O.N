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
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

const ROOT = process.cwd();
const SKIP_DIRS = new Set(["node_modules", "dist", ".git"]);
const SKIP_FILES = new Set(["package-lock.json", join("scripts", "secret-scan.mjs")]);
const MAX_BYTES = 2 * 1024 * 1024;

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
const ALLOWED_VALUE = /fixture|fictional|example|placeholder|changeme|dummy|sample|your[-_]|xxx|process\.env|\$\{/i;

const findings = [];

function scanFile(path) {
  let text;
  try {
    const st = statSync(path);
    if (!st.isFile() || st.size > MAX_BYTES) return;
    const buf = readFileSync(path);
    if (buf.includes(0)) return; // binary: not a place source secrets hide in this repo
    text = buf.toString("utf8");
  } catch {
    return;
  }
  const rel = relative(ROOT, path);
  for (const [label, pattern] of TOKEN_PATTERNS) {
    if (pattern.test(text)) findings.push(`${rel}: ${label}`);
  }
  for (const match of text.matchAll(ASSIGNMENT)) {
    const value = match[1] ?? "";
    if (!ALLOWED_VALUE.test(value)) {
      findings.push(`${rel}: suspicious assignment value for ${match[0].slice(0, 24)}…`);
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
  } catch {
    return; // no build output locally: CI builds before this step
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkDist(full);
    else if (entry.isFile()) scanFile(full);
  }
}
walkDist(join(ROOT, "dist"));

if (findings.length) {
  console.error("::error::secret scan found credential-shaped values:");
  for (const f of findings) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("secret scan clean");
