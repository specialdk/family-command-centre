import "dotenv/config";
import { shiftPlanTasks, createPlans, PLAN_TOOLS } from "./plans.js";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import express from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import { PrismaClient } from "@prisma/client";
import { createJadeRouter } from "./jade.js";
import { createPush } from "./push.js";
import { createReminders, cleanReminderMins } from "./reminders.js";
import { createIdeas } from "./ideas.js";
import { createRecipes } from "./recipes.js";
import { createPlan, createShopping } from "./plan.js";
import { reduceEvents } from "./visibility.js";
import { createPasskeys } from "./passkeys.js";
import { createMcp } from "./mcp.js";
import { createAttachments } from "./attachments.js";
import { createPanel, panelMay } from "./panel.js";

// The server works in the family's time zone, not the host's (Railway is UTC).
// Recurring events are expanded with local-time date maths, so on UTC a
// 7 am Tuesday in Adelaide would land on Monday.
process.env.TZ ||= process.env.FAMILY_TIMEZONE || "Australia/Adelaide";

/* pinHash never leaves the server: omitted from every query by default, so a
   members list or an `include: { author: true }` cannot carry it to a
   browser by accident. The sign-in route asks for it explicitly. */
const prisma = new PrismaClient({ omit: { familyMember: { pinHash: true } } });
const app = express();
const PORT = Number(process.env.PORT || 3000);
const PROD = process.env.NODE_ENV === "production" || !!process.env.RAILWAY_ENVIRONMENT;
const COOKIE_NAME = "family_auth";
const COOKIE_SECRET = process.env.COOKIE_SECRET || "development-only-secret";
const APP_PASSWORD = process.env.APP_PASSWORD || "change-me";

/* Railway sits in front as a proxy. Trusting it lets req.hostname be the
   address the phone actually used, which a passkey is bound to. */
if (PROD) app.set("trust proxy", true);
app.use(express.json({ limit: "1mb" }));
/* Tells every screen which time zone the family lives in, so a browser in
   another zone still shows events on the family's day (see web/src/familytime.js). */
app.use("/api", (_req, res, next) => { res.set("X-Family-TZ", process.env.TZ); next(); });
app.use(cookieParser());

if (!PROD) {
  app.use(cors({
    origin: process.env.WEB_ORIGIN || "http://localhost:5173",
    credentials: true
  }));
}

function sign(value) {
  return crypto.createHmac("sha256", COOKIE_SECRET).update(value).digest("hex");
}

function validAuth(req) {
  const raw = req.cookies?.[COOKIE_NAME];
  if (!raw) return false;
  const [value, signature] = String(raw).split(".");
  if (!value || !signature) return false;
  const expected = sign(value);
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b) && value === "family";
}

function requireAuth(req, res, next) {
  if (validAuth(req)) return next();
  res.status(401).json({ error: "Authentication required" });
}

/* Says what this server actually is, without needing the database open in
   another window. Added because a stale Prisma Client - generated before a
   column existed - looks like a working app that quietly ignores one field,
   which is a miserable thing to diagnose from the outside. */
app.get("/api/health", async (_req, res) => {
  const out = { ok: true };
  try {
    const probe = await prisma.familyMember.findFirst({
      select: { id: true, pronunciation: true }
    });
    out.schema = "current";
    out.pronunciationsSet = await prisma.familyMember.count({
      where: { NOT: { pronunciation: null } }
    });
    /* A pronunciation identical to the name is a no-op - the substitution
       skips it - and looks exactly like a working one from the outside.
       Counting them, without naming anyone on an endpoint that sits outside
       the password, is enough to tell the two apart. */
    const withSound = await prisma.familyMember.findMany({
      where: { NOT: { pronunciation: null } },
      select: { name: true, pronunciation: true }
    });
    out.sameAsName = withSound.filter(
      (m) => m.name.trim().toLowerCase() === String(m.pronunciation).trim().toLowerCase()
    ).length;
    out.members = await prisma.familyMember.count();
    void probe;
  } catch (e) {
    /* An unknown-field error here means the client was generated against an
       older schema, or the migration has not run. Either way the app will
       behave as if the column does not exist. */
    out.schema = "stale";
    out.detail = String(e.message || e).split("\n")[0].slice(0, 160);
  }
  res.json(out);
});

/* ------------------------------------------------------------ who is this --
   Two steps. The family password keeps strangers out of the app; a person's
   PIN says which of the family is holding the phone. The server takes who
   is speaking from the signed cookie, never from what the browser says, so
   Jade's conversations and private ideas really are each person's own.
   Typed and spoken Jade both work this way. */
const WHO_COOKIE = "family_who";
const VOICES = ["alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse", "marin", "cedar"];

function whoIs(req) {
  const raw = req.cookies?.[WHO_COOKIE];
  if (!raw) return null;
  const [value, signature] = String(raw).split(".");
  if (!value || !signature || !/^m\d+$/.test(value)) return null;
  const a = Buffer.from(signature);
  const b = Buffer.from(sign(value));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return Number(value.slice(1));
}

/* The wall panel signs in as itself, not as a person (see panel.js). */
function isPanel(req) {
  const [value, signature] = String(req.cookies?.[WHO_COOKIE] || "").split(".");
  if (value !== "panel" || !signature) return false;
  const a = Buffer.from(signature);
  const b = Buffer.from(sign(value));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const hashPin = (pin) => {
  const salt = crypto.randomBytes(16).toString("hex");
  return `${salt}:${crypto.scryptSync(pin, salt, 32).toString("hex")}`;
};
const pinMatches = (pin, stored) => {
  const [salt, hash] = String(stored || "").split(":");
  if (!salt || !hash) return false;
  const a = Buffer.from(hash, "hex");
  const b = crypto.scryptSync(pin, salt, 32);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

/* Four digits is a small space, so wrong guesses are slowed: five misses
   locks that person for five minutes. In memory - a restart clears it, which
   is fine for a family. */
const misses = new Map();
const lockedFor = (id) => {
  const m = misses.get(id);
  return m && m.until > Date.now() ? Math.ceil((m.until - Date.now()) / 60000) : 0;
};
const miss = (id) => {
  const m = misses.get(id) || { count: 0, until: 0 };
  m.count += 1;
  if (m.count >= 5) { m.count = 0; m.until = Date.now() + 5 * 60 * 1000; }
  misses.set(id, m);
};

const PERSON_FIELDS = { id: true, name: true, initials: true, colorKey: true, role: true, sortOrder: true };

function setFamilyCookie(res) {
  const value = "family";
  res.cookie(COOKIE_NAME, `${value}.${sign(value)}`, {
    httpOnly: true, secure: PROD, sameSite: "lax", maxAge: 1000 * 60 * 60 * 24 * 30
  });
}
function setWhoCookie(res, id) {
  const value = `m${id}`;
  res.cookie(WHO_COOKIE, `${value}.${sign(value)}`, {
    httpOnly: true, secure: PROD, sameSite: "lax", maxAge: 1000 * 60 * 60 * 24 * 365
  });
}

/* A wall screen should never ask for the password again on its own, so both
   cookies are renewed each time the panel reads the dashboard. */
function setPanelCookies(res) {
  setFamilyCookie(res);
  res.cookie(WHO_COOKIE, `panel.${sign("panel")}`, {
    httpOnly: true, secure: PROD, sameSite: "lax", maxAge: 1000 * 60 * 60 * 24 * 365
  });
}

/* A passkey proves both things at once - this is the family's app, and this
   is the person - so signing in with one sets both cookies and skips the
   family password. */
const passkeys = createPasskeys({
  prisma, sign, secure: PROD,
  signInAs: (res, id) => { setFamilyCookie(res); setWhoCookie(res, id); }
});
app.post("/api/passkey/login/options", passkeys.loginOptions);
app.post("/api/passkey/login/verify", passkeys.loginVerify);

app.get("/api/session", async (req, res) => {
  const authenticated = validAuth(req);
  const id = authenticated ? whoIs(req) : null;
  const member = id ? await prisma.familyMember.findUnique({ where: { id }, select: { id: true } }) : null;
  res.json({ authenticated, memberId: member?.id ?? null, panel: authenticated && isPanel(req) });
});

app.post("/api/login", (req, res) => {
  const supplied = String(req.body?.password || "");
  const a = Buffer.from(supplied);
  const b = Buffer.from(APP_PASSWORD);
  const same = a.length === b.length && crypto.timingSafeEqual(a, b);
  if (!same) return res.status(401).json({ error: "Incorrect password" });

  setFamilyCookie(res);
  res.json({ ok: true });
});

app.post("/api/logout", (_req, res) => {
  res.clearCookie(COOKIE_NAME);
  res.clearCookie(WHO_COOKIE);
  res.json({ ok: true });
});

app.use("/api", requireAuth);

/* The sign-in screen: names and colours only, plus whether each person has
   chosen a PIN yet. */
app.get("/api/people", async (_req, res) => {
  const people = await prisma.familyMember.findMany({
    select: { ...PERSON_FIELDS, pinHash: true },
    orderBy: [{ sortOrder: "asc" }, { id: "asc" }]
  });
  res.json(people.map(({ pinHash, ...p }) => ({ ...p, hasPin: !!pinHash })));
});

/* First sign-in sets the person's PIN; after that it has to match. */
app.post("/api/sign-in", async (req, res) => {
  const id = Number(req.body?.memberId);
  const pin = String(req.body?.pin || "").trim();
  if (!Number.isInteger(id)) return res.status(400).json({ error: "Pick who you are." });
  if (!/^\d{4,8}$/.test(pin)) return res.status(400).json({ error: "A PIN is 4 to 8 numbers." });
  const wait = lockedFor(id);
  if (wait) return res.status(429).json({ error: `Too many tries. Wait ${wait} minute${wait === 1 ? "" : "s"}.` });

  const person = await prisma.familyMember.findUnique({ where: { id }, select: { id: true, name: true, pinHash: true } });
  if (!person) return res.status(404).json({ error: "Pick who you are." });
  let firstTime = false;
  if (!person.pinHash) {
    await prisma.familyMember.update({ where: { id }, data: { pinHash: hashPin(pin) } });
    firstTime = true;
  } else if (!pinMatches(pin, person.pinHash)) {
    miss(id);
    return res.status(401).json({ error: "That PIN isn't right." });
  }
  misses.delete(id);
  setWhoCookie(res, id);
  res.json({ ok: true, memberId: id, firstTime });
});

/* The wall panel: no PIN, because it gets less than any person does. Leaving
   it for someone's own account still takes that person's PIN. */
app.post("/api/panel-sign-in", (_req, res) => {
  setPanelCookies(res);
  res.json({ ok: true });
});

app.post("/api/sign-out", (_req, res) => {
  res.clearCookie(WHO_COOKIE);
  res.json({ ok: true });
});

/* Everything past here needs to know who is asking. Where a route reads who
   is acting - `actorId`, `?viewer=`, Jade's `speaker` - the signed-in person
   replaces whatever the browser sent, so no screen can act as someone else. */
const panel = createPanel({ prisma, describeRecurrence });
app.use("/api", async (req, res, next) => {
  if (isPanel(req)) {
    if (!panelMay(req.method, req.path)) return res.status(403).json({ error: "Not on the family panel." });
    req.panel = true;
    return next();
  }
  const id = whoIs(req);
  const me = id ? await prisma.familyMember.findUnique({ where: { id } }) : null;
  if (!me) return res.status(401).json({ error: "Who's this?", who: true });
  req.me = me;
  if (req.body && typeof req.body === "object" && !Array.isArray(req.body)) {
    if ("actorId" in req.body) req.body.actorId = me.id;
    if ("speaker" in req.body) req.body.speaker = me.name;
  }
  if (req.query && "viewer" in req.query) {
    Object.defineProperty(req, "query", { value: { ...req.query, viewer: String(me.id) }, configurable: true, writable: true });
  }
  next();
});

/* The panel's own versions of the routes it shares with people. */
const panelOnly = (handler) => (req, res, next) => (req.panel ? handler(req, res) : next());
app.get("/api/dashboard", panelOnly((req, res) => { setPanelCookies(res); return panel.dashboard(req, res); }));
app.patch("/api/tasks/:id", panelOnly(panel.tick));
app.patch("/api/chores/:id", panelOnly(panel.tick));
app.post("/api/shopping", panelOnly(panel.addItem));
app.patch("/api/shopping/:id", panelOnly(panel.tickItem));

/* Adding and removing passkeys: only for the person signed in. */
app.post("/api/passkey/register/options", passkeys.registerOptions);
app.post("/api/passkey/register/verify", passkeys.registerVerify);
app.get("/api/passkeys", passkeys.list);

/* ChatGPT connector (read-only test): each person's private link. */
app.get("/api/mcp-link", (req, res) => mcp.link(req, res));
app.delete("/api/passkeys/:id", passkeys.remove);

app.get("/api/dashboard", async (_req, res) => {
  const [members, calendars, taskLists, allTasks, events, meals, shopping, notifications] = await Promise.all([
    prisma.familyMember.findMany({ orderBy: [{ sortOrder: "asc" }, { id: "asc" }] }),
    prisma.calendar.findMany({ include: { member: true }, orderBy: { id: "asc" } }),
    prisma.taskList.findMany({ orderBy: [{ sortOrder: "asc" }, { id: "asc" }] }),
    prisma.task.findMany({
      include: {
        member: true, list: true,
        idea: { select: { id: true, title: true, isPlan: true, visibility: true, authorId: true } },
        parent: { select: { eventId: true, idea: { select: { id: true, title: true, isPlan: true, visibility: true, authorId: true } } } }
      },
      orderBy: [{ status: "asc" }, { dueAt: "asc" }, { position: "asc" }, { createdAt: "desc" }]
    }),
    prisma.event.findMany({
      include: { member: true, calendar: true },
      where: { cancelled: false },
      orderBy: { startsAt: "asc" }
    }),
    prisma.meal.findMany({ orderBy: [{ plannedFor: "asc" }, { name: "asc" }] }),
    prisma.shoppingItem.findMany({ orderBy: [{ checked: "asc" }, { position: "asc" }, { id: "asc" }] }),
    // Read state comes down with each notice so the client can work out what
    // is unread for whoever is being viewed as. There is no server-side
    // identity yet; this moves server-side when sign-in lands.
    prisma.notification.findMany({
      include: { author: true, reads: { select: { memberId: true } } },
      orderBy: { createdAt: "desc" },
      take: 50
    })
  ]);

  // Chores and routines are tasks with a different kind. The client still
  // receives them under `chores` so the Today view need not care.
  /* Plan tasks (an event's tasks, an undated plan's tasks, and every
     sub-task) are marked inPlan: they live in the planning window, not on
     the Tasks board. An undated plan that is private to someone stays out of
     everyone else's browser altogether. */
  const planIdea = (t) => (t.idea?.isPlan ? t.idea : t.parent?.idea?.isPlan ? t.parent.idea : null);
  const seesIdea = (i) => i.visibility === "FAMILY" || i.authorId === _req.me?.id ||
    (i.visibility === "PARENTS" && _req.me?.role === "PARENT");
  const tasks = allTasks
    .filter((t) => t.kind === "TASK")
    .filter((t) => { const i = planIdea(t); return !i || seesIdea(i); })
    .map(({ idea, parent, ...t }) => {
      const i = planIdea({ idea, parent });
      const eventId = t.eventId || parent?.eventId || null;
      /* planKey ties a task or sub-task to its plan ("event-12" / "idea-4"),
         so the Tasks board can show one line per plan. */
      const planKey = eventId ? `event-${eventId}` : i ? `idea-${i.id}` : null;
      return { ...t, inPlan: Boolean(planKey), planKey, planTitle: i && !eventId ? i.title : undefined };
    });
  const chores = allTasks.filter((t) => t.kind !== "TASK").map((c) => ({
    ...c, completed: c.status === "DONE", cadence: describeRecurrence(c.recurrenceRule)
  }));

  // Reduced before it ever leaves the server, so private detail never reaches
  // the browser. The rule lives in visibility.js because Jade needs the same
  // one - a second copy here is how the two drift and one of them leaks.
  const safeEvents = reduceEvents(events);

  res.json({ members, calendars, taskLists, tasks, chores, events: safeEvents, meals, shopping, notifications });
});

/// Records a notice for the family. Never throws: a failure to notify must
/// not fail the change that caused it.
async function notify({ title, body = null, kind = "CHANGE", authorId = null, entity = null, entityId = null }) {
  try {
    const notice = await prisma.notification.create({
      data: { title, body, kind, authorId, entity, entityId }
    });
    // Whoever made the change does not need telling about it. Marking it read
    // for them keeps everyone's count honest without special-casing the UI.
    if (authorId) {
      await prisma.notificationRead.create({
        data: { notificationId: notice.id, memberId: authorId }
      }).catch(() => {});
    }
    return notice;
  } catch (e) { console.error("notify failed:", e.message); return null; }
}

const FAMILY_TZ = process.env.FAMILY_TIMEZONE || "Australia/Adelaide";
const whenLabel = (d, allDay) => allDay
  ? new Intl.DateTimeFormat("en-AU", { timeZone: FAMILY_TZ, weekday: "short", day: "numeric", month: "short" }).format(d)
  : new Intl.DateTimeFormat("en-AU", { timeZone: FAMILY_TZ, weekday: "short", hour: "numeric", minute: "2-digit" }).format(d);

/// Says what actually changed about an event, in a sentence a person would
/// write. Returns null when nothing worth telling anyone about moved.
function describeEventChange(before, after, memberName) {
  const bits = [];
  if (before.title !== after.title) bits.push(`is now called "${after.title}"`);
  if ((before.location || "") !== (after.location || ""))
    bits.push(after.location ? `moved to ${after.location}` : "no longer has a location");
  if (before.startsAt.getTime() !== after.startsAt.getTime())
    bits.push(`moved to ${whenLabel(after.startsAt, after.allDay)}`);
  else if (before.endsAt.getTime() !== after.endsAt.getTime())
    bits.push(`now finishes at ${whenLabel(after.endsAt, after.allDay)}`);
  if ((before.memberId || null) !== (after.memberId || null))
    bits.push(memberName ? `is now ${memberName}'s` : "is now a family event");
  if (!bits.length) return null;
  return `${before.title} ${bits.join(", and ")}`;
}

/// Turns an RRULE into something a person can read. Deliberately simple —
/// it covers what the seed and Microsoft To Do actually produce.
function describeRecurrence(rule) {
  if (!rule) return null;
  const freq = /FREQ=(\w+)/.exec(rule)?.[1];
  const day  = /BYDAY=(\w+)/.exec(rule)?.[1];
  const days = { SU: "Sunday", MO: "Monday", TU: "Tuesday", WE: "Wednesday", TH: "Thursday", FR: "Friday", SA: "Saturday" };
  if (freq === "DAILY") return "repeats daily";
  if (freq === "WEEKLY") return day ? `repeats weekly on ${days[day] || day}` : "repeats weekly";
  if (freq === "MONTHLY") return "repeats monthly";
  return "repeats";
}

/* The only editable thing on a family member so far. Kept deliberately
   narrow: this endpoint cannot rename anyone, change a role or grant
   sign-in, because none of that should be a one-field PATCH. */
app.patch("/api/members/:id", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: "Unknown member" });
  const b = req.body || {};
  const self = req.me.id === id;
  const parent = req.me.role === "PARENT";
  const data = {};

  // An empty box means "the spelling is fine", which is null, not "".
  if (b.pronunciation !== undefined) {
    const value = String(b.pronunciation).trim();
    data.pronunciation = value ? value.slice(0, 60) : null;
  }
  /* A person's assistant is theirs to name and voice; a parent can set it
     for a child. */
  if (b.assistantName !== undefined || b.assistantVoice !== undefined || b.assistantSaid !== undefined) {
    if (!self && !parent) return res.status(403).json({ error: "Only they, or a parent, can change their assistant." });
    if (b.assistantName !== undefined) {
      const n = String(b.assistantName || "").trim().replace(/\s+/g, " ").slice(0, 24);
      data.assistantName = n && n.toLowerCase() !== "jade" ? n : null;
    }
    if (b.assistantSaid !== undefined) {
      const said = String(b.assistantSaid || "").trim().replace(/\s+/g, " ").slice(0, 40);
      data.assistantSaid = said || null;
    }
    if (b.assistantVoice !== undefined) {
      const v = String(b.assistantVoice || "").trim().toLowerCase();
      if (v && !VOICES.includes(v)) return res.status(400).json({ error: "Unknown voice" });
      data.assistantVoice = v || null;
    }
  }
  /* Forgotten PIN: a parent clears it and the person chooses a new one next
     time they sign in. */
  if (b.clearPin) {
    if (!parent) return res.status(403).json({ error: "Only a parent can reset a PIN." });
    data.pinHash = null;
  }
  if (!Object.keys(data).length) return res.status(400).json({ error: "Nothing to change" });
  const member = await prisma.familyMember.update({ where: { id }, data });
  res.json(member);
});

/* The family app as a ChatGPT connector (test), reached by each person's
   private link. Outside /api, so it needs no cookie - the link is the key. */
const ideas = createIdeas({ prisma, familyTz: FAMILY_TZ });
const plans = createPlans({ prisma, familyTz: FAMILY_TZ, notify });
app.use("/api/plans", plans.router);
const mcp = createMcp({ prisma, sign, familyTz: FAMILY_TZ, notify, whenLabel, ideas, plans });
app.all("/mcp/:key", mcp.route);

app.use("/api/ideas", ideas.router);
const attachments = createAttachments({ prisma });
app.use("/api/attachments", attachments.router);
app.use("/api/recipes", createRecipes({ prisma }).router);
const plan = createPlan({ prisma, familyTz: FAMILY_TZ });
app.use("/api/plan", plan.router);
app.use("/api/shopping", createShopping({ prisma }).router);
app.use("/api/jade", createJadeRouter({ prisma, notify, whenLabel, familyTz: FAMILY_TZ, ideas, meals: plan }));

const push = createPush({ prisma });
app.use("/api/push", push.router);

const reminders = createReminders({ prisma, push, familyTz: FAMILY_TZ });
app.use("/api/reminders", reminders.router);
reminders.start();

/* A task can belong to an event, which makes that event a Plan. Only an
   event the family can see in full can hold tasks - a "Busy" one's tasks
   would give away what it is. Returns the id, null for none, false for no. */
async function planEventId(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  const id = Number(raw);
  if (!Number.isInteger(id)) return false;
  const e = await prisma.event.findUnique({ where: { id }, include: { calendar: true } });
  if (!e) return false;
  const vis = e.visibility === "FULL" ? (e.calendar?.defaultVisibility || "FULL") : e.visibility;
  return vis === "FULL" ? id : false;
}

/* A sub-task's parent must be a plan task that is not itself a sub-task:
   three levels and no deeper. Returns the id, null for none, false for no. */
async function subtaskParent(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  const p = await prisma.task.findUnique({ where: { id: Number(raw) } });
  return p && !p.parentId ? p.id : false;
}

app.post("/api/tasks", async (req, res) => {
  const { title, notes, listId, kind, dueAt, scheduledFor, memberId, needsHelp, eventId } = req.body || {};
  if (!String(title || "").trim()) return res.status(400).json({ error: "Task title is required" });
  const planId = await planEventId(eventId);
  if (planId === false) return res.status(400).json({ error: "That event can't hold tasks." });
  const parentId = await subtaskParent(req.body?.parentId);
  if (parentId === false) return res.status(400).json({ error: "Plans go three levels deep at most." });
  const ideaId = req.body?.ideaId ? Number(req.body.ideaId) : null;

  // Quick capture sends no list, so fall back to Unallocated.
  let resolvedList = listId ? Number(listId) : null;
  if (!resolvedList) {
    const fallback = await prisma.taskList.findFirst({ where: { name: "Unallocated" } });
    resolvedList = fallback?.id ?? null;
  }

  const task = await prisma.task.create({
    data: {
      title: String(title).trim(),
      notes: notes ? String(notes) : null,
      kind: kind || "TASK",
      listId: resolvedList,
      dueAt: dueAt ? new Date(dueAt) : null,
      scheduledFor: scheduledFor ? new Date(scheduledFor) : null,
      memberId: memberId ? Number(memberId) : null,
      reminderMins: cleanReminderMins(req.body?.reminderMins),
      needsHelp: Boolean(needsHelp),
      eventId: parentId ? null : planId,
      parentId,
      ideaId: parentId ? null : ideaId,
      position: Number.isInteger(Number(req.body?.position)) ? Number(req.body.position) : 0
    },
    include: { member: true, list: true }
  });
  res.status(201).json(task);
});

app.patch("/api/tasks/:id", async (req, res) => {
  const id = Number(req.params.id);
  const b = req.body || {};
  const data = {};
  if ("status" in b) {
    data.status = b.status;
    data.completedAt = b.status === "DONE" ? new Date() : null;
  }
  if ("memberId" in b)     data.memberId = b.memberId ? Number(b.memberId) : null;
  if ("title" in b)        data.title = String(b.title).trim();
  if ("notes" in b)        data.notes = b.notes ? String(b.notes) : null;
  if ("listId" in b)       data.listId = b.listId ? Number(b.listId) : null;
  if ("dueAt" in b)        data.dueAt = b.dueAt ? new Date(b.dueAt) : null;
  // When it is being done, as opposed to when it is due.
  if ("scheduledFor" in b) data.scheduledFor = b.scheduledFor ? new Date(b.scheduledFor) : null;
  if ("durationMins" in b) data.durationMins = b.durationMins ? Number(b.durationMins) : null;
  if ("needsHelp" in b)    data.needsHelp = Boolean(b.needsHelp);
  if ("reminderMins" in b) data.reminderMins = cleanReminderMins(b.reminderMins);
  if ("position" in b && Number.isInteger(Number(b.position))) data.position = Number(b.position);
  if ("eventId" in b) {
    const planId = await planEventId(b.eventId);
    if (planId === false) return res.status(400).json({ error: "That event can't hold tasks." });
    data.eventId = planId;
  }

  const before = await prisma.task.findUnique({ where: { id } });
  if (!before) return res.status(404).json({ error: "No such task" });
  const task = await prisma.task.update({ where: { id }, data, include: { member: true, list: true } });

  await prisma.activityLog.create({
    data: { action: "task.update", entity: "Task", entityId: id, memberId: task.memberId }
  }).catch(() => {});

  // Scheduling something for someone is worth telling the family about;
  // ticking a task off is not.
  if ("scheduledFor" in b && task.scheduledFor && String(before.scheduledFor) !== String(task.scheduledFor)) {
    await notify({
      title: `${task.title} is scheduled for ${whenLabel(task.scheduledFor, false)}`,
      body: task.member?.name || null,
      authorId: b.actorId ? Number(b.actorId) : null,
      entity: "Task", entityId: id
    });
  }
  res.json(task);
});

/* Only a parent can delete a task. Who is acting comes from the "Viewing as"
   picker until per-person sign-in exists - the same trust as the rest. */
app.delete("/api/tasks/:id", async (req, res) => {
  const actor = req.body?.actorId
    ? await prisma.familyMember.findUnique({ where: { id: Number(req.body.actorId) } })
    : null;
  if (actor?.role !== "PARENT") return res.status(403).json({ error: "Only a parent can delete a task." });
  await prisma.task.delete({ where: { id: Number(req.params.id) } });
  res.json({ ok: true });
});

app.post("/api/events", async (req, res) => {
  const { title, startsAt, endsAt, allDay, location, notes, calendarId, memberId, visibility } = req.body || {};
  if (!title || !startsAt || !endsAt) return res.status(400).json({ error: "Title, start and end are required" });

  // Every event belongs to a calendar; default to the shared family one.
  let resolvedCal = calendarId ? Number(calendarId) : null;
  if (!resolvedCal) {
    const fallback = await prisma.calendar.findFirst({ where: { name: "Family" } })
      ?? await prisma.calendar.findFirst();
    if (!fallback) return res.status(500).json({ error: "No calendar configured" });
    resolvedCal = fallback.id;
  }

  const event = await prisma.event.create({
    data: {
      calendarId: resolvedCal,
      title: String(title).trim(),
      startsAt: new Date(startsAt),
      endsAt: new Date(endsAt),
      allDay: Boolean(allDay),
      location: location ? String(location) : null,
      notes: notes ? String(notes) : null,
      visibility: visibility || "FULL",
      recurrenceRule: req.body?.recurrenceRule || null,
      reminderMins: cleanReminderMins(req.body?.reminderMins),
      memberId: memberId ? Number(memberId) : null
    },
    include: { member: true, calendar: true }
  });
  await notify({
    title: `${event.title} was added to the calendar`,
    body: [event.member?.name, event.location].filter(Boolean).join(" · ") || null,
    authorId: req.body?.actorId ? Number(req.body.actorId) : null,
    entity: "Event", entityId: event.id
  });
  res.status(201).json(event);
});

app.patch("/api/events/:id", async (req, res) => {
  const id = Number(req.params.id);
  const existing = await prisma.event.findUnique({ where: { id }, include: { calendar: true } });
  if (!existing) return res.status(404).json({ error: "No such event" });

  // An event the viewer only ever sees as "Busy" must not be editable: its
  // real title never reached the browser, so a save would overwrite it with
  // the placeholder. Becomes a server-side identity check once auth is real.
  const effective = existing.visibility === "FULL"
    ? (existing.calendar?.defaultVisibility || "FULL")
    : existing.visibility;
  if (effective !== "FULL") return res.status(403).json({ error: "This one is private and cannot be edited here" });

  const b = req.body || {};
  const data = {};
  if (b.title !== undefined)      data.title = String(b.title).trim();
  if (b.location !== undefined)   data.location = b.location ? String(b.location) : null;
  if (b.notes !== undefined)      data.notes = b.notes ? String(b.notes) : null;
  if (b.startsAt !== undefined)   data.startsAt = new Date(b.startsAt);
  if (b.endsAt !== undefined)     data.endsAt = new Date(b.endsAt);
  if (b.allDay !== undefined)     data.allDay = Boolean(b.allDay);
  if (b.memberId !== undefined)   data.memberId = b.memberId ? Number(b.memberId) : null;
  if (b.calendarId !== undefined) data.calendarId = Number(b.calendarId);
  if (b.recurrenceRule !== undefined) data.recurrenceRule = b.recurrenceRule || null;
  if (b.reminderMins !== undefined) data.reminderMins = cleanReminderMins(b.reminderMins);

  if (data.startsAt && data.endsAt && data.endsAt <= data.startsAt)
    return res.status(400).json({ error: "It has to finish after it starts" });

  const event = await prisma.event.update({ where: { id }, data, include: { member: true, calendar: true } });
  await prisma.activityLog.create({
    data: { action: "event.update", entity: "Event", entityId: id, memberId: event.memberId }
  }).catch(() => {});
  await shiftPlanTasks(prisma, existing, event);
  const what = describeEventChange(existing, event, event.member?.name);
  if (what) await notify({
    title: what,
    body: event.location || null,
    authorId: req.body?.actorId ? Number(req.body.actorId) : null,
    entity: "Event", entityId: id
  });
  res.json(event);
});

app.delete("/api/events/:id", async (req, res) => {
  const id = Number(req.params.id);
  const existing = await prisma.event.findUnique({ where: { id }, include: { calendar: true } });
  if (!existing) return res.status(404).json({ error: "No such event" });
  const effective = existing.visibility === "FULL"
    ? (existing.calendar?.defaultVisibility || "FULL")
    : existing.visibility;
  if (effective !== "FULL") return res.status(403).json({ error: "This one is private and cannot be deleted here" });

  // A series parent takes its instances with it, which is what the schema's
  // onDelete: Cascade already does.
  await prisma.event.delete({ where: { id } });
  await prisma.activityLog.create({
    data: { action: "event.delete", entity: "Event", entityId: id, detail: { title: existing.title } }
  }).catch(() => {});
  await notify({
    title: `${existing.title} was removed from the calendar`,
    authorId: req.body?.actorId ? Number(req.body.actorId) : null,
    entity: "Event", entityId: id
  });
  res.json({ ok: true });
});

/// The family-readable history. Notices are written at the moment something
/// happens and never rewritten, so this is a record rather than a re-render
/// of current state. ActivityLog remains the lower-level audit trail, kept
/// for sync debugging rather than for people to read.
app.get("/api/notifications", async (req, res) => {
  const take = Math.min(Number(req.query.limit) || 100, 300);
  const notices = await prisma.notification.findMany({
    include: { author: true, reads: { select: { memberId: true } } },
    orderBy: { createdAt: "desc" },
    take
  });
  res.json(notices);
});

app.post("/api/notifications", async (req, res) => {
  const { title, body } = req.body || {};
  if (!String(title || "").trim()) return res.status(400).json({ error: "Say something" });
  const notice = await prisma.notification.create({
    data: {
      kind: "FAMILY_NOTICE",
      title: String(title).trim(),
      body: body ? String(body).trim() : null,
      authorId: req.me.id
    },
    include: { author: true, reads: { select: { memberId: true } } }
  });
  res.status(201).json(notice);
});

/// Marks everything currently visible as read for one person.
app.post("/api/notifications/read", async (req, res) => {
  const memberId = req.me.id;   // always the signed-in person
  // Specific ids when the client knows what was actually on screen, so a read
  // receipt means "this was shown to them" rather than "they tapped a bell".
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Boolean) : null;
  const unread = await prisma.notification.findMany({
    where: { reads: { none: { memberId } }, ...(ids ? { id: { in: ids } } : {}) },
    select: { id: true }
  });
  if (unread.length) {
    await prisma.notificationRead.createMany({
      data: unread.map((n) => ({ notificationId: n.id, memberId })),
      skipDuplicates: true
    });
  }
  res.json({ ok: true, marked: unread.length });
});

app.post("/api/chores", async (req, res) => {
  const { title, recurrenceRule, memberId, listId } = req.body || {};
  if (!title) return res.status(400).json({ error: "Chore title is required" });
  const chore = await prisma.task.create({
    data: {
      title: String(title).trim(),
      kind: "CHORE",
      recurrenceRule: recurrenceRule || null,
      listId: listId ? Number(listId) : null,
      memberId: memberId ? Number(memberId) : null
    },
    include: { member: true }
  });
  res.status(201).json(chore);
});

app.patch("/api/chores/:id", async (req, res) => {
  const done = Boolean(req.body.completed);
  const chore = await prisma.task.update({
    where: { id: Number(req.params.id) },
    data: { status: done ? "DONE" : "OPEN", completedAt: done ? new Date() : null },
    include: { member: true }
  });
  res.json({ ...chore, completed: chore.status === "DONE" });
});

app.post("/api/meals", async (req, res) => {
  const { name, notes, plannedFor } = req.body || {};
  if (!name) return res.status(400).json({ error: "Meal name is required" });
  const meal = await prisma.meal.create({
    data: { name: String(name).trim(), notes: notes || null, plannedFor: plannedFor ? new Date(plannedFor) : null }
  });
  res.status(201).json(meal);
});

/* Shopping list add/change routes live in plan.js (createShopping). */

if (PROD) {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const webDist = path.resolve(__dirname, "../../web/dist");
  /* Each copy of the app can carry its own home-screen icon. Files in
     public/brands/<FAMILY_PROFILE>/ (same names as the defaults) are served
     ahead of the standard ones; with no such folder, nothing changes. */
  const brand = (process.env.FAMILY_PROFILE || "").toLowerCase().replace(/[^a-z0-9-]/g, "");
  const brandDir = brand && path.join(webDist, "brands", brand);
  if (brandDir && fs.existsSync(brandDir)) app.use(express.static(brandDir));
  app.use(express.static(webDist));
  app.use((req, res, next) => {
    if (req.path.startsWith("/api/")) return next();
    res.sendFile(path.join(webDist, "index.html"));
  });
}

app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: "Something went wrong" });
});

app.listen(PORT, () => {
  console.log(`Family Command Centre server listening on ${PORT}`);
});
