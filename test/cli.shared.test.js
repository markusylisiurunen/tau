import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { spawnWithCapture } from "../dist/core/utils/spawn_capture.js";

describe("cli", () => {
  it("rejects invalid auth arguments before creating credential storage", async () => {
    const home = mkdtempSync(join(tmpdir(), "tau-auth-cli-home-"));
    try {
      const mainPath = resolve(process.cwd(), "dist/main.js");
      const result = await spawnWithCapture(
        process.execPath,
        [mainPath, "auth", "list", "--bogus"],
        {
          env: { ...process.env, HOME: home },
        },
      );

      expect(result.exitCode).toBe(1);
      expect(existsSync(join(home, ".config", "tau"))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
