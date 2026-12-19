import { getTauUserDisplayText as displayText } from "../core/utils/user_text.js";

// The SDK ships without core declarations, so its public type must stand alone.
export const getTauUserDisplayText: (text: string) => string = displayText;
