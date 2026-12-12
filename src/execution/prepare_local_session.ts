import { homedir } from "node:os";
import { inspectSessionFiles } from "../core/runtime/runtime_bootstrap.js";
import { createLocalToolExecutionBackend } from "../core/tools/execution_backend.js";

export type PreparedLocalSession = Awaited<ReturnType<typeof prepareLocalSession>>;

export async function prepareLocalSession(
  cwd: string,
  includeAgentContext: boolean,
  signal: AbortSignal,
) {
  const home = homedir();
  const backend = createLocalToolExecutionBackend();
  try {
    const files = await inspectSessionFiles({ cwd, home, backend, includeAgentContext, signal });
    return { cwd, home, includeAgentContext, files };
  } finally {
    await backend.dispose();
  }
}
