import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { codexRefresh, codexToAuth } = vi.hoisted(() => ({
  codexRefresh: vi.fn(),
  codexToAuth: vi.fn(),
}));

vi.mock("@earendil-works/pi-ai/providers/openai-codex", () => ({
  openaiCodexProvider: () => ({
    auth: {
      oauth: {
        login: vi.fn(),
        refresh: codexRefresh,
        toAuth: codexToAuth,
      },
    },
  }),
}));

import { AuthStorage } from "../dist/core/auth/auth_storage.js";
import {
  parseAuthCliArgs,
  runListCommand,
  runLoginCommand,
  runLogoutCommand,
  runUseAccountCommand,
} from "../dist/core/auth/cli.js";

function toBase64Url(value) {
  return Buffer.from(value, "utf-8")
    .toString("base64")
    .replace(/=+$/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function createAccessToken({ accountId, email, plan }) {
  const header = toBase64Url(JSON.stringify({ alg: "none", typ: "JWT" }));
  const payload = toBase64Url(
    JSON.stringify({
      "https://api.openai.com/auth": {
        chatgpt_account_id: accountId,
        chatgpt_plan_type: plan,
      },
      "https://api.openai.com/profile": {
        email,
      },
    }),
  );
  return `${header}.${payload}.sig`;
}

function createTempAuthPath() {
  const dir = mkdtempSync(join(tmpdir(), "tau-auth-cli-"));
  return {
    dir,
    authPath: join(dir, "auth.json"),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

beforeEach(() => {
  codexRefresh.mockReset().mockImplementation(async (credential) => credential);
  codexToAuth.mockReset().mockImplementation(async (credential) => ({
    apiKey: credential.access,
  }));
  vi.unstubAllGlobals();
});

describe("auth cli", () => {
  it("rejects ambiguous logout account selection", () => {
    expect(() =>
      parseAuthCliArgs(["logout", "codex", "--account", "first", "--account", "second"]),
    ).toThrow();
  });

  it("supports manual prompt fallback during login", async () => {
    const fx = createTempAuthPath();
    try {
      const authStorage = new AuthStorage(fx.authPath);
      const promptCalls = [];
      const inputValue = "manual-code";
      const expectedAccess = createAccessToken({
        accountId: `acct-${inputValue}`,
        email: `user+${inputValue}@example.com`,
        plan: "free",
      });

      await runLoginCommand({
        providerArg: "codex",
        authStorage,
        authPath: fx.authPath,
        prompt: async (prompt) => {
          promptCalls.push(prompt.message);
          return inputValue;
        },
        log: () => {},
        loginHandlers: {
          "openai-codex": async (interaction) => {
            const input = await interaction.prompt({
              type: "manual_code",
              message: "Paste code:",
            });
            const accountId = `acct-${input}`;
            return {
              type: "oauth",
              access: createAccessToken({
                accountId,
                email: `user+${input}@example.com`,
                plan: "free",
              }),
              refresh: "refresh-token",
              expires: 123,
              accountId,
            };
          },
        },
      });

      const saved = JSON.parse(readFileSync(fx.authPath, "utf-8"));
      expect(saved.providers["openai-codex"].accounts[0].access).toBe(expectedAccess);
      expect(promptCalls).toEqual(["Paste code:"]);
    } finally {
      fx.cleanup();
    }
  });

  it("requires explicit use after active logout and never switches during later logins", async () => {
    const fx = createTempAuthPath();
    try {
      const authStorage = new AuthStorage(fx.authPath);
      const options = {
        providerArg: "codex",
        authStorage,
        authPath: fx.authPath,
        prompt: async () => "",
        log: () => {},
      };
      const login = (id) =>
        runLoginCommand({
          ...options,
          loginHandlers: {
            "openai-codex": async () => ({
              type: "oauth",
              accountId: id,
              access: createAccessToken({ accountId: id, email: `${id}@example.com`, plan: "pro" }),
              refresh: `refresh-${id}`,
              expires: Number.MAX_SAFE_INTEGER,
            }),
          },
        });
      const active = () =>
        JSON.parse(readFileSync(fx.authPath, "utf8")).providers["openai-codex"].activeAccountId;
      await login("a");
      expect(active()).toBe("a");
      await login("b");
      expect(active()).toBe("a");
      await runUseAccountCommand({ ...options, accountId: "b@example.com" });
      expect(active()).toBe("b");
      await login("a");
      expect(active()).toBe("b");
      await runLogoutCommand({ ...options, accountId: "b" });
      expect(active()).toBeNull();
      const saved = JSON.parse(readFileSync(fx.authPath, "utf8"));
      expect(saved.providers["openai-codex"].accounts.map((account) => account.accountId)).toEqual([
        "a",
      ]);
      await login("c");
      expect(active()).toBeNull();
      await runUseAccountCommand({ ...options, accountId: "a" });
      expect(active()).toBe("a");
      const output = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => ({ ok: false })),
      );
      await runListCommand({ authStorage, log: (line) => output.push(line) });
      expect(
        output.some((line) => line.includes("a@example.com") && line.includes("[active]")),
      ).toBe(true);
      await expect(runUseAccountCommand({ ...options, accountId: "missing" })).rejects.toThrow();
      expect(active()).toBe("a");
      expect(() => parseAuthCliArgs(["enable", "codex", "--account", "a"])).toThrow();
      expect(() => parseAuthCliArgs(["disable", "codex", "--account", "a"])).toThrow();
    } finally {
      fx.cleanup();
    }
  });
});
