import React, { useEffect, useRef, useState } from "react";
import { Plus, X } from "lucide-react";
import { CHECK_AISLE } from "./MealPlan.jsx";

/* The shopping list on the wall (30 Dec 2026): spot that the milk is gone,
   tap Milk. The everyday things are one tap; anything else is typed. The
   server picks the store and aisle, as it does everywhere else.

   Ticking here takes something off the list, and it stays on screen, crossed
   out, until this closes - so a wrong tap is one more tap to put right.
   Stores, clearing and "Check you have" stay on the Meals & Shopping page. */

const EVERYDAY = ["Milk", "Bread", "Eggs", "Butter", "Cheese", "Bananas", "Cereal", "Coffee", "Toilet paper", "Dishwasher tablets"];
const same = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();
export const toBuy = (items) => (items || []).filter((i) => !i.checked && i.aisle !== CHECK_AISLE);

export default function WallShopping({ api, items, onChange, onClose }) {
  const [name, setName] = useState("");
  const [message, setMessage] = useState(null);      // { text, bad }
  const [ticked, setTicked] = useState([]);          // ids ticked since this opened

  /* Closes a minute after the last touch or key, so the wall comes back to
     the family's day. */
  useEffect(() => {
    let t;
    const again = () => { clearTimeout(t); t = setTimeout(onClose, 60000); };
    const on = ["pointerdown", "keydown", "input"];
    again();
    on.forEach((e) => window.addEventListener(e, again));
    return () => { clearTimeout(t); on.forEach((e) => window.removeEventListener(e, again)); };
  }, []);

  /* One at a time, in order: people tap milk, bread, eggs faster than the
     server answers, and none of them may be lost. */
  const queue = useRef(Promise.resolve());
  const run = (fn) => {
    const job = queue.current.then(async () => {
      try { await fn(); return true; }
      catch (e) { setMessage({ text: `That didn't save. ${e.message}`, bad: true }); return false; }
      finally { await onChange().catch(() => {}); }
    });
    queue.current = job;
    return job;
  };
  const add = (what) => run(async () => {
    const r = await api("/api/shopping", { method: "POST", body: JSON.stringify({ name: what }) });
    setMessage({ text: r.already ? `${r.name} is already on the list.` : `Added ${r.name}.` });
  });
  const submit = async (e) => {
    e.preventDefault();
    const what = name.trim();
    if (!what) return;
    setName("");
    if (!(await add(what))) setName((now) => now || what);      // not saved: give it back
  };
  const tick = (i) => run(async () => {
    await api(`/api/shopping/${i.id}`, { method: "PATCH", body: JSON.stringify({ checked: !i.checked }) });
    setTicked((l) => (l.includes(i.id) ? l : [...l, i.id]));
  });

  const list = toBuy(items);
  const shown = (items || []).filter((i) => i.aisle !== CHECK_AISLE && (!i.checked || ticked.includes(i.id)))
    .sort((a, b) => (a.store || "~").localeCompare(b.store || "~") || a.id - b.id);

  return (
    <div className="wall-shop" role="dialog" aria-modal="true" aria-label="Shopping list">
      <header>
        <h2>Shopping list</h2>
        <span>{list.length ? `${list.length} to buy` : "Nothing to buy"}</span>
        <button type="button" className="wall-exit" onClick={onClose} aria-label="Close the shopping list"><X size={24} aria-hidden="true" /></button>
      </header>
      <form onSubmit={submit}>
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Type something we need" aria-label="Item to add"
          maxLength={120} autoComplete="off" enterKeyHint="done" />
        <button type="submit" disabled={!name.trim()}>Add</button>
      </form>
      <div className="wall-shop-quick">
        {EVERYDAY.filter((n) => !list.some((i) => same(i.name, n))).map((n) => (
          <button key={n} type="button" onClick={() => add(n)}><Plus size={20} aria-hidden="true" /> {n}</button>
        ))}
      </div>
      <p className={`wall-shop-said${message?.bad ? " is-bad" : ""}`} role="status">{message?.text || ""}</p>
      <div className="wall-shop-list">
        {shown.map((i) => (
          <button key={i.id} type="button" className={i.checked ? "is-got" : ""} onClick={() => tick(i)} aria-pressed={i.checked}>
            <i aria-hidden="true" />
            <span><strong>{i.name}</strong>{(i.quantity || i.store) && <small>{[i.quantity, i.store].filter(Boolean).join(" · ")}</small>}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
