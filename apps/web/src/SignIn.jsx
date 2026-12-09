import React, { useEffect, useState } from "react";

/* Who is holding this device. The family password got them into the app;
   this says which of the family they are, and the server takes it from
   here - Jade's conversations and private ideas are each person's own.
   The first time someone signs in they choose their PIN. */
export default function SignIn({ api, onDone, onLeave }) {
  const [people, setPeople] = useState(null);
  const [who, setWho] = useState(null);
  const [pin, setPin] = useState("");
  const [again, setAgain] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api("/api/people").then(setPeople).catch((e) => setMessage(e.message));
  }, []);

  const choosing = who && !who.hasPin;

  const submit = async (e) => {
    e.preventDefault();
    setMessage("");
    if (!/^\d{4,8}$/.test(pin)) return setMessage("A PIN is 4 to 8 numbers.");
    if (choosing && pin !== again) return setMessage("The two PINs don't match.");
    setBusy(true);
    try {
      const r = await api("/api/sign-in", { method: "POST", body: JSON.stringify({ memberId: who.id, pin }) });
      onDone(r.memberId);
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

  return (
    <main className="login-page">
      {!who ? (
        <div className="login-card">
          <span>👋</span>
          <h1>Who's this?</h1>
          <p>Pick your name</p>
          <div style={{ display: "grid", gap: 8, marginTop: 6 }}>
            {(people || []).map((m) => (
              <button key={m.id} type="button" onClick={() => { setWho(m); setMessage(""); }}>{m.name}</button>
            ))}
            {people === null && !message && <p>Loading…</p>}
          </div>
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
