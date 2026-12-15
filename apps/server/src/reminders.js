// Reminders: the clock-driven half of push.
//
// Every five minutes, work out which events and tasks are due a reminder and
// push it to the right person, once.
//
// Lead time - how long before it starts:
//   item.reminderMins = null  -> the family default (FamilySetting, 30 min)
//   item.reminderMins = 0     -> at the time
//   item.reminderMins = N     -> N minutes before (up to 1 day)
//   item.reminderMins = -1    -> no reminder
//
// Who hears about it:
//   events - the person it belongs to; a whole-family event goes to everyone
//   tasks  - the person it is assigned to (unassigned tasks remind nobody)
//
// Rules:
// - Only FULL-visibility events. A busy-only or private calendar (e.g. a work
//   calendar brought in from outside) already reminds its owner where it lives.
// - All-day events are skipped for now: "30 minutes before midnight" helps no one.
// - Recurring tasks (chores) are skipped until they get per-occurrence "done".
// - Quiet hours: a reminder that falls overnight waits until quiet hours end,
//   unless the thing itself is overnight too (an early flight still gets one).
// - No duplicates: ReminderLog is claimed BEFORE sending, and its unique
//   constraint means a second claim - a re-run, a restart, a second server -
//   simply fails and is skipped.
// - A reminder missed by more than 15 minutes (server was down) is dropped,
//   not sent late.
//
// Routes (mounted at /api/reminders, behind the family sign-in):
//   GET   /settings          family default lead time and quiet hours
//   PATCH /settings          change them
//   GET   /upcoming?hours=24 what WILL fire, without sending anything
//   POST  /run               run one pass now (for testing) and report it

import { Router } from "express";
import { expandEvents } from "../../web/src/rrule.js";
import { reduceEvent, WITH_VISIBILITY } from "./visibility.js";

const MIN = 60 * 1000;
const TICK_MS = 1 * MIN;
const CATCH_UP_MS = 15 * MIN;
// Following up a task that was not ticked off. At its time, the owner gets a
// nudge; this long after, the parents are told. Settings later.
const ESCALATE_MINS = 60;
// Each stage is logged as its own row in ReminderLog, keyed by the task's
// time plus a few milliseconds, so one task can be reminded, nudged and
// escalated once each without changing the table.
const STAGE_MS = { remind: 0, nudge: 1, escalate: 2, eve: 3, morning: 4, plan: 5 };
const MAX_LEAD = 1440; // one day
export const NO_REMINDER = -1;

/// Normalises a reminderMins value from a request: null = family default.
export function cleanReminderMins(v) {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < NO_REMINDER || n > MAX_LEAD) return null;
  return n;
}

const parseHHMM = (s, fallback) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || "").trim());
  if (!m || +m[1] > 23 || +m[2] > 59) return fallback;
  return +m[1] * 60 + +m[2];
};

export function createReminders({ prisma, push, familyTz }) {
  // ------------------------------------------------------------ time helpers

  const minutesOfDay = (d) => {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: familyTz, hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).formatToParts(d);
    return +parts.find((p) => p.type === "hour").value * 60 + +parts.find((p) => p.type === "minute").value;
  };
  const dayKey = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: familyTz }).format(d);
  const clock = (d) =>
    new Intl.DateTimeFormat("en-AU", { timeZone: familyTz, hour: "numeric", minute: "2-digit" }).format(d);

  const inQuiet = (mins, qs, qe) =>
    qs === qe ? false : qs > qe ? mins >= qs || mins < qe : mins >= qs && mins < qe;

  async function getSettings() {
    return prisma.familySetting.upsert({ where: { id: 1 }, create: { id: 1 }, update: {} });
  }

  // ----------------------------------------------------------------- planning

  /// Every reminder whose send time falls in [from, to]. Sends nothing.
  async function plan(from, to) {
    const s = await getSettings();
    const qs = parseHHMM(s.quietStart, 21 * 60 + 30);
    const qe = parseHHMM(s.quietEnd, 6 * 60 + 30);
    const horizon = new Date(to.getTime() + MAX_LEAD * MIN);

    const members = await prisma.familyMember.findMany({ select: { id: true, name: true, role: true } });
    const everyone = members.map((m) => m.id);
    const parents = members.filter((m) => m.role === "PARENT").map((m) => m.id);
    const nameOf = (id) => members.find((m) => m.id === id)?.name || "Someone";

    // A follow-up that lands overnight waits for the morning.
    const outOfQuiet = (d) => {
      const m = minutesOfDay(d);
      return inQuiet(m, qs, qe) ? new Date(d.getTime() + ((qe - m + 1440) % 1440) * MIN) : d;
    };
    const inWindow = (d) => d && d >= from && d <= to;

    // When to send, after the lead time and quiet hours. Null = no reminder.
    // changedAt: when the item was added or last edited. If that was after
    // the normal send time, remind straight away - something added at short
    // notice ("pick Jack up at 4", entered at 3:50) needs it most.
    const sendTimeFor = (start, reminderMins, changedAt) => {
      const lead = reminderMins ?? s.reminderLeadMins;
      if (lead < 0) return null;
      let sendAt = new Date(start.getTime() - Math.min(lead, MAX_LEAD) * MIN);
      if (changedAt && changedAt > sendAt && changedAt < start) sendAt = new Date(changedAt);
      const m = minutesOfDay(sendAt);
      if (inQuiet(m, qs, qe) && !inQuiet(minutesOfDay(start), qs, qe)) {
        sendAt = new Date(sendAt.getTime() + ((qe - m + 1440) % 1440) * MIN);
        if (sendAt > start) sendAt = start;
      }
      return sendAt;
    };

    const out = [];

    // Events - one-offs in range, plus every series that could have an
    // occurrence in range. Moved/cancelled single occurrences are a later job.
    const events = await prisma.event.findMany({
      where: {
        cancelled: false,
        allDay: false,
        recurrenceParentId: null,
        OR: [
          { recurrenceRule: null, startsAt: { gte: from, lte: horizon } },
          { recurrenceRule: { not: null }, startsAt: { lte: horizon } },
        ],
      },
      include: WITH_VISIBILITY,
    });

    for (const occ of expandEvents(events, from, horizon)) {
      const start = new Date(occ.startsAt);
      if (start < from || start > horizon) continue;
      const shown = reduceEvent(occ);
      if (!shown || shown.busy) continue;
      const sendAt = sendTimeFor(start, occ.reminderMins, occ.updatedAt ? new Date(occ.updatedAt) : null);
      if (!sendAt || sendAt < from || sendAt > to) continue;
      out.push({
        type: "EVENT",
        itemId: occ.seriesId ?? occ.id,
        title: occ.title,
        location: occ.location || null,
        start,
        sendAt,
        due: false,
        memberIds: occ.memberId ? [occ.memberId] : everyone,
      });
    }

    // Tasks - open, one-off, assigned, with a time. Looks back far enough to
    // follow up ones whose time has passed without being ticked off.
    const since = new Date(from.getTime() - ESCALATE_MINS * MIN);
    const tasks = await prisma.task.findMany({
      where: {
        status: "OPEN",
        recurrenceRule: null,
        memberId: { not: null },
        /* A plan's tasks get no reminder of their own - the plan's owner gets
           one "your plan needs attention" a day instead (below). */
        eventId: null,
        parentId: null,
        AND: [{ OR: [{ ideaId: null }, { idea: { isPlan: false } }] }],
        OR: [
          { scheduledFor: { gte: since, lte: horizon } },
          { scheduledFor: null, dueAt: { gte: since, lte: horizon } },
        ],
      },
    });

    for (const t of tasks) {
      const start = t.scheduledFor ?? t.dueAt;
      const base = {
        type: "TASK", itemId: t.id, title: t.title, location: null, start,
        due: !t.scheduledFor, owner: nameOf(t.memberId),
      };

      /* Due by a day, but nobody has said when they will do it: a heads-up
         at 7 pm the night before (time to pack the library books) and again
         at 8 am on the day. Moving it to a set time switches to the normal
         reminder, nudge and parent follow-up below. */
      if (!t.scheduledFor) {
        if ((t.reminderMins ?? s.reminderLeadMins) < 0) continue;
        const dayStart = new Date(t.dueAt.getTime() - minutesOfDay(t.dueAt) * MIN);
        const eveAt = new Date(dayStart.getTime() - 5 * 60 * MIN);       // 7 pm the day before
        const morningAt = new Date(dayStart.getTime() + 8 * 60 * MIN);   // 8 am on the day
        if (inWindow(eveAt) && eveAt > (t.createdAt || 0)) {
          out.push({ ...base, stage: "eve", sendAt: eveAt, memberIds: [t.memberId] });
        }
        if (inWindow(morningAt)) out.push({ ...base, stage: "morning", sendAt: morningAt, memberIds: [t.memberId] });
        continue;
      }

      // 1. Before: the ordinary reminder.
      const remindAt = sendTimeFor(start, t.reminderMins, t.updatedAt);
      if (inWindow(remindAt)) out.push({ ...base, stage: "remind", sendAt: remindAt, memberIds: [t.memberId] });

      // Follow-ups only for things a reminder was wanted for.
      if ((t.reminderMins ?? s.reminderLeadMins) < 0) continue;

      // 2. At the time, still open: nudge the owner.
      const nudgeAt = outOfQuiet(start);
      if (inWindow(nudgeAt)) out.push({ ...base, stage: "nudge", sendAt: nudgeAt, memberIds: [t.memberId] });

      // 3. An hour on, still open: tell the parents (not the owner twice).
      const escalateAt = outOfQuiet(new Date(start.getTime() + ESCALATE_MINS * MIN));
      const tellParents = parents.filter((id) => id !== t.memberId);
      if (tellParents.length && inWindow(escalateAt)) {
        out.push({ ...base, stage: "escalate", sendAt: escalateAt, memberIds: tellParents });
      }
    }

    /* Plans: one nudge a day at 8 am to whoever owns the plan, when any of
       its open tasks or sub-tasks are due by the end of today. A big plan
       (Christmas dinner, thirty items) is the owner's to work through in the
       planning window, so it does not ping item by item. */
    const dayStart = (d) => new Date(d.getTime() - minutesOfDay(d) * MIN - (d.getSeconds() * 1000 + d.getMilliseconds()));
    const today = dayStart(to);
    const planAt = new Date(today.getTime() + 8 * 60 * MIN);
    if (inWindow(planAt)) {
      const endOfToday = new Date(today.getTime() + 1440 * MIN);
      const pending = await prisma.task.findMany({
        where: {
          status: "OPEN",
          OR: [{ dueAt: { lt: endOfToday } }, { scheduledFor: { lt: endOfToday } }],
          AND: [{ OR: [
            { eventId: { not: null } },
            { idea: { isPlan: true } },
            { parent: { OR: [{ eventId: { not: null } }, { idea: { isPlan: true } }] } },
          ] }],
        },
        include: {
          event: true, idea: true,
          parent: { include: { event: true, idea: true } },
        },
      });
      const plans = new Map();
      for (const t of pending) {
        const event = t.event || t.parent?.event || null;
        const idea = event ? null : (t.idea || t.parent?.idea || null);
        if (!event && !idea) continue;
        const key = event ? `e${event.id}` : `i${idea.id}`;
        const p = plans.get(key) || {
          type: event ? "EVENT" : "TASK",
          // An undated plan has no event; its idea id is kept negative so it
          // cannot collide with a real task in the reminder log.
          itemId: event ? event.id : -idea.id,
          url: event ? `/?plan=event-${event.id}` : `/?plan=idea-${idea.id}`,
          title: (event || idea).title,
          owners: event ? (event.memberId ? [event.memberId] : parents) : (idea.authorId ? [idea.authorId] : parents),
          count: 0,
        };
        p.count++;
        plans.set(key, p);
      }
      for (const p of plans.values()) {
        out.push({
          type: p.type, itemId: p.itemId, title: p.title, location: null, start: today,
          sendAt: planAt, due: true, stage: "plan", count: p.count, url: p.url, memberIds: p.owners,
        });
      }
    }

    return out.sort((a, b) => a.sendAt - b.sendAt);
  }

  // ------------------------------------------------------------------ wording

  /// "In 30 minutes · at 4:30 pm · Oval 3". Worked out from the real time
  /// left, so a reminder held over quiet hours does not say "in 30 minutes".
  function payloadFor(r, now) {
    const url = r.url || (r.type === "TASK" ? `/?task=${r.itemId}` : `/?event=${r.itemId}`);
    const tag = `rem-${r.stage || "remind"}-${r.type}-${r.itemId}-${r.start.toISOString()}`;
    if (r.stage === "plan") {
      return {
        title: `${r.title}: needs attention`,
        body: `${r.count} item${r.count === 1 ? "" : "s"} due or overdue. Open the plan to work through ${r.count === 1 ? "it" : "them"}.`,
        url, tag,
      };
    }
    if (r.stage === "eve") {
      return { title: `Tomorrow: ${r.title}`, body: "Due tomorrow. Done already, or when will you do it?", url, tag };
    }
    if (r.stage === "morning") {
      return { title: `Today: ${r.title}`, body: "Due today. Done, or when will you do it?", url, tag };
    }
    if (r.stage === "nudge") {
      return { title: `Still to do: ${r.title}`, body: `It was on for ${clock(r.start)}. Done, or later?`, url, tag };
    }
    if (r.stage === "escalate") {
      return { title: `Not done yet: ${r.title}`, body: `${r.owner}'s · was on for ${clock(r.start)}`, url, tag };
    }
    const left = Math.round((r.start - now) / MIN);
    const when =
      left <= 1 ? "Now"
        : left < 60 ? `In ${left} minutes`
          : left < 120 ? "In about an hour"
            : `${dayKey(r.start) === dayKey(now) ? "Today" : "Tomorrow"}`;
    const verb = r.due ? "due" : left <= 1 ? "starting" : "at";
    const bits = [when, `${verb} ${clock(r.start)}`];
    if (r.location) bits.push(r.location);
    return {
      title: r.title,
      body: bits.join(" · "),
      url,
      tag,
    };
  }

  // ------------------------------------------------------------------ sending

  let running = false;

  async function tick() {
    if (running) return { skipped: "already running" };
    running = true;
    const now = new Date();
    const summary = { due: 0, sent: 0, alreadySent: 0, failed: 0 };
    try {
      const due = await plan(new Date(now.getTime() - CATCH_UP_MS), now);
      summary.due = due.length;
      for (const r of due) {
        for (const memberId of r.memberIds) {
          try {
            await prisma.reminderLog.create({
              data: {
                memberId, itemType: r.type, itemId: r.itemId,
                occursAt: new Date(r.start.getTime() + (STAGE_MS[r.stage] || 0)),
              },
            });
          } catch (err) {
            if (err.code === "P2002") { summary.alreadySent++; continue; }
            throw err;
          }
          const res = await push.sendToMember(memberId, payloadFor(r, now));
          if (res.sent) summary.sent++; else summary.failed++;
        }
      }
      if (summary.due) console.log(JSON.stringify({ event: "reminders.tick", ...summary }));
    } catch (err) {
      console.error("reminders tick failed:", err.message);
      summary.error = err.message;
    } finally {
      running = false;
    }
    return summary;
  }

  function start() {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz !== familyTz) {
      console.warn(`reminders: server clock is ${tz}, family is ${familyTz} - recurring events may land on the wrong day. Set TZ=${familyTz}.`);
    }
    setTimeout(tick, 20 * 1000);
    setInterval(tick, TICK_MS);
    console.log(`reminders: running every ${TICK_MS / MIN} minutes (${familyTz})`);
  }

  // ------------------------------------------------------------------- routes

  const router = Router();

  router.get("/settings", async (_req, res) => {
    res.json(await getSettings());
  });

  router.patch("/settings", async (req, res) => {
    const b = req.body || {};
    const data = {};
    if (b.reminderLeadMins !== undefined) {
      const n = Number(b.reminderLeadMins);
      if (!Number.isInteger(n) || n < 0 || n > MAX_LEAD) return res.status(400).json({ error: "Lead time must be 0 to 1440 minutes" });
      data.reminderLeadMins = n;
    }
    for (const k of ["quietStart", "quietEnd"]) {
      if (b[k] !== undefined) {
        if (parseHHMM(b[k], null) === null) return res.status(400).json({ error: `${k} must be HH:MM` });
        data[k] = String(b[k]).trim().padStart(5, "0");
      }
    }
    if (b.homeArea !== undefined) {
      const v = String(b.homeArea || "").trim().replace(/\s+/g, " ").slice(0, 80);
      data.homeArea = v || null;
    }
    await getSettings();
    res.json(await prisma.familySetting.update({ where: { id: 1 }, data }));
  });

  router.get("/upcoming", async (req, res) => {
    const hours = Math.min(Math.max(Number(req.query.hours) || 24, 1), 168);
    const now = new Date();
    const items = await plan(now, new Date(now.getTime() + hours * 60 * MIN));
    const names = new Map((await prisma.familyMember.findMany()).map((m) => [m.id, m.name]));
    res.json(items.map((r) => ({
      type: r.type,
      stage: r.stage || "remind",
      itemId: r.itemId,
      title: r.title,
      who: r.memberIds.map((id) => names.get(id)),
      startsAt: r.start,
      sendAt: r.sendAt,
      starts: `${dayKey(r.start)} ${clock(r.start)}`,
      sends: `${dayKey(r.sendAt)} ${clock(r.sendAt)}`,
    })));
  });

  router.post("/run", async (_req, res) => {
    res.json(await tick());
  });

  return { router, start, tick, plan };
}