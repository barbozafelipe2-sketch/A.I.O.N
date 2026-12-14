import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const scanner = fileURLToPath(new URL("../../scripts/secret-scan.mjs", import.meta.url));
const MiB = 1024 * 1024;

describe("bounded secret scan coverage", () => {
  it.each(["src", "dist"])("detects a late credential-shaped assignment in large %s text", (directory) => {
    const cwd = mkdtempSync(join(tmpdir(), "aion-scan-"));
    try {
      mkdirSync(join(cwd, directory));
      const secret = "NOTAR" + "EALSECRET" + String(123456789);
      writeFileSync(join(cwd, directory, "large.js"), "x".repeat(3 * MiB) + '\nTOKEN = "' + secret + '"\n');
      const scan = spawnSync(process.execPath, [scanner], { cwd, encoding: "utf8" });
      expect(scan.status).toBe(1);
      expect(scan.stderr).toContain("large.js: suspicious credential assignment");
      expect(scan.stderr).not.toContain(secret);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("accepts clean large output but fails closed outside the read bound", () => {
    const cwd = mkdtempSync(join(tmpdir(), "aion-scan-"));
    try {
      const file = join(cwd, "large.js");
      writeFileSync(file, "x".repeat(3 * MiB));
      expect(execFileSync(process.execPath, [scanner], { cwd, encoding: "utf8" })).toContain("scan clean");
      writeFileSync(file, "x".repeat(17 * MiB));
      const scan = spawnSync(process.execPath, [scanner], { cwd, encoding: "utf8" });
      expect(scan.status).toBe(1);
      expect(scan.stderr).toContain("file exceeds scan coverage");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
