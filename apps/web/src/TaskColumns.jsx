import React, { useState } from "react";
import { personKey } from "./person.js";
import "./task-columns.css";

/* The Tasks page on a computer (30 Dec 2026): a board, one column per urgency.
   The page itself stays still - the summary and the column headings are always
   in view, and each column scrolls by itself. A column with nothing in it goes
   narrow and gives its room to the others.

   Tasks.jsx works out who and what is showing; this only lays it out. Phones
   and narrow windows keep the single list in Tasks.jsx. */

const PLANS_SHOWN = 2;
const day = (d) => new Intl.DateTimeFormat("en-AU", { weekday: "short", day: "numeric", month: "short" }).format(new Date(d));

function Plans({ plans, onOpenPlan }) {
  const [all, setAll] = useState(false);
  const shown = all ? plans : plans.slice(0, PLANS_SHOWN);
  return (<>
    {shown.map((l) => (
      <button key={l.key} type="button" className="tc-plan" onClick={() => onOpenPlan?.(l.key)}>
        <strong>Plan: {l.title}</strong>
        <span>{l.when ? `${day(l.when)} · ` : ""}{l.done} of {l.total} done{l.due > 0 && <em> · {l.due} need{l.due === 1 ? "s" : ""} attention</em>}</span>
      </button>
    ))}
    {plans.length > PLANS_SHOWN && (
      <button type="button" className="tc-link" onClick={() => setAll(!all)}>{all ? "Fewer plans" : `${plans.length - PLANS_SHOWN} more`}</button>
    )}
  </>);
}

function Card({ t, done, late, everyone, when, onOpen, onToggle }) {
  const who = t.member?.name || "Unallocated";
  return (
    <li className="fc-item tc-card" data-person={personKey(t.member)} data-kind="task">
      <button type="button" className={`tc-tick${done ? " is-done" : ""}`} onClick={() => onToggle(t)} title={done ? "Reopen" : "Tick off"}
        aria-label={done ? `Reopen ${t.title}` : `Tick off ${t.title}`}><i aria-hidden="true">{done ? "✓" : ""}</i></button>
      <button type="button" className="tc-open" onClick={() => onOpen(t)}>
        <strong className={done ? "is-done" : ""}>{t.title}{t.needsHelp && <span title="Asked for help"> 🙋</span>}</strong>
        <small className={late ? "is-late" : ""}>{[!everyone && !t.memberId ? "Unallocated" : null, when].filter(Boolean).join(" · ") || "Not scheduled"}</small>
      </button>
      {everyone && <span className="tc-who" title={who}>{t.member ? (t.member.initials || who[0]) : "–"}</span>}
    </li>
  );
}

export default function TaskColumns({ columns, people, pickedId, onPick, doneCount, showDone, onShowDone,
                                      everyone, viewerNoPhone, plans, onOpenPlan, onAdd, onOpen, onToggle }) {
  const total = columns.reduce((n, c) => n + (c.key === "done" ? 0 : c.items.length), 0);
  return (
    <div className="tc-page">
      <section className="tc-summary" aria-label="Summary">
        <h2>{everyone ? "Where everyone is at" : "Where you're at"}</h2>
        <div className="tc-counts">
          {!everyone && columns.filter((c) => c.key !== "done").map((c) => (
            <span key={c.key} className={c.key === "overdue" && c.items.length ? "is-late" : ""}><b>{c.items.length}</b> {c.label.toLowerCase()}</span>
          ))}
          <button type="button" className="tc-done" aria-pressed={showDone} onClick={onShowDone} disabled={!doneCount && !showDone}>
            <b>{doneCount}</b> done this week{doneCount > 0 && <u>{showDone ? "Hide" : "Show"}</u>}
          </button>
          {viewerNoPhone && <span className="is-late" title="No phone set up for reminders - they won't get any">📵 no phone</span>}
        </div>
        <Plans plans={plans} onOpenPlan={onOpenPlan} />
        <button type="button" className="calendar-add-item" onClick={onAdd}>+ Add task</button>
        {everyone && (
          <div className="tc-people">
            {people.map((p) => (
              <button key={p.id ?? "none"} type="button" className="tc-person" data-person={personKey(p)} aria-pressed={pickedId === p.id}
                onClick={() => onPick(p.id)} title={pickedId === p.id ? "Show everyone" : `Show only ${p.name}`}>
                <span className="tc-who" aria-hidden="true">{p.initials || p.name[0]}</span>
                <span>
                  <strong>{p.name}{p.help && <span title="Has asked for help"> 🙋</span>}{p.noPhone && <span title="No phone set up for reminders - they won't get any"> 📵</span>}</strong>
                  <small className={p.late ? "is-late" : ""}>{p.words}</small>
                </span>
              </button>
            ))}
          </div>
        )}
      </section>

      <div className="tc-board">
        {columns.map((c) => (
          <section key={c.key} className={`tc-col${c.items.length ? "" : " is-empty"}${c.key === "overdue" && c.items.length ? " is-late" : ""}`} aria-label={c.label}>
            <header><h3>{c.label}</h3><span>{c.items.length}</span></header>
            {c.items.length
              ? <ul>{c.items.map((t) => <Card key={t.id} t={t} done={c.key === "done"} late={c.key === "overdue"} everyone={everyone} when={c.when(t)} onOpen={onOpen} onToggle={onToggle} />)}</ul>
              : <p>{c.key === "overdue" && !total ? "All clear" : "Nothing"}</p>}
          </section>
        ))}
      </div>
    </div>
  );
}
