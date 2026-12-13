import { CliError, parseCliArgs } from "./core/cli.js";
import { prepareLocalSession } from "./execution/prepare_local_session.js";
import { currentProcessIdentity } from "./store/process_identity.js";

async function readPipedStdin(): Promise<string | undefined> {
  if (process.stdin.isTTY) return undefined;

  process.stdin.setEncoding("utf8");
  let data = "";
  for await (const chunk of process.stdin) {
    data += chunk;
  }
  return data;
}

function chatOptions(argv: string[]) {
  try {
    const cli = parseCliArgs(argv);
    if (!cli.help && !cli.debug) return cli;
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
  }
}

async function prepareChat(includeAgentContext: boolean) {
  const controller = new AbortController();
  const cancel = (signal: NodeJS.Signals) => controller.abort(signal);
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  const inspection = prepareLocalSession(process.cwd(), includeAgentContext, controller.signal);
  try {
    const [local, chat] = await Promise.all([
      inspection,
      import("./core/modes/chat.js"),
      currentProcessIdentity(),
    ]);
    controller.signal.throwIfAborted();
    return { local, chat };
  } catch (error) {
    controller.abort();
    await inspection.catch(() => {});
    if (controller.signal.reason === "SIGINT") process.exit(130);
    if (controller.signal.reason === "SIGTERM") process.exit(143);
    throw error;
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}

/** Help, debug and argument errors need the command path's full content catalog. */
export async function launchChat(argv: string[]) {
  const cli = chatOptions(argv);
  if (!cli) return;
  try {
    const initialUserMessage = await readPipedStdin();
    const { local, chat } = await prepareChat(!cli.noAgentContextFiles);
    await chat.runChat({ cli, local, initialUserMessage });
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}
