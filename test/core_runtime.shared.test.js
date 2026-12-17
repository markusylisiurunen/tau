import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createRuntimePromptContext,
  resolveRuntimePromptBootstrap,
} from "../dist/core/runtime/runtime_bootstrap.js";
import { createLocalToolExecutionBackend } from "../dist/core/tools/execution_backend.js";
import {
  formatTauUserText,
  getCompactionMetadataFromMessage,
  prependTauUserMetadata,
  stripTauUserDisplayText,
  stripTauUserMetadata,
  stripTauUserMetadataFromMessage,
  TAU_USER_METADATA_PREFIX,
} from "../dist/core/utils/user_metadata.js";

describe("runtime prompt bootstrap", () => {
  it("keeps ancestor AGENTS files when resolving prompt context through a command", async () => {
    const resolved = await resolveRuntimePromptBootstrap({
      cwd: "/workspace/repo",
      home: "/workspace",
      includeAgentContext: true,
      backend: {
        async runNodeScript(_script, args) {
          expect(args[0]).toBe("/workspace/repo");
          return {
            stdout: JSON.stringify({
              platform: "linux",
              repoRoot: "/workspace/repo",
              repositoryRemote: "git@GitHub.com:example/repo.git",
              agentsFiles: [
                { path: "/workspace/repo/AGENTS.md", content: "repo instructions" },
                { path: "/workspace/AGENTS.md", content: "workspace instructions" },
              ],
              childAgentsFiles: ["/workspace/repo/src/AGENTS.md"],
            }),
            exitCode: 0,
          };
        },
      },
    });

    expect(resolved.agentsFiles).toEqual(["/workspace/repo/AGENTS.md", "/workspace/AGENTS.md"]);
    expect(resolved.promptContext.repository).toBe("github.com/example/repo");
    expect(resolved.promptContext.projectContextBlock).toContain("repo instructions");
    expect(resolved.promptContext.projectContextBlock).toContain("workspace instructions");
    expect(resolved.promptContext.projectContextBlock).toContain("/workspace/repo/src/AGENTS.md");
  });

  it("disables automatic AGENTS injection and scanning while exposing every discovered skill", async () => {
    const home = mkdtempSync(join(tmpdir(), "tau-context-disabled-"));
    try {
      const cwd = join(home, "repo");
      mkdirSync(join(cwd, "child"), { recursive: true });
      writeFileSync(join(cwd, "AGENTS.md"), "root instructions");
      writeFileSync(join(cwd, "child", "AGENTS.md"), "child instructions");
      const resolved = await resolveRuntimePromptBootstrap({
        cwd,
        home,
        includeAgentContext: false,
        backend: createLocalToolExecutionBackend(),
      });
      expect(resolved.agentsFiles).toEqual([]);
      expect(resolved.promptContext.projectContextBlock).toBeUndefined();
      const context = createRuntimePromptContext(
        resolved,
        ["alpha", "beta"].map((name) => ({
          name,
          description: `${name} skill`,
          path: join(cwd, name, "SKILL.md"),
        })),
      );
      expect(context.skillsBlock).toContain("alpha");
      expect(context.skillsBlock).toContain("beta");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("discovers nested AGENTS files without scanning ignored tool directories", async () => {
    const root = mkdtempSync(join(tmpdir(), "tau-runtime-agents-walk-"));
    const home = join(root, "home");
    const nested = join(home, "projects", "app");
    const nestedManaged = join(nested, ".npm", "package");
    const ignored = join(home, ".npm", "package");
    mkdirSync(nestedManaged, { recursive: true });
    mkdirSync(ignored, { recursive: true });
    writeFileSync(join(home, "AGENTS.md"), "home instructions", "utf-8");
    writeFileSync(join(nested, "AGENTS.md"), "nested instructions", "utf-8");
    writeFileSync(join(nestedManaged, "AGENTS.md"), "nested managed instructions", "utf-8");
    writeFileSync(join(ignored, "AGENTS.md"), "ignored instructions", "utf-8");

    try {
      const resolved = await resolveRuntimePromptBootstrap({
        cwd: home,
        home,
        includeAgentContext: true,
        backend: createLocalToolExecutionBackend(),
      });

      expect(resolved.agentsFiles).toEqual([join(home, "AGENTS.md")]);
      expect(resolved.promptContext.projectContextBlock).toContain(join(nested, "AGENTS.md"));
      expect(resolved.promptContext.projectContextBlock).toContain(
        join(nestedManaged, "AGENTS.md"),
      );
      expect(resolved.promptContext.projectContextBlock).not.toContain(join(ignored, "AGENTS.md"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects hosted AGENTS symlinks that escape the execution home", async () => {
    const root = mkdtempSync(join(tmpdir(), "tau-hosted-agents-symlink-"));
    const home = join(root, "home");
    const repo = join(home, "repo");
    const outside = join(root, "outside");
    mkdirSync(repo, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "AGENTS.md"), "outside instructions", "utf-8");
    symlinkSync(join(outside, "AGENTS.md"), join(repo, "AGENTS.md"));

    try {
      const resolved = await resolveRuntimePromptBootstrap({
        cwd: repo,
        home,
        includeAgentContext: true,
        backend: createLocalToolExecutionBackend(),
      });

      expect(resolved.agentsFiles).toEqual([]);
      expect(resolved.promptContext.projectContextBlock).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("compaction context message", () => {
  it("round-trips tau user metadata", () => {
    const visibleText = "## Goal\nShip feature";
    const text = prependTauUserMetadata(visibleText, [
      {
        type: "compaction",
        version: 1,
        summary: "## Goal\nShip feature",
      },
    ]);
    const message = {
      role: "user",
      content: [{ type: "text", text }],
      timestamp: 0,
    };

    expect(text.startsWith(TAU_USER_METADATA_PREFIX)).toBe(true);
    expect(stripTauUserMetadata(text)).toBe(visibleText);
    expect(stripTauUserDisplayText(text)).toBe(visibleText);
    expect(stripTauUserMetadataFromMessage(message).content[0].text).toBe(visibleText);
    expect(getCompactionMetadataFromMessage(message)).toEqual({
      type: "compaction",
      version: 1,
      summary: "## Goal\nShip feature",
    });
  });

  it("strips strict leading hidden system blocks only from display text", () => {
    const text = formatTauUserText({
      text: "\nvisible",
      hiddenSystemMessages: ["notice one", "notice two"],
    });

    expect(stripTauUserMetadata(text)).toBe(
      "<system>notice one</system>\n<system>notice two</system>\n\nvisible",
    );
    expect(stripTauUserDisplayText(text)).toBe("\nvisible");
    expect(stripTauUserDisplayText("<system>notice</system>visible")).toBe(
      "<system>notice</system>visible",
    );
    expect(stripTauUserDisplayText("prefix <system>notice</system>\nvisible")).toBe(
      "prefix <system>notice</system>\nvisible",
    );
  });

  it("fails fast for invalid tau user metadata", () => {
    expect(() =>
      stripTauUserMetadata(`${TAU_USER_METADATA_PREFIX}not-base64\u001evisible`),
    ).toThrow("invalid tau user metadata");

    const encoded = Buffer.from(
      JSON.stringify([{ type: "compaction", version: 2, summary: "summary" }]),
      "utf8",
    ).toString("base64url");
    expect(() =>
      stripTauUserMetadata(`${TAU_USER_METADATA_PREFIX}${encoded}\u001evisible`),
    ).toThrow("invalid tau user metadata: unsupported compaction metadata version");
  });
});
