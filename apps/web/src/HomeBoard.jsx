import React, { useEffect, useMemo, useState } from "react";
import { UtensilsCrossed, Megaphone, ArrowLeft, Maximize2, ShoppingCart, X } from "lucide-react";
import { bucket, whenOf } from "./Tasks.jsx";
import { expandEvents } from "./rrule.js";
import { dayKey } from "./MealPlan.jsx";
import { personKey } from "./person.js";
import WallShopping, { toBuy } from "./WallShopping.jsx";
import "./home-board.css";

/* The desktop Home (from 23 Dec 2026): one glance, three columns.
     Today  |  Tasks  |  Dinner, family notice, coming up

   The same board has two versions:
     - personal (Just me): only this person's events and tasks. One ring for
       their day, and their own list to tick off.
     - family (Everyone, and the Wall view): the whole family's day, with a
       ring per person. Tapping a ring opens that person's list.

   App.jsx has already filtered `events` and `tasks` to the right scope, and
   `tasks` never includes plan items (they live in the planning window), so
   every count on this page agrees. The phone has its own Home
   (PhoneHome.jsx). */

const DAY = 86400000;
const fmt = (d, o) => new Intl.DateTimeFormat("en-AU", o).format(new Date(d));
const time = (d) => fmt(d, { hour: "numeric", minute: "2-digit" });
const startOfDay = (d) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; };
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const sameDay = (a, b) => startOfDay(a).getTime() === startOfDay(b).getTime();
const greeting = (h) => (h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening");
const FAMILY = { id: null, name: "Family", initials: "F" };

/* Re-draws every 20 seconds so the clock, "next" and "finished" stay right. */
function useNow() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 20000);
    return () => clearInterval(t);
  }, []);
  return now;
}

const inWords = (ms) => {
  const m = Math.max(1, Math.round(ms / 60000));
  if (m < 60) return `in ${m} minute${m === 1 ? "" : "s"}`;
  const h = Math.round(m / 60);
  return `in ${h} hour${h === 1 ? "" : "s"}`;
};

/* Goes where the page title sits on other screens. */
export function HomeHeading({ viewer, family }) {
  const now = useNow();
  return (
    <div className="hb-heading">
      <h1>{family ? "Family today" : `${greeting(now.getHours())}${viewer ? `, ${viewer.name}` : ""}`}</h1>
      <p>{fmt(now, { weekday: "long", day: "numeric", month: "long" })} · {time(now)}</p>
    </div>
  );
}

function Avatar({ m, size }) {
  return <span className={`hb-avatar${size ? ` ${size}` : ""}`} data-person={personKey(m)} title={m.name}>{m.initials || m.name[0]}</span>;
}

function Ring({ m, s, big, onClick }) {
  const r = 59, full = 2 * Math.PI * r;
  const share = s.total ? s.done / s.total : 0;
  const text = s.overdue ? `${s.overdue} overdue` : !s.total ? "Nothing due" : s.done === s.total ? "All done" : `${s.done} of ${s.total} done`;
  const tone = s.overdue ? "is-late" : s.total && s.done === s.total ? "is-good" : "";
  const inner = (<>
    <svg viewBox="0 0 140 140" aria-hidden="true">
      <circle className="hb-ring-track" cx="70" cy="70" r={r} />
      {share > 0 && <circle className="hb-ring-fill" cx="70" cy="70" r={r} strokeDasharray={`${full * share} ${full}`} transform="rotate(-90 70 70)" />}
      <text x="70" y="70" dy=".35em" textAnchor="middle">{m.initials || m.name[0]}</text>
    </svg>
    <span className="hb-ring-words">
      <strong>{m.name}{s.help ? " needs help" : ""}</strong>
      <small className={tone}>{text}</small>
    </span>
  </>);
  return onClick
    ? <button type="button" className="hb-ring" data-person={personKey(m)} onClick={onClick}>{inner}</button>
    : <div className={`hb-ring${big ? " is-big" : ""}`} data-person={personKey(m)}>{inner}</div>;
}

export default function HomeBoard({ api, version, viewer, members, tasks, chores, events, family, wall, notices, onRead,
                                     onHistory, onCompose, onOpenTask, toggleTask, toggleChore, go, onWall, shopping, onShopping }) {
  const now = useNow();
  const today = startOfDay(now);
  const tomorrow = addDays(today, 1);
  const weekEnd = addDays(today, 7);

  /* ---- events ---- */
  const occ = useMemo(() => expandEvents(events, today, weekEnd)
    .filter((e) => new Date(e.endsAt || e.startsAt) > today && new Date(e.startsAt) < weekEnd)
    .sort((a, b) => new Date(a.startsAt) - new Date(b.startsAt)), [events, +today]);
  const onToday = occ.filter((e) => new Date(e.startsAt) < tomorrow);
  /* Timed first, in order; all-day underneath. */
  const todays = [...onToday.filter((e) => !e.allDay), ...onToday.filter((e) => e.allDay)];
  const isPast = (e) => !e.allDay && new Date(e.endsAt || e.startsAt) <= now;
  const next = todays.find((e) => !e.allDay && new Date(e.startsAt) > now);
  const left = todays.filter((e) => !isPast(e)).length;
  /* Long days: drop what has finished first, then say how many more. */
  const MAX = 8;
  const fit = todays.length > MAX ? todays.filter((e) => !isPast(e)) : todays;
  const shown = fit.slice(0, MAX);

  const subOf = (e) => {
    const who = family ? (e.member?.name || "Everyone") : null;
    const state = isPast(e) ? null : e === next ? inWords(new Date(e.startsAt) - now)
      : !e.allDay && new Date(e.startsAt) <= now ? `on now, until ${time(e.endsAt)}` : null;
    return [who, state, e.location].filter(Boolean).join(" · ");
  };

  /* ---- tasks ---- */
  const isDue = (t) => t.status === "OPEN" && ["overdue", "today"].includes(bucket(t, now));
  const doneToday = (t) => t.status === "DONE" && t.completedAt && sameDay(t.completedAt, now);
  const score = (list) => {
    const due = list.filter(isDue), done = list.filter(doneToday).length;
    return { done, total: due.length + done, overdue: due.filter((t) => bucket(t, now) === "overdue").length,
             help: list.some((t) => t.status === "OPEN" && t.needsHelp) };
  };
  const listOf = (list) => [
    ...list.filter(isDue).sort((a, b) => new Date(whenOf(a) || 0) - new Date(whenOf(b) || 0)),
    ...list.filter(doneToday)
  ];
  const tasksOf = (m) => tasks.filter((t) => (m.id === null ? !t.memberId : t.memberId === m.id));
  const [openId, setOpenId] = useState(undefined);          // family version: whose list is open
  useEffect(() => { setOpenId(undefined); }, [family]);
  /* On the wall, someone's list closes a minute after the last touch, so the
     screen always comes back to the whole family. */
  useEffect(() => {
    if (!wall || openId === undefined) return undefined;
    let t;
    const again = () => { clearTimeout(t); t = setTimeout(() => setOpenId(undefined), 60000); };
    again();
    window.addEventListener("pointerdown", again);
    return () => { clearTimeout(t); window.removeEventListener("pointerdown", again); };
  }, [wall, openId]);
  const people = [...members, ...(tasks.some((t) => !t.memberId && (isDue(t) || doneToday(t))) ? [FAMILY] : [])];
  const opened = family && openId !== undefined ? people.find((m) => m.id === openId) : null;
  const mine = family ? (opened ? tasksOf(opened) : []) : tasks;
  const rows = listOf(mine);

  const row = (t) => {
    const done = t.status === "DONE", late = !done && bucket(t, now) === "overdue";
    const at = whenOf(t);
    const owner = !family && !t.memberId ? "Anyone" : null;
    const when = done ? "Done" : late ? `Overdue, due ${fmt(t.dueAt || at, { weekday: "short", day: "numeric", month: "short" })}`
      : t.scheduledFor ? time(t.scheduledFor) : "Due today";
    return (
      <div key={t.id} className={`hb-task${done ? " is-ticked" : ""}`} data-person={personKey(t.member)}>
        <button type="button" className="hb-check" onClick={() => toggleTask(t)} aria-label={done ? `Mark ${t.title} not done` : `Tick off ${t.title}`} />
        <button type="button" className="hb-task-open" onClick={() => onOpenTask(t)}>
          <strong>{t.title}</strong>
          <small className={late ? "is-late" : ""}>{[when, owner, t.needsHelp && !done ? "Needs help" : null].filter(Boolean).join(" · ")}</small>
        </button>
      </div>
    );
  };
  const routines = chores.filter((c) => !c.completed && (!opened || c.memberId === opened.id));

  /* ---- coming up: the next few things after today, tasks included ---- */
  const later = [
    ...occ.filter((e) => new Date(e.startsAt) >= tomorrow)
      .map((e) => ({ k: `e${e.id}${e.startsAt}`, at: e.startsAt, clock: !e.allDay, title: e.title, member: e.member, to: "calendar" })),
    ...tasks.filter((t) => t.status === "OPEN" && bucket(t, now) === "week" && whenOf(t))
      .map((t) => ({ k: `t${t.id}`, at: whenOf(t), clock: Boolean(t.scheduledFor), title: t.title, member: t.member, task: t }))
  ].filter((x) => new Date(x.at) >= tomorrow).sort((a, b) => new Date(a.at) - new Date(b.at));

  /* ---- dinner ---- */
  const [meals, setMeals] = useState(undefined);
  const key = dayKey(now);
  useEffect(() => {
    api(`/api/plan?start=${key}`).then((w) => setMeals(w.meals || [])).catch(() => setMeals([]));
  }, [version, key]);
  const dinner = meals?.find((m) => m.day === key);
  const nextDinner = meals?.find((m) => m.day === dayKey(tomorrow));
  const photo = dinner?.recipe?.imageAt ? `/api/recipes/${dinner.recipe.id}/image?v=${encodeURIComponent(dinner.recipe.imageAt)}` : null;

  /* ---- notices: the new ones, else the family's last word (2 days) ----
     On a person's own screen, seeing a notice marks it read, as before. The
     wall belongs to nobody, so it never marks anything and only shows
     notices meant for the whole family. */
  const forHere = wall ? notices.filter((n) => !n.memberId) : notices;
  const isNew = (n) => !wall && !(n.reads || []).some((r) => r.memberId === viewer?.id);
  const fresh = forHere.filter(isNew);
  const last = forHere.find((n) => n.kind === "FAMILY_NOTICE" && now - new Date(n.createdAt) < 2 * DAY);
  const pinned = fresh.length ? fresh.slice(0, 3) : last ? [last] : [];
  const freshIds = fresh.slice(0, 3).map((n) => n.id).join(",");
  useEffect(() => {
    if (!freshIds) return undefined;
    const t = setTimeout(() => onRead(freshIds.split(",").map(Number)), 6000);
    return () => clearTimeout(t);
  }, [freshIds]);

  return (
    <div className={`home-board${family ? " is-family" : ""}`}>
      {/* ---- today ---- */}
      <section className="hb-card hb-today">
        <header>
          <h2>Today</h2>
          {todays.length > 0 && <span>{left ? `${left} still to come` : "All finished"}</span>}
        </header>
        <div className="hb-events">
          {shown.map((e) => (
            <button key={`${e.id}-${e.startsAt}`} type="button" onClick={() => !wall && go("calendar")}
              className={`hb-event${isPast(e) ? " is-past" : ""}${e === next ? " is-next" : ""}`} data-person={personKey(e.member)}>
              <span className="hb-time">{e.allDay ? "All day" : new Date(e.startsAt) < today ? "From earlier" : time(e.startsAt)}</span>
              <span className="hb-what"><strong>{e.title}</strong>{subOf(e) && <small>{subOf(e)}</small>}</span>
              {family && <Avatar m={e.member || FAMILY} />}
            </button>
          ))}
          {fit.length > MAX && !wall && <button type="button" className="hb-link" onClick={() => go("calendar")}>{fit.length - MAX} more in the calendar</button>}
          {!todays.length && (
            <div className="hb-empty">
              <strong>Nothing on today</strong>
              {later[0] && <p>Next: {later[0].title}, {fmt(later[0].at, { weekday: "long" })}</p>}
              {!wall && <button type="button" className="hb-link" onClick={() => go("calendar")}>Open the calendar</button>}
            </div>
          )}
        </div>
      </section>

      {/* ---- tasks ---- */}
      <section className="hb-card hb-tasks">
        <header>
          {opened
            ? <button type="button" className="hb-back" onClick={() => setOpenId(undefined)}><ArrowLeft size={20} aria-hidden="true" /> {opened.name}</button>
            : <h2>{family ? "Tasks" : "My tasks"}</h2>}
          {!wall && <button type="button" className="hb-link" onClick={() => go("tasks")}>All tasks</button>}
        </header>
        {family && !opened && (
          <div className="hb-rings">
            {people.map((m) => <Ring key={m.id ?? "family"} m={m} s={score(tasksOf(m))} onClick={() => setOpenId(m.id)} />)}
          </div>
        )}
        {(!family || opened) && (<>
          <Ring big m={opened || viewer || FAMILY} s={score(mine)} />
          <div className="hb-task-list">
            {rows.slice(0, 7).map(row)}
            {rows.length > 7 && !wall && <button type="button" className="hb-link" onClick={() => go("tasks")}>{rows.length - 7} more</button>}
          </div>
        </>)}
        {routines.length > 0 && (!family || opened) && (
          <div className="hb-routines">
            <h3>Routines</h3>
            {routines.slice(0, 4).map((c) => (
              <div key={c.id}>
                <span><strong>{c.title}</strong><small>{c.cadence}</small></span>
                <button type="button" className="chip-button" onClick={() => toggleChore(c)}>Done</button>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* ---- dinner, notice, coming up ---- */}
      <div className="hb-side">
        <button type="button" className="hb-card hb-dinner" onClick={() => !wall && go("meals")}>
          {photo
            ? <img src={photo} alt="" />
            : <span className="hb-plate"><UtensilsCrossed size={30} strokeWidth={1.75} aria-hidden="true" /></span>}
          <span>
            <small>Dinner tonight</small>
            <strong>{meals === undefined ? "…" : dinner ? dinner.name : "Not planned yet"}</strong>
            {dinner && nextDinner && <small>Tomorrow: {nextDinner.name}</small>}
            {meals && !dinner && !wall && <small className="hb-hint">Plan the week's dinners</small>}
          </span>
        </button>

        {onShopping && (
          <button type="button" className="hb-card hb-shop" onClick={onShopping}>
            <ShoppingCart size={30} strokeWidth={1.75} aria-hidden="true" />
            <span><strong>Shopping list</strong><small>{toBuy(shopping).length ? `${toBuy(shopping).length} to buy` : "Nothing to buy"}</small></span>
            <b>Add</b>
          </button>
        )}

        <section className="hb-card hb-note">
          {pinned.length
            ? pinned.map((n) => (
              <div key={n.id}>
                <small>{n.author?.name ? `From ${n.author.name}` : "Family notice"}</small>
                <strong>{n.title}</strong>
                {n.body && <p>{n.body}</p>}
              </div>
            ))
            : <div><small>Family notices</small><strong>All caught up</strong></div>}
          {!wall && (
            <div className="hb-note-actions">
              <button type="button" onClick={onCompose}><Megaphone size={17} aria-hidden="true" /> Notify family</button>
              <button type="button" onClick={onHistory}>Recent activity</button>
            </div>
          )}
        </section>

        <section className="hb-card hb-later">
          <header><h2>Coming up</h2>{!wall && <button type="button" className="hb-link" onClick={() => go("calendar")}>Calendar</button>}</header>
          {later.slice(0, 5).map((x) => (
            <button key={x.k} type="button" className="hb-later-row" data-person={personKey(x.member)}
              onClick={() => (x.task ? onOpenTask(x.task) : !wall && go("calendar"))}>
              <span className="hb-day">{fmt(x.at, { weekday: "short", day: "numeric" })}</span>
              <span className="hb-what"><strong>{x.title}</strong>
                <small>{[x.task ? "To do" : null, x.clock ? time(x.at) : null].filter(Boolean).join(" · ")}</small></span>
              {family && <Avatar m={x.member || FAMILY} size="small" />}
            </button>
          ))}
          {!later.length && <p className="hb-quiet">Nothing in the next seven days.</p>}
        </section>

        {family && !wall && onWall && (
          <button type="button" className="hb-wall-button" onClick={onWall}><Maximize2 size={17} aria-hidden="true" /> Wall view</button>
        )}
      </div>
    </div>
  );
}

/* The family version, full screen and nothing else: no menu, no assistant, no
   names of who is signed in. Two ways in:
     - `panel`: signed in as the family panel, the way to leave a screen up on
       the wall. Closing it signs the panel out, so it asks first.
     - otherwise a parent's look at it from Home, still as themselves. */
export function WallView({ onExit, panel, ...board }) {
  const now = useNow();
  const [leaving, setLeaving] = useState(false);
  const [shopping, setShopping] = useState(false);     // the shopping list is open
  const [picture, setPicture] = useState(true);        // the app icon is the family's own picture; hidden if it won't load
  useEffect(() => {
    if (!leaving) return undefined;
    const t = setTimeout(() => setLeaving(false), 6000);
    return () => clearTimeout(t);
  }, [leaving]);
  /* A browser only goes full screen on a touch, so after a restart the panel
     does it on the first one. */
  useEffect(() => {
    if (!panel) return undefined;
    const fill = () => { if (!document.fullscreenElement) document.documentElement.requestFullscreen?.().catch(() => {}); };
    window.addEventListener("click", fill);
    return () => window.removeEventListener("click", fill);
  }, [panel]);
  useEffect(() => {
    document.documentElement.requestFullscreen?.().catch(() => {});
    /* Keep the screen awake while this is up, where the browser allows it.
       The lock is dropped whenever the page is hidden, so ask again. */
    let lock = null, over = false;
    const hold = () => {
      if (document.visibilityState !== "visible") return;
      navigator.wakeLock?.request("screen").then((l) => { if (over) l.release(); else lock = l; }).catch(() => {});
    };
    hold();
    document.addEventListener("visibilitychange", hold);
    return () => {
      over = true;
      document.removeEventListener("visibilitychange", hold);
      lock?.release().catch(() => {});
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    };
  }, []);
  const clock = fmt(now, { hour: "numeric", minute: "2-digit" }).split(/\s/);
  return (
    <div className="wall-view">
      <header className="wall-head">
        {picture && <img className="wall-family" src="/icon-512.png" alt="" onError={() => setPicture(false)} />}
        <div><h1>Family today</h1><p>{fmt(now, { weekday: "long", day: "numeric", month: "long" })}</p></div>
        <div className="wall-clock">{clock[0]}<small>{clock[1]}</small></div>
        {leaving && <button type="button" className="wall-leave" onClick={onExit}>Sign out of the panel</button>}
        <button type="button" className="wall-exit" onClick={() => (panel ? setLeaving((v) => !v) : onExit())} aria-label={panel ? "Sign out of the panel" : "Leave wall view"}><X size={22} aria-hidden="true" /></button>
      </header>
      <HomeBoard {...board} family wall onShopping={() => setShopping(true)} />
      {shopping && <WallShopping api={board.api} items={board.shopping} onChange={board.onReload} onClose={() => setShopping(false)} />}
    </div>
  );
}
