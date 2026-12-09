/* What the signed-in person calls their assistant - Danielle's is Betsy.
   Set by App on every render from the signed-in person, read anywhere the
   screen names the assistant, so no component needs it passed down. */
import { setSpeechStyle } from "./voice.js";

let current = "Jade";
/* OpenAI does not label its voices; these are the ones that sound male.
   Used only to choose the phone's own voice when the live conversation
   can't start, so the fallback sounds like the same assistant. */
const MALE = new Set(["ash", "ballad", "cedar", "echo", "verse"]);
export const setAssistant = (name, voice) => {
  current = (name && String(name).trim()) || "Jade";
  setSpeechStyle(MALE.has(String(voice || "").toLowerCase()));
};
export const aName = () => current;

/* OpenAI's realtime voices. Their documentation doesn't describe how any of
   them sound, so the only way to choose is to try one in a conversation. */
export const VOICES = ["marin", "cedar", "alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse"];
