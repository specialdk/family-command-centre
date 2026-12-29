import React, { useEffect, useState } from "react";
import { addPasskey, canPasskey, hasLocalPasskey, passkeyError, passkeySignIn } from "./passkey.js";

/* Who is holding this device. The family password got them into the app;
   this says which of the family they are, and the server takes it from
   here - Jade's conversations and private ideas are each person's own.
   The first time someone signs in they choose their PIN. */
export default function SignIn({ api, onDone, onPanel, onLeave }) {
  const [people, setPeople] = useState(null);
  const [who, setWho] = useState(null);
  const [pin, setPin] = useState("");
  const [again, setAgain] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [offer, setOffer] = useState(null);   // signed in by PIN: offer Face ID on this device

  const withFace = async () => {
    setMessage(""); setBusy(true);
    try { onDone(await passkeySignIn(api)); }
    catch (e) { setMessage(passkeyError(e)); }
    finally { setBusy(false); }
  };
  const setUpFace = async () => {
    setMessage(""); setBusy(true);
    try { await addPasskey(api); onDone(offer); }
    catch (e) { setMessage(passkeyError(e)); }
    finally { setBusy(false); }
  };

  useEffect(() => {
    api("/api/people").then(setPeople).catch((e) => setMessage(e.message));
  }, []);

  const asPanel = async () => {
    setMessage(""); setBusy(true);
    try { await api("/api/panel-sign-in", { method: "POST" }); await onPanel(); }
    catch (e) { setMessage(e.message); setBusy(false); }
  };

  const choosing = who && !who.hasPin;

  const submit = async (e) => {
    e.preventDefault();
    setMessage("");
    if (!/^\d{4,8}$/.test(pin)) return setMessage("A PIN is 4 to 8 numbers.");
    if (choosing && pin !== again) return setMessage("The two PINs don't match.");
    setBusy(true);
    try {
      const r = await api("/api/sign-in", { method: "POST", body: JSON.stringify({ memberId: who.id, pin }) });
      if (canPasskey && !hasLocalPasskey()) { setOffer(r.memberId); setPin(""); setAgain(""); }
      else onDone(r.memberId);
    } catch (err) {
      setMessage(err.message);
      setPin(""); setAgain("");
    } finally { setBusy(false); }
  };

  const pinBox = (value, set, label, focus) => (
    <label>
      {label}
      <input
        type="password" inputMode="numeric" autoComplete="off" pattern="[0-9]*" maxLength={8}
        value={value} onChange={(e) => set(e.target.value.replace(/\D/g, ""))} autoFocus={focus}
      />
    </label>
  );

  if (offer) {
    return (
      <main className="login-page">
        <div className="login-card">
          <span>🙂</span>
          <h1>Face ID or fingerprint next time?</h1>
          <p>Sign in on this device with Face ID or your fingerprint instead of the PIN. The key stays on this device.</p>
          <button type="button" onClick={setUpFace} disabled={busy}>{busy ? "Setting up…" : "Set it up"}</button>
          {message && <div className="alert">{message}</div>}
          <button type="button" className="chip-button" style={{ marginTop: 14, background: "none", color: "var(--muted)" }}
            onClick={() => onDone(offer)}>Not now</button>
        </div>
      </main>
    );
  }

  return (
    <main className="login-page">
      {!who ? (
        <div className="login-card">
          <span>👋</span>
          <h1>Who's this?</h1>
          {/* Only where this device already has a passkey - otherwise the
              phone has nothing to offer and the button just fails. */}
          {canPasskey && hasLocalPasskey() && (
            <button type="button" onClick={withFace} disabled={busy} style={{ marginBottom: 12 }}>
              {busy ? "Checking…" : "Sign in with Face ID or fingerprint"}
            </button>
          )}
          <p>{canPasskey && hasLocalPasskey() ? "Or pick your name and use your PIN" : "Pick your name"}</p>
          <div style={{ display: "grid", gap: 8, marginTop: 6 }}>
            {(people || []).map((m) => (
              <button key={m.id} type="button" onClick={() => { setWho(m); setMessage(""); }}>{m.name}</button>
            ))}
            {people === null && !message && <p>Loading…</p>}
          </div>
          {onPanel && people && (<>
            <p style={{ marginTop: 18 }}>Or, for a shared screen on the wall</p>
            <button type="button" onClick={asPanel} disabled={busy}>Family panel</button>
          </>)}
          {message && <div className="alert">{message}</div>}
          {onLeave && (
            <button type="button" className="chip-button" style={{ marginTop: 14, background: "none", color: "var(--muted)" }} onClick={onLeave}>
              Sign out of the app
            </button>
          )}
        </div>
      ) : (
        <form className="login-card" onSubmit={submit}>
          <span>🔒</span>
          <h1>{who.name}</h1>
          <p>{choosing ? "Choose a PIN - 4 to 8 numbers. You'll use it to sign in on any device." : "Enter your PIN"}</p>
          {pinBox(pin, setPin, choosing ? "New PIN" : "PIN", true)}
          {choosing && pinBox(again, setAgain, "Same PIN again", false)}
          <button type="submit" disabled={busy}>{busy ? "Checking…" : choosing ? "Save and sign in" : "Sign in"}</button>
          {message && <div className="alert">{message}</div>}
          <button type="button" className="chip-button" style={{ marginTop: 14, background: "none", color: "var(--muted)" }}
            onClick={() => { setWho(null); setPin(""); setAgain(""); setMessage(""); }}>
            Not {who.name}?
          </button>
        </form>
      )}
    </main>
  );
}

/* Settings: this person's passkeys, one per device. */
export function PasskeysCard({ api }) {
  const [keys, setKeys] = useState(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const load = () => api("/api/passkeys").then(setKeys).catch((e) => setMessage(e.message));
  useEffect(() => { load(); }, []);

  const add = async () => {
    setMessage(""); setBusy(true);
    try { const r = await addPasskey(api); setMessage(`Added for this ${r.label || "device"}.`); await load(); }
    catch (e) { setMessage(passkeyError(e)); }
    finally { setBusy(false); }
  };
  const remove = async (k) => {
    if (!window.confirm(`Remove the passkey for ${k.label || "this device"}? That device will need your PIN next time.`)) return;
    await api(`/api/passkeys/${k.id}`, { method: "DELETE" }).catch((e) => setMessage(e.message));
    await load();
  };
  const when = (v) => v ? new Date(v).toLocaleDateString("en-AU", { day: "numeric", month: "short" }) : "never";

  return (
    <section className="agenda-card">
      <div className="section-title"><h2>Face ID / fingerprint sign-in</h2></div>
      <p style={{ margin: "8px 0 0", color: "var(--muted)", fontSize: 14 }}>
        One passkey per device. The key stays on the device; your PIN still works as a backup.
      </p>
      <div style={{ display: "grid", gap: 6, marginTop: 10 }}>
        {(keys || []).map((k) => (
          <div key={k.id} style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <strong style={{ flex: 1 }}>{k.label || "Device"}</strong>
            <small style={{ color: "var(--muted)" }}>last used {when(k.lastUsedAt)}</small>
            <button type="button" className="chip-button" onClick={() => remove(k)}>Remove</button>
          </div>
        ))}
        {keys && !keys.length && <p style={{ margin: 0 }}>None yet.</p>}
      </div>
      {canPasskey
        ? <button type="button" className="chip-button" style={{ marginTop: 10 }} onClick={add} disabled={busy}>
            {busy ? "Setting up…" : "Add this device"}
          </button>
        : <p className="sheet-note" style={{ marginTop: 8 }}>This browser can't use passkeys.</p>}
      {message && <p className="sheet-note" style={{ marginTop: 6 }}>{message}</p>}
    </section>
  );
}
