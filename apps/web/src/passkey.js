/* Face ID / fingerprint sign-in. The phone holds the key; the server only
   ever sees a signature. See apps/server/src/passkeys.js. */
import { browserSupportsWebAuthn, startAuthentication, startRegistration } from "@simplewebauthn/browser";

const FLAG = "fcc.passkey";   // this device has a passkey for someone here

export const canPasskey = (() => { try { return browserSupportsWebAuthn(); } catch { return false; } })();
export const hasLocalPasskey = () => { try { return localStorage.getItem(FLAG) === "1"; } catch { return false; } };
const mark = () => { try { localStorage.setItem(FLAG, "1"); } catch { /* fine */ } };

/* The phone offers whichever passkey it holds for this app - no name to pick. */
export async function passkeySignIn(api) {
  const optionsJSON = await api("/api/passkey/login/options", { method: "POST", body: "{}" });
  const response = await startAuthentication({ optionsJSON });
  const r = await api("/api/passkey/login/verify", { method: "POST", body: JSON.stringify({ response }) });
  mark();
  return r.memberId;
}

/* For the person already signed in. */
export async function addPasskey(api) {
  const optionsJSON = await api("/api/passkey/register/options", { method: "POST", body: "{}" });
  const response = await startRegistration({ optionsJSON });
  const r = await api("/api/passkey/register/verify", { method: "POST", body: JSON.stringify({ response }) });
  mark();
  return r;
}

/* What the browser's errors mean to a person. */
export const passkeyError = (e) =>
  e?.name === "NotAllowedError" ? "Cancelled, or it timed out."
  : e?.name === "InvalidStateError" ? "This device already has a passkey for you."
  : e?.message || "That didn't work.";
