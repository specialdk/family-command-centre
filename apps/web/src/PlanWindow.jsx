import React, { useEffect, useMemo, useState } from "react";
import "./plan-window.css";

/* The planning window (15 Dec 2026).

   A plan has three levels and no more:
     1. the plan itself - a gold-framed event, or an idea with no date yet
     2. its tasks       - what the calendar shows when the event is clicked
     3. sub-tasks       - the steps under a task; only seen here
   Any task or sub-task can carry notes.

   `which` is { eventId } or { ideaId }. Everything is saved as it changes. */

const dayInput = (d) => {
  if (!d) return "";
  const x = new Date(d);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`;
};
const nineOn = (s) => (s ? new Date(`${s}T09:00`).toISOString() : null);
/* Sizes a text box to its content. */
const grow = (el) => { if (el) { el.style.height = "auto"; el.style.height = `${el.scrollHeight}px`; } };
const fmtDay = (d) => new Intl.DateTimeFormat("en-AU", { weekday: "long", day: "numeric", month: "long" }).format(new Date(d));
const fmtTime = (d) => new Intl.DateTimeFormat("en-AU", { hour: "numeric", minute: "2-digit" }).format(new Date(d));

export default function PlanWindow({ api, which, members, viewer, onClose, onChanged, onScheduled }) {
  const [plan, setPlan] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [newTask, setNewTask] = useState("");
  const [openNotes, setOpenNotes] = useState({});
  const [addingSub, setAddingSub] = useState(null);
  const [subText, setSubText] = useState("");
  const [when, setWhen] = useState({ date: "", time: "" });

  const query = which.eventId ? `event=${which.eventId}` : `idea=${which.ideaId}`;
  const load = async () => {
    try { setPlan(await api(`/api/plans/outline?${query}`)); setError(""); }
    catch (e) { setError(e.message); }
  };
  useEffect(() => { load(); }, [query]);

  const run = async (fn) => {
    setBusy(true);
    try { await fn(); await load(); onChanged?.(); setError(""); }
    catch (e) { setError(e.message); }
    finally { setBusy(false); }
  };
  const patch = (id, body) => api(`/api/tasks/${id}`, { method: "PATCH", body: JSON.stringify({ ...body, actorId: viewer?.id }) });
  const add = (body) => api("/api/tasks", { method: "POST", body: JSON.stringify({ ...body, actorId: viewer?.id }) });
  const remove = (id) => api(`/api/tasks/${id}`, { method: "DELETE", body: JSON.stringify({ actorId: viewer?.id }) });
  const isParent = viewer?.role === "PARENT";

  const tasks = plan?.tasks || [];
  const counts = useMemo(() => {
    let done = 0, total = 0;
    for (const t of tasks) {
      total++; if (t.status === "DONE") done++;
      for (const c of t.children) { total++; if (c.status === "DONE") done++; }
    }
    return { done, total };
  }, [tasks]);

  const link = which.eventId ? { eventId: which.eventId } : { ideaId: which.ideaId };

  const addTask = () => {
    const title = newTask.trim();
    if (!title) return;
    setNewTask("");
    run(() => add({ title, ...link, position: tasks.length }));
  };
  const addSub = (parent) => {
    const title = subText.trim();
    if (!title) return;
    setSubText("");
    run(() => add({ title, parentId: parent.id, position: parent.children.length }));
  };
  /* Up/down: renumber the list in its new order so positions stay tidy. */
  const move = (list, i, dir) => {
    const j = i + dir;
    if (j < 0 || j >= list.length) return;
    const order = list.slice();
    [order[i], order[j]] = [order[j], order[i]];
    run(() => Promise.all(order.map((t, k) => (t.position === k ? null : patch(t.id, { position: k }))).filter(Boolean)));
  };
  const toggle = (t) => run(() => patch(t.id, { status: t.status === "DONE" ? "OPEN" : "DONE" }));
  const rename = (t, title) => { if (title.trim() && title.trim() !== t.title) run(() => patch(t.id, { title: title.trim() })); };
  const saveNotes = (t, notes) => { if ((notes || "") !== (t.notes || "")) run(() => patch(t.id, { notes })); };
  const del = (t) => {
    const n = t.children?.length || 0;
    if (!window.confirm(`Delete "${t.title}"${n ? ` and its ${n} sub-task${n === 1 ? "" : "s"}` : ""}?`)) return;
    run(() => remove(t.id));
  };
  const schedule = () => run(async () => {
    const r = await api("/api/plans/schedule", { method: "POST", body: JSON.stringify({ ideaId: which.ideaId, date: when.date, time: when.time || null }) });
    onScheduled?.(r.eventId);
  });

  const Who = ({ t }) => (
    <select className="pw-who" value={t.memberId || ""} disabled={busy}
            onChange={(e) => run(() => patch(t.id, { memberId: e.target.value ? Number(e.target.value) : null }))}
            title="Who does it">
      <option value="">Anyone</option>
      {members.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
    </select>
  );

  const Row = ({ t, list, i, level }) => {
    const [title, setTitle] = useState(t.title);
    const [notes, setNotes] = useState(t.notes || "");
    useEffect(() => { setTitle(t.title); setNotes(t.notes || ""); }, [t.title, t.notes]);
    const notesOpen = openNotes[t.id];
    return (
      <div className={`pw-row pw-level-${level} ${t.status === "DONE" ? "is-done" : ""}`}>
        <div className="pw-line">
          <button type="button" className="pw-check" onClick={() => toggle(t)} disabled={busy}
                  aria-label={t.status === "DONE" ? "Mark not done" : "Mark done"}>{t.status === "DONE" ? "✓" : ""}</button>
          {/* A text box that grows: long titles wrap onto more lines rather
              than being cut off. Enter saves rather than adding a new line. */}
          <textarea className="pw-title" rows={1} value={title} ref={grow}
                    onChange={(e) => { setTitle(e.target.value); grow(e.target); }}
                    onBlur={() => rename(t, title)}
                    onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); e.currentTarget.blur(); } }} />
          <Who t={t} />
          {level === 2 && (
            <input type="date" className="pw-date" value={dayInput(t.dueAt)} title="Done by"
                   onChange={(e) => run(() => patch(t.id, { dueAt: nineOn(e.target.value) }))} />
          )}
          <span className="pw-tools">
            <button type="button" className={`pw-tool ${t.notes ? "has" : ""}`} title="Notes"
                    onClick={() => setOpenNotes((o) => ({ ...o, [t.id]: !o[t.id] }))}>Notes</button>
            {level === 2 && (
              <button type="button" className="pw-tool" title="Add a step under this task"
                      onClick={() => { setAddingSub(addingSub === t.id ? null : t.id); setSubText(""); }}>+ Step</button>
            )}
            <button type="button" className="pw-tool" title="Move up" disabled={i === 0 || busy} onClick={() => move(list, i, -1)}>↑</button>
            <button type="button" className="pw-tool" title="Move down" disabled={i === list.length - 1 || busy} onClick={() => move(list, i, 1)}>↓</button>
            {isParent && <button type="button" className="pw-tool pw-del" title="Delete" onClick={() => del(t)}>✕</button>}
          </span>
        </div>
        {notesOpen && (
          <textarea className="pw-notes" rows={3} value={notes} placeholder="Notes…"
                    onChange={(e) => setNotes(e.target.value)} onBlur={() => saveNotes(t, notes)} />
        )}
        {!notesOpen && t.notes && <p className="pw-note-peek" onClick={() => setOpenNotes((o) => ({ ...o, [t.id]: true }))}>{t.notes}</p>}
      </div>
    );
  };

  return (
    <div className="modal-backdrop pw-backdrop" onClick={onClose}>
      <section className="pw-sheet" role="dialog" aria-label="Planning window" onClick={(e) => e.stopPropagation()}>
        <header className="pw-head">
          <div>
            <p className="pw-kicker">Plan</p>
            <h2>{plan?.owner.title || "…"}</h2>
            {plan && (
              <p className="pw-meta">
                {plan.owner.kind === "event"
                  ? `${fmtDay(plan.owner.startsAt)}${plan.owner.allDay ? "" : ` · ${fmtTime(plan.owner.startsAt)}`}${plan.owner.member ? ` · ${plan.owner.member.name}` : " · Family"}`
                  : "No date yet · in Workspaces"}
                {counts.total ? ` · ${counts.done} of ${counts.total} done` : ""}
              </p>
            )}
          </div>
          <button type="button" className="pw-close" onClick={onClose} aria-label="Close">✕</button>
        </header>

        {counts.total > 0 && (
          <div className="pw-progress"><span style={{ width: `${Math.round((counts.done / counts.total) * 100)}%` }} /></div>
        )}
        {plan?.owner.notes && <p className="pw-plan-notes">{plan.owner.notes}</p>}
        {error && <p className="pw-error">{error}</p>}

        <div className="pw-list">
          {tasks.map((t, i) => (
            <div key={t.id} className="pw-group">
              <Row t={t} list={tasks} i={i} level={2} />
              {t.children.map((c, j) => <Row key={c.id} t={c} list={t.children} i={j} level={3} />)}
              {addingSub === t.id && (
                <div className="pw-add pw-add-sub">
                  <input autoFocus value={subText} placeholder={`A step under "${t.title}"`}
                         onChange={(e) => setSubText(e.target.value)} onKeyDown={(e) => e.key === "Enter" && addSub(t)} />
                  <button type="button" onClick={() => addSub(t)} disabled={busy || !subText.trim()}>Add</button>
                </div>
              )}
            </div>
          ))}
          {plan && !tasks.length && <p className="pw-empty">No tasks yet. Add the first one below.</p>}
        </div>

        <div className="pw-add">
          <input value={newTask} placeholder="Add a task…" onChange={(e) => setNewTask(e.target.value)}
                 onKeyDown={(e) => e.key === "Enter" && addTask()} />
          <button type="button" onClick={addTask} disabled={busy || !newTask.trim()}>Add task</button>
        </div>

        {plan?.owner.kind === "idea" && (
          <div className="pw-schedule">
            <strong>Put it on the calendar</strong>
            <input type="date" value={when.date} onChange={(e) => setWhen((w) => ({ ...w, date: e.target.value }))} />
            <input type="time" value={when.time} onChange={(e) => setWhen((w) => ({ ...w, time: e.target.value }))} title="Leave empty for all day" />
            <button type="button" onClick={schedule} disabled={busy || !when.date}>Schedule</button>
          </div>
        )}
      </section>
    </div>
  );
}
