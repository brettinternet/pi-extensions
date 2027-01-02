import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

/**
 * Sends wake messages and reports them as pending until the turn that handles
 * them settles, so busy never drops between a send and its turn.
 */
export function createWakeSender(
  pi: ExtensionAPI,
  options: {
    readonly customType: string;
    readonly getContext: () => ExtensionContext | undefined;
    readonly onChange: () => void;
  }
) {
  const { customType, getContext, onChange } = options;
  // Sent while idle: Pi starts a run for each, after settling if it is mid-settle.
  let starting = 0;
  // Queued into the current run or being handled by it. That run's settlement
  // ends it either way, since Pi can drop queued messages without an event.
  let inRun = false;

  // Messages queued into an active run never fire before_agent_start.
  pi.on("message_start", ({ message }) => {
    if (message.role !== "custom" || message.customType !== customType) return;
    starting = Math.max(0, starting - 1);
    inRun = true;
  });
  pi.on("agent_settled", () => {
    inRun = false;
    onChange();
  });

  return {
    isPending: () => starting > 0 || inRun,
    reset() {
      starting = 0;
      inRun = false;
      onChange();
    },
    send(content: string, details?: unknown) {
      const previous = { inRun, starting };
      const ctx = getContext();
      if (ctx?.isIdle() ?? true) starting += 1;
      else inRun = true;
      onChange();
      try {
        pi.sendMessage(
          { content, customType, details, display: true },
          { deliverAs: "followUp", triggerTurn: true }
        );
      } catch (error) {
        ({ inRun, starting } = previous);
        onChange();
        ctx?.ui.notify(
          `could not send ${customType} wake: ${error instanceof Error ? error.message : String(error)}`,
          "error"
        );
      }
    },
  };
}
