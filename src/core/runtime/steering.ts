import { formatTauUserText } from "../utils/user_text.js";

const STEERING_GUIDANCE =
  "The user sent this while you were working. Treat it as steering for the current task. Take it into account right away, and change course if it changes what the user wants.";

export function formatSteeringUserMessage(text: string): string {
  return formatTauUserText({ text, hiddenSystemMessages: [STEERING_GUIDANCE] });
}
