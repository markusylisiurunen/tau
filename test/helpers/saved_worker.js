// Standalone supervisors read conversations from the memory store. Reopen with the
// configuration captured at spawn and the execution that actually reached idle.
export function savedWorker(events, id) {
  const { config } = events.find(
    (event) => event.type === "subagent_spawned" && event.state.id === id,
  );
  const { state, reason } = events.findLast(
    (event) => event.type === "subagent_finished" && event.state.id === id,
  );
  const { revision, startedAt, finishedAt, interruptRequested } = state.run;
  return {
    ...config,
    id,
    parentId: state.parentId,
    depth: state.depth,
    title: state.title,
    createdAt: state.createdAt,
    execution: { revision, startedAt, finishedAt, interruptRequested },
    lifecycle: "idle",
    idleReason: reason,
    usage: state.usage,
    costTotal: state.costTotal,
    pendingUserMessages: { revision: 0, messages: [] },
    ...(state.externalSessionId && { externalSessionId: state.externalSessionId }),
  };
}
