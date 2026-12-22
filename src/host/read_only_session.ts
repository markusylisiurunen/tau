import { applySessionBatch, type SessionProtocolSnapshot } from "../protocol/session_protocol.js";
import { SessionRuntimeNotLoadedError, type TauHostedSession } from "./session_host.js";

const idle = {
  mainAgent: false,
  subagents: 0,
  backgroundJobs: 0,
  pendingJobOutput: false,
  operations: 0,
} as const;
export type ReadOnlySession = TauHostedSession & { readonly work: typeof idle };

export function readOnlySession(
  snapshot: SessionProtocolSnapshot,
  reason: string,
  release: () => Promise<void>,
): ReadOnlySession {
  const timestamp = Date.now();
  const unavailable = applySessionBatch(snapshot, {
    fromRevision: snapshot.revision,
    toRevision: snapshot.revision + 1,
    events: Object.keys(snapshot.agents).map((agentId) => ({
      type: "agent.availabilityChanged",
      agentId,
      timestamp,
      reason,
    })),
  });
  const reject = async (): Promise<never> => {
    throw new SessionRuntimeNotLoadedError(reason);
  };
  const subscribe = () => () => {};
  let disposal: Promise<void> | undefined;
  return {
    sessionId: snapshot.sessionId,
    work: idle,
    get isDisposed() {
      return disposal !== undefined;
    },
    dispose: () => (disposal ??= release()),
    async snapshot() {
      if (disposal) throw new Error("session is shut down");
      return structuredClone(unavailable);
    },
    onDelta: subscribe,
    onEphemeral: subscribe,
    onSubagentActivities: subscribe,
    subagentActivities: () => ({ revision: 1, agents: {} }),
    async send({ clientKey }) {
      if (disposal) throw new Error("session is shut down");
      if (clientKey !== undefined && Object.hasOwn(snapshot.clientKeys, clientKey)) {
        return { messageId: snapshot.clientKeys[clientKey]! };
      }
      return reject();
    },
    retry: reject,
    cancelPendingMessages: async () => ({ cancelled: [] }),
    interrupt: async () => ({ interrupted: false, cancelled: [] }),
    interruptActiveWork: () => false,
    waitForActiveWork: async () => {},
    exec: reject,
    cancelExec: () => false,
    sample: reject,
    setAutoCompactThreshold: reject,
    setReasoning: reject,
    setPersona: reject,
    resolvePrompt: reject,
    autocompletePaths: reject,
    reload: reject,
    notify: reject,
    cancelNotification: reject,
    processPendingNotifications: reject,
    automations: reject,
    listAutomationRuns: reject,
    readAutomationRun: reject,
    compact: reject,
    interruptSubagent: reject,
    createEphemeralContext: reject,
    submitEphemeralThread: reject,
    closeEphemeralContext: reject,
  };
}
