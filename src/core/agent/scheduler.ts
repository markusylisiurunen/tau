import { randomUUID } from "node:crypto";
import {
  pendingUserText,
  type SessionProtocolIdleReason,
  type SessionProtocolPendingUserMessage,
} from "../../protocol/session_protocol.js";
import type { AgentRunOptions, AgentTurnResult } from "./agent_runtime.js";

type Input = SessionProtocolPendingUserMessage;
export function pendingUserInput(text: string, mode: Input["mode"]): Input {
  return { id: randomUUID(), mode, content: [{ type: "text", text }] };
}

type Source = "input" | "notification" | "retry";

type Scheduling = {
  pending(): readonly Input[];
  accept(input: Input, clientKey?: string): Promise<void>;
  cancel(ids: string[], interrupt: boolean): Promise<void>;
  runTurn(options: AgentRunOptions): Promise<AgentTurnResult>;
  interrupt(): void;
  record(input: Input, clientKey?: string): Promise<void>;
  recover(): Promise<void>;
  idle(reason: SessionProtocolIdleReason): Promise<void>;
  failure(error: unknown): Promise<void>;
};

/** Each agent serializes input decisions separately from the session's durable event writes. */
export class AgentScheduler {
  private admissions: Promise<void> = Promise.resolve();
  private work?: Promise<void>;
  private readonly applying = new Set<string>();
  private stopped = false;

  constructor(private readonly agent: Scheduling) {}

  get running(): boolean {
    return this.work !== undefined;
  }

  get stopping(): boolean {
    return this.running && this.stopped;
  }

  admit<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.admissions.then(operation);
    this.admissions = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /** Called under admit(), along with permission checks and key deduplication. */
  async send(text: string, mode: Input["mode"], clientKey?: string): Promise<string> {
    const input = pendingUserInput(text, mode);
    if (!this.work && mode === "record") {
      await this.agent.record(input, clientKey);
    } else {
      await this.agent.accept(input, clientKey);
      if (!this.work) this.start("input");
    }
    return input.id;
  }

  start(source: Source): void {
    this.stopped = false;
    this.work = this.run(source);
  }

  async cancel(interrupt: boolean): Promise<Input[]> {
    if (!this.work) return [];
    const cancelled = this.agent
      .pending()
      .filter(({ id, mode }) => mode !== "record" && !this.applying.has(id));
    if (cancelled.length || interrupt)
      await this.agent.cancel(
        cancelled.map(({ id }) => id),
        interrupt,
      );
    if (interrupt) this.stop();
    return structuredClone(cancelled);
  }

  stop(): boolean {
    if (!this.work) return false;
    this.stopped = true;
    this.agent.interrupt();
    return true;
  }

  async waitForIdle(): Promise<void> {
    do {
      await this.admissions;
      await this.work;
    } while (this.work);
  }

  private async run(source: Source): Promise<void> {
    while (true) {
      let reason: SessionProtocolIdleReason;
      try {
        const result = await this.agent.runTurn({
          ...(source === "notification" ? { notificationHistoryEntryId: randomUUID() } : {}),
          retry: source === "retry",
          pendingInput: this.pendingInput(source === "input"),
        });
        reason = idleReason(result);
      } catch (error) {
        reason = { status: "failed", message: formatErrorDiagnostic(error) };
      }
      const finished = await this.admit(async () => {
        this.applying.clear();
        if (
          !this.stopped &&
          reason.status === "completed" &&
          this.agent.pending().some((input) => input.mode !== "record")
        )
          return false;
        try {
          if (reason.status !== "completed") await this.agent.recover();
          await this.finish(this.stopped ? { status: "interrupted" } : reason).catch((error) =>
            this.finish({ status: "failed", message: formatErrorDiagnostic(error) }),
          );
        } catch (error) {
          // Block the next admission until the owner has taken this agent out of service.
          await this.agent.failure(error);
        } finally {
          this.work = undefined;
        }
        return true;
      });
      if (finished) return;
      source = "input";
    }
  }

  private async finish(reason: SessionProtocolIdleReason): Promise<void> {
    for (const input of this.agent.pending()) await this.agent.record(input);
    await this.agent.idle(reason);
  }

  private pendingInput(allowQueue: boolean): NonNullable<AgentRunOptions["pendingInput"]> {
    const select = () => {
      if (this.stopped) return [];
      const messages = this.agent.pending();
      const selected = messages.filter((m) => m.mode !== "queue");
      if (allowQueue && !selected.some((m) => m.mode === "steer")) {
        const queued = messages.find((m) => m.mode === "queue");
        if (queued) selected.push(queued);
      }
      return selected;
    };
    return {
      peek: () =>
        select().map((input) => ({
          historyEntryId: input.id,
          text: pendingUserText(input),
          record: input.mode === "record",
        })),
      reserve: (expected) =>
        this.admit(async () => {
          const selected = select();
          if (
            selected.length !== expected.length ||
            selected.some(({ id }, index) => id !== expected[index]!.historyEntryId)
          )
            return false;
          allowQueue = false;
          for (const { id } of selected) this.applying.add(id);
          return true;
        }),
    };
  }
}

export function formatErrorDiagnostic(error: unknown): string {
  const messages: string[] = [];
  const seen = new Set<unknown>();
  while (error !== undefined && !seen.has(error)) {
    seen.add(error);
    const message = error instanceof Error ? error.message : String(error);
    if (message !== messages.at(-1)) messages.push(message);
    error = error instanceof Error ? error.cause : undefined;
  }
  return messages.join(": ");
}

function idleReason(result: AgentTurnResult): SessionProtocolIdleReason {
  if (result.blocked)
    return {
      status: "blocked",
      message: result.blocked.message,
      details: { kind: "autoCompactionFailed" },
    };
  if (result.limitReached)
    return {
      status: "failed",
      message: result.limitReached.message,
      details: { kind: "modelSubturnLimit" },
    };
  const message = result.finalMessage;
  if (result.aborted || message?.stopReason === "aborted") return { status: "interrupted" };
  if (result.skipped) return { status: "completed" };
  if (!message || message.stopReason === "pending" || message.stopReason === "deferred") {
    throw new Error("agent stopped without a final assistant message");
  }
  if (message.stopReason === "error") {
    return {
      status: "failed",
      message: message.errorMessage ?? "model request failed",
      details: { kind: "providerError", stopReason: message.stopReason },
    };
  }
  return { status: "completed" };
}
