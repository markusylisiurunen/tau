import { configLevels } from "../config/paths.js";
import {
  COLLECT_RUNTIME_CONFIG_SCRIPT,
  createRuntimeConfigSnapshotDeps,
} from "../config/runtime_config_snapshot.js";
import {
  type EnvironmentBackend,
  MAX_COMMAND_CAPTURE_BYTES,
  type ToolExecutionBackend,
} from "../tools/execution_backend.js";
import type { Skill } from "../types.js";
import { buildProjectContextBlock, buildSkillsIndexBlock } from "../utils/context_builder.js";
import { normalizeRepositoryReference } from "../utils/repository.js";
import type { ChatRuntimePromptContext } from "./chat_runtime.js";

export type ResolveRuntimePromptBootstrapArgs = {
  cwd: string;
  home: string;
  includeAgentContext: boolean;
  backend: ToolExecutionBackend;
};

export type RuntimePromptBootstrap = {
  promptContext: Omit<ChatRuntimePromptContext, "skillsBlock">;
  agentsFiles: string[];
};

export function createRuntimePromptContext(
  bootstrap: RuntimePromptBootstrap,
  skills: Skill[],
): ChatRuntimePromptContext {
  return { ...bootstrap.promptContext, skillsBlock: buildSkillsIndexBlock(skills) };
}

const INSPECT_RUNTIME_PROMPT_CONTEXT_SCRIPT = `
function inspectContext(levels) {
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const cwd = path.resolve(process.argv[1]);
const home = path.resolve(process.argv[2]);
const includeAgentContext = process.argv[3] === "true";
const ignoredChildDirs = new Set(JSON.parse(process.argv[4]));
const ignoredHomeChildDirs = new Set(JSON.parse(process.argv[5]));
const ignoredPlatformHomeChildDirs = new Set(
  process.platform === "darwin" ? ["Library"] : process.platform === "linux" ? ["snap"] : [],
);
const maxDirs = Number(process.argv[6]);
const maxDepth = Number(process.argv[7]);

function realpath(pathname) {
  try {
    return fs.realpathSync(pathname);
  } catch {
    return undefined;
  }
}

function isSameOrParent(parent, child) {
  if (parent === child) return true;
  const root = path.parse(parent).root;
  if (parent === root) return child.startsWith(root);
  return child.startsWith(parent + path.sep);
}

const cwdReal = realpath(cwd) || cwd;
const homeReal = realpath(home) || home;

function resolveContextFile(pathname) {
  const resolved = path.resolve(pathname);
  if (path.basename(resolved) !== "AGENTS.md") return undefined;
  const canonical = realpath(resolved);
  if (!canonical || (path.basename(canonical) !== "AGENTS.md")) {
    return undefined;
  }
  let stat;
  try {
    stat = fs.statSync(canonical);
  } catch {
    return undefined;
  }
  if (!stat.isFile()) return undefined;

  const fileDir = path.dirname(canonical);
  if (fileDir !== homeReal && !isSameOrParent(fileDir, cwdReal) && !isSameOrParent(cwdReal, fileDir)) return undefined;
  return { path: resolved, canonical };
}

const agentsFiles = [];
const seenFiles = new Set();
function addContextFile(pathname) {
  const file = resolveContextFile(pathname);
  if (!file || seenFiles.has(file.canonical)) return;
  seenFiles.add(file.canonical);
  agentsFiles.push({ path: file.path, content: fs.readFileSync(file.canonical, "utf8") });
}

const childAgentsFiles = [];
if (includeAgentContext) {
  for (const {levelRoot: root} of levels) {
    addContextFile(path.join(root, "AGENTS.md"));
  }

  const queuedDirs = new Set([cwdReal]);
  const pendingDirs = [{ dir: cwd, canonicalDir: cwdReal, depth: 0 }];
  for (let index = 0; index < pendingDirs.length; index += 1) {
    const current = pendingDirs[index];
    let entries;
    try {
      entries = fs.readdirSync(current.canonicalDir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const agentsEntry = entries.find((entry) => entry.name === "AGENTS.md");
    if (
      current.depth > 0 &&
      agentsEntry &&
      (agentsEntry.isFile() || agentsEntry.isSymbolicLink())
    ) {
      const candidate = resolveContextFile(path.join(current.dir, agentsEntry.name));
      if (candidate && !seenFiles.has(candidate.canonical)) {
        childAgentsFiles.push(candidate.path);
      }
    }

    if (current.depth >= maxDepth) {
      continue;
    }
    for (const entry of entries) {
      if (pendingDirs.length >= maxDirs) break;
      if (
        (!entry.isDirectory() && !entry.isSymbolicLink()) ||
        ignoredChildDirs.has(entry.name) ||
        (current.canonicalDir === homeReal &&
          (ignoredHomeChildDirs.has(entry.name) ||
            ignoredPlatformHomeChildDirs.has(entry.name)))
      ) {
        continue;
      }
      const childDir = path.join(current.dir, entry.name);
      const canonicalChildDir = entry.isDirectory()
        ? path.join(current.canonicalDir, entry.name)
        : realpath(childDir);
      if (
        !canonicalChildDir ||
        queuedDirs.has(canonicalChildDir) ||
        !isSameOrParent(cwdReal, canonicalChildDir)
      ) {
        continue;
      }
      queuedDirs.add(canonicalChildDir);
      pendingDirs.push({
        dir: childDir,
        canonicalDir: canonicalChildDir,
        depth: current.depth + 1,
      });
    }
  }
}

let repoRoot;
try {
  const result = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  const value = result.status === 0 ? String(result.stdout || "").trim() : "";
  if (value) repoRoot = path.resolve(value);
} catch {}

let repositoryRemote;
if (repoRoot) {
  try {
    const result = spawnSync("git", ["remote", "get-url", "origin"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const value = result.status === 0 ? String(result.stdout || "").trim() : "";
    if (value) repositoryRemote = value;
  } catch {}
}

return {
  platform: process.platform,
  repoRoot,
  repositoryRemote,
  agentsFiles,
  childAgentsFiles: [...new Set(childAgentsFiles)].sort((a, b) => a.localeCompare(b)),
};
}
`;

const DEFAULT_IGNORED_CHILD_DIRS = [
  ".cache",
  ".git",
  ".hg",
  ".jj",
  ".next",
  ".nuxt",
  ".parcel-cache",
  ".svn",
  ".turbo",
  ".venv",
  ".vite",
  "__pycache__",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "out",
  "target",
  "vendor",
  "venv",
];

const HOME_IGNORED_CHILD_DIRS = [
  ".bun",
  ".cargo",
  ".config",
  ".deno",
  ".gradle",
  ".local",
  ".m2",
  ".npm",
  ".nvm",
  ".pnpm-store",
  ".rustup",
  ".sdkman",
  ".yarn",
];

const CHILD_AGENTS_WALK_MAX_DIRS = 8_192;
const CHILD_AGENTS_WALK_MAX_DEPTH = 16;
const RUNTIME_PROMPT_CONTEXT_TIMEOUT_MS = 15_000;

type RuntimePromptContextInspection = {
  platform: NodeJS.Platform;
  repoRoot?: string;
  repositoryRemote?: string;
  agentsFiles: Array<{ path: string; content: string }>;
  childAgentsFiles: string[];
};

export async function resolveRuntimePromptBootstrap(
  args: ResolveRuntimePromptBootstrapArgs,
): Promise<RuntimePromptBootstrap> {
  const result = await args.backend.runNodeScript(
    `${INSPECT_RUNTIME_PROMPT_CONTEXT_SCRIPT}
const levels = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
process.stdout.write(JSON.stringify(inspectContext(levels)));`,
    inspectionArgs(args),
    inspectionOptions(args),
  );
  if (result.exitCode !== 0 || result.truncated || result.timedOut || result.aborted)
    throw new Error(
      `failed to inspect execution environment prompt context: ${result.stderr.trim() || result.exitCode}`,
    );
  return buildPromptBootstrap(args, JSON.parse(result.stdout));
}

type InspectionTarget = Omit<ResolveRuntimePromptBootstrapArgs, "backend">;

export async function inspectSessionFiles(
  args: InspectionTarget & { backend: EnvironmentBackend; signal?: AbortSignal },
) {
  // Waiting for EOF would block inspection while the parent evaluates the chat bundle.
  const result = await args.backend.runNodeHelper(
    `
${COLLECT_RUNTIME_CONFIG_SCRIPT}
${INSPECT_RUNTIME_PROMPT_CONTEXT_SCRIPT}
require("node:readline").createInterface({ input: process.stdin }).once("line", (line) => {
  const levels = JSON.parse(line);
  process.stdout.write(JSON.stringify({
    machine: require("node:os").hostname(),
    config: collectConfig(levels, false),
    context: inspectContext(levels),
  }));
});`,
    inspectionArgs(args),
    { ...inspectionOptions(args), signal: args.signal },
  );
  // stdout may contain credentials from the target's config, even on failure.
  if (result.truncated)
    throw new Error("execution environment inspection exceeded the capture limit");
  if (result.timedOut) throw new Error("execution environment inspection timed out");
  if (result.aborted) throw new Error("execution environment inspection aborted");
  if (result.exitCode !== 0)
    throw new Error(
      `failed to inspect execution environment: ${result.stderr.trim() || result.exitCode}`,
    );
  let value: { machine?: unknown; config?: unknown; context?: unknown };
  try {
    value = JSON.parse(result.stdout);
  } catch {
    throw new Error("execution environment returned invalid inspection JSON");
  }
  if (typeof value?.machine !== "string" || !value.machine.trim())
    throw new Error("execution environment returned invalid hostname");
  return {
    machine: value.machine.trim(),
    promptBootstrap: buildPromptBootstrap(args, value.context),
    configDeps: createRuntimeConfigSnapshotDeps({
      cwd: args.cwd,
      home: args.home,
      snapshot: value.config,
    }),
  };
}

function buildPromptBootstrap(args: InspectionTarget, parsed: unknown): RuntimePromptBootstrap {
  const inspection = parsePromptContext(parsed);
  const contentByPath = new Map(inspection.agentsFiles.map((file) => [file.path, file.content]));
  const projectContextBlock = args.includeAgentContext
    ? buildProjectContextBlock({
        agentsFiles: inspection.agentsFiles.map((file) => file.path),
        childAgentsFiles: inspection.childAgentsFiles,
        readFile: (path) => {
          const content = contentByPath.get(path);
          if (content === undefined) {
            throw new Error(`missing execution environment context file content for ${path}`);
          }
          return content;
        },
      })
    : undefined;
  const repository = inspection.repositoryRemote
    ? normalizeRepositoryReference(inspection.repositoryRemote)
    : undefined;

  return {
    promptContext: {
      cwd: args.cwd,
      home: args.home,
      repoRoot: inspection.repoRoot,
      ...(repository ? { repository } : {}),
      platform: inspection.platform,
      includeAgentContext: args.includeAgentContext,
      projectContextBlock,
    },
    agentsFiles: inspection.agentsFiles.map((file) => file.path),
  };
}

function inspectionArgs(args: InspectionTarget) {
  return [
    args.cwd,
    args.home,
    String(args.includeAgentContext),
    JSON.stringify(DEFAULT_IGNORED_CHILD_DIRS),
    JSON.stringify(HOME_IGNORED_CHILD_DIRS),
    String(CHILD_AGENTS_WALK_MAX_DIRS),
    String(CHILD_AGENTS_WALK_MAX_DEPTH),
  ];
}

function inspectionOptions(args: InspectionTarget) {
  return {
    cwd: args.cwd,
    env: { HOME: args.home },
    stdin: Buffer.from(`${JSON.stringify(configLevels(args.home, args.cwd))}\n`),
    timeoutMs: RUNTIME_PROMPT_CONTEXT_TIMEOUT_MS,
    maxCaptureBytes: MAX_COMMAND_CAPTURE_BYTES,
    terminateOnCaptureLimit: true,
  };
}

function parsePromptContext(parsed: unknown): RuntimePromptContextInspection {
  if (!parsed || typeof parsed !== "object") {
    throw new Error("execution environment returned invalid prompt context shape");
  }

  const value = parsed as Partial<RuntimePromptContextInspection>;
  if (
    typeof value.platform !== "string" ||
    (value.repoRoot !== undefined && typeof value.repoRoot !== "string") ||
    (value.repositoryRemote !== undefined && typeof value.repositoryRemote !== "string") ||
    !Array.isArray(value.agentsFiles) ||
    !Array.isArray(value.childAgentsFiles)
  ) {
    throw new Error("execution environment returned invalid prompt context shape");
  }
  for (const file of value.agentsFiles) {
    if (!file || typeof file.path !== "string" || typeof file.content !== "string") {
      throw new Error("execution environment returned invalid AGENTS.md entry");
    }
  }
  if (value.childAgentsFiles.some((path) => typeof path !== "string")) {
    throw new Error("execution environment returned invalid child AGENTS.md entry");
  }

  return value as RuntimePromptContextInspection;
}
