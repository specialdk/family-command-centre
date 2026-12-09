/* What the signed-in person calls their assistant - Danielle's is Betsy.
   Set by App on every render from the signed-in person, read anywhere the
   screen names the assistant, so no component needs it passed down. */
let current = "Jade";
export const setAssistant = (name) => { current = (name && String(name).trim()) || "Jade"; };
export const aName = () => current;

/* OpenAI's realtime voices. Their documentation doesn't describe how any of
   them sound, so the only way to choose is to try one in a conversation. */
export const VOICES = ["marin", "cedar", "alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse"];
