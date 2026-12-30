export const decisionModel = "typesafe/jev-1.16";

export type Usage = { inputTokens: number; outputTokens: number; cost?: number | null };

export function totalUsage(calls: (Usage | undefined)[]) {
  let inputTokens = 0;
  let outputTokens = 0;
  let cost: number | undefined = 0;
  for (const usage of calls) {
    if (!usage) return {};
    inputTokens += usage.inputTokens;
    outputTokens += usage.outputTokens;
    cost = cost === undefined || usage.cost == null ? undefined : cost + usage.cost;
  }
  return { usage: { inputTokens, outputTokens, ...(cost !== undefined ? { cost } : {}) } };
}

const inferenceConcurrency = 8;

// Preserve input order for chapters and tied scores. On failure, cancel and drain sibling calls.
export async function mapInference<T, R>(
  items: Iterable<T>,
  signal: AbortSignal,
  run: (item: T, signal: AbortSignal) => Promise<R>,
): Promise<R[]> {
  const iterator = items[Symbol.iterator]();
  const failure = new AbortController();
  const active = AbortSignal.any([signal, failure.signal]);
  const results: R[] = [];
  let next = 0;
  async function worker() {
    try {
      while (!active.aborted) {
        const item = iterator.next();
        if (item.done) return;
        const index = next++;
        results[index] = await run(item.value, active);
      }
    } catch (error) {
      failure.abort(error);
    }
  }
  await Promise.all(Array.from({ length: inferenceConcurrency }, worker));
  active.throwIfAborted();
  return results;
}
