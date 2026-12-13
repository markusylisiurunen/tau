import type { Stats } from "node:fs";
import { dirname } from "node:path";
import {
  type BashExecutionResult,
  MAX_COMMAND_CAPTURE_BYTES,
  type ToolExecutionBackend,
} from "../tools/execution_backend.js";
import type { ConfigDeps } from "./deps.js";
import { configLevels, resolveConfigLevels } from "./paths.js";
import { loadSkillsContent } from "./skills_loader.js";

type RuntimeConfigFileSnapshot = {
  path: string;
  content: string | null;
};

type RuntimeConfigSnapshot = {
  files: RuntimeConfigFileSnapshot[];
  unreadableDirs: string[];
};

export const COLLECT_RUNTIME_CONFIG_SCRIPT = `
function collectConfig(levels, skillsOnly) {
const fs = require("node:fs");
const path = require("node:path");

const files = new Map();
const unreadableDirs = new Set();

function addFile(pathname, listed = false) {
  try {
    const info = fs.statSync(pathname);
    files.set(pathname, info.isFile() ? fs.readFileSync(pathname, "utf8") : null);
  } catch (error) {
    if (listed || (error.code !== "ENOENT" && error.code !== "ENOTDIR")) files.set(pathname, null);
  }
}

function listDir(dir) {
  try {
    return fs.readdirSync(dir);
  } catch (error) {
    if (error.code !== "ENOENT") unreadableDirs.add(dir);
    return [];
  }
}

function addMarkdown(dir) {
  for (const entry of listDir(dir)) {
    if (entry.endsWith(".md")) addFile(path.join(dir, entry), true);
  }
}

function addSkills(dir) {
  for (const entry of listDir(dir)) {
    addFile(path.join(dir, entry, "SKILL.md"));
  }
}

for (const level of levels) {
  if (!skillsOnly) {
    addFile(level.configPath);
    addMarkdown(level.personasDir);
    addMarkdown(level.promptsDir);
  }
  addSkills(level.skillsDir);
  addSkills(level.agentsSkillsDir);
}

return {
  files: [...files].map(([path, content]) => ({ path, content })),
  unreadableDirs: [...unreadableDirs],
};
}
`;

export async function loadSkillsFromToolBackend(options: {
  backend: ToolExecutionBackend;
  cwd: string;
  home: string;
}) {
  const deps = await collectSkillDeps(options);
  return await loadSkillsContent({
    deps,
    levels: resolveConfigLevels(deps, { cwd: options.cwd }),
  });
}

async function collectSkillDeps(options: {
  backend: ToolExecutionBackend;
  cwd: string;
  home: string;
}): Promise<ConfigDeps> {
  const result = await options.backend.runNodeScript(
    `${COLLECT_RUNTIME_CONFIG_SCRIPT}
const levels = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
process.stdout.write(JSON.stringify(collectConfig(levels, process.argv[1] === "skills")));`,
    ["skills"],
    {
      stdin: Buffer.from(JSON.stringify(configLevels(options.home, options.cwd))),
      cwd: options.cwd,
      timeoutMs: 30_000,
      maxCaptureBytes: MAX_COMMAND_CAPTURE_BYTES,
    },
  );
  if (result.exitCode !== 0) {
    throw new Error(formatConfigSnapshotCommandFailure(result));
  }
  if (result.truncated) {
    throw new Error("execution environment config snapshot exceeded the capture limit");
  }
  return createRuntimeConfigSnapshotDeps({
    cwd: options.cwd,
    home: options.home,
    snapshot: JSON.parse(result.output),
  });
}

function formatConfigSnapshotCommandFailure(result: BashExecutionResult): string {
  const output = result.output.trim();
  return output
    ? `failed to collect execution environment config: ${output}`
    : "failed to collect execution environment config";
}

function parseRuntimeConfigSnapshot(parsed: unknown): RuntimeConfigSnapshot {
  if (
    !parsed ||
    typeof parsed !== "object" ||
    !("files" in parsed) ||
    !Array.isArray(parsed.files) ||
    !("unreadableDirs" in parsed) ||
    !Array.isArray(parsed.unreadableDirs) ||
    !parsed.unreadableDirs.every((dir) => typeof dir === "string")
  ) {
    throw new Error("execution environment returned invalid config snapshot shape");
  }

  const files: RuntimeConfigFileSnapshot[] = [];
  for (const file of parsed.files) {
    if (
      !file ||
      typeof file !== "object" ||
      typeof file.path !== "string" ||
      (file.content !== null && typeof file.content !== "string")
    ) {
      throw new Error("execution environment returned invalid config snapshot file entry");
    }
    files.push({ path: file.path, content: file.content });
  }

  return { files, unreadableDirs: parsed.unreadableDirs };
}

export function createRuntimeConfigSnapshotDeps(options: {
  cwd: string;
  home: string;
  snapshot: unknown;
}): ConfigDeps {
  const snapshot = parseRuntimeConfigSnapshot(options.snapshot);
  const unreadableDirs = new Set(snapshot.unreadableDirs);
  const files = new Map<string, string | null>();
  const dirs = new Set<string>();

  function addDirectory(dir: string) {
    while (!dirs.has(dir)) {
      dirs.add(dir);
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }

  for (const dir of unreadableDirs) addDirectory(dir);
  for (const file of snapshot.files) {
    files.set(file.path, file.content);
    addDirectory(dirname(file.path));
  }

  return {
    fs: {
      readFile: (path) => {
        const content = files.get(path);
        if (content === null) throw new Error(`unreadable file: ${path}`);
        if (content === undefined) {
          throw new Error(`file not found: ${path}`);
        }
        return content;
      },
      exists: (path) => files.has(path) || dirs.has(path),
      listDir: (path) => {
        if (unreadableDirs.has(path)) throw new Error(`unreadable directory: ${path}`);
        if (!dirs.has(path)) {
          throw new Error(`directory not found: ${path}`);
        }

        const names = new Set<string>();
        const prefix = path.endsWith("/") ? path : `${path}/`;
        for (const filePath of files.keys()) {
          if (!filePath.startsWith(prefix)) continue;
          const rest = filePath.slice(prefix.length);
          const [name] = rest.split("/");
          if (name) names.add(name);
        }
        for (const dirPath of dirs) {
          if (!dirPath.startsWith(prefix) || dirPath === path) continue;
          const rest = dirPath.slice(prefix.length);
          const [name] = rest.split("/");
          if (name) names.add(name);
        }
        return [...names].sort((a, b) => a.localeCompare(b));
      },
      stat: (path) => {
        if (dirs.has(path)) {
          return { isDirectory: () => true } as Stats;
        }
        if (files.has(path)) {
          return { isDirectory: () => false } as Stats;
        }
        throw new Error(`path not found: ${path}`);
      },
    },
    env: {
      getEnv: () => ({}),
      cwd: () => options.cwd,
      home: () => options.home,
    },
  };
}
