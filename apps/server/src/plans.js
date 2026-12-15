import express from "express";
import { visibleTo, zonedToUtc } from "./ideas.js";

/* Plans: an event with its own task list. Shared by Jade and the ChatGPT
   connector so "add it to the Christmas dinner plan" finds the same event
   whichever way it was asked. */

/// The event a spoken name most likely means: one the family can see in
/// full, whose title contains the words, soonest upcoming first. Null if none.
export async function findPlanEvent(prisma, name) {
  const words = String(name || "").trim();
  if (!words) return null;
  const candidates = await prisma.event.findMany({
    where: { cancelled: false, title: { contains: words, mode: "insensitive" } },
    include: { calendar: true },
    orderBy: { startsAt: "asc" },
    take: 20
  });
  const open = candidates.filter((e) => {
    const vis = e.visibility === "FULL" ? (e.calendar?.defaultVisibility || "FULL") : e.visibility;
    return vis === "FULL";
  });
  const since = Date.now() - 86400000;
  return open.find((e) => e.endsAt.getTime() >= since) || open[open.length - 1] || null;
}

/* A plan's unfinished tasks travel with their event: move the event two
   days later and they move two days later, keeping their spacing ("first
   coat Monday, second coat Thursday"). Ticked-off ones stay put, and
   nothing lands in the past. Here rather than in the browser, so it holds
   however the event was moved - drag, Date box, Jade or ChatGPT. */
export async function shiftPlanTasks(prisma, before, after) {
  const delta = after.startsAt.getTime() - before.startsAt.getTime();
  if (!delta) return;
  const tasks = await prisma.task.findMany({ where: { eventId: after.id, status: { not: "DONE" } } });
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const move = (d) => {
    if (!d) return d;
    const x = new Date(d.getTime() + delta);
    return x < today ? new Date(Math.max(d.getTime(), today.getTime())) : x;
  };
  for (const t of tasks) {
    await prisma.task.update({
      where: { id: t.id },
      data: { dueAt: move(t.dueAt), scheduledFor: move(t.scheduledFor) }
    }).catch(() => {});
  }
}

/* ===================================================================== */
/* Plans with three levels (15 Dec 2026)                                   */
/*                                                                         */
/*   1. The plan       - an event (gold frame on the calendar), or, with   */
/*                       no date yet, an idea marked isPlan.               */
/*   2. Its tasks      - Task.eventId (or Task.ideaId) - shown when the    */
/*                       event is clicked on the calendar.                 */
/*   3. Sub-tasks      - Task.parentId - only in the planning window.      */
/*                                                                         */
/* Any level can carry notes. A plan's tasks stay off the Tasks board and  */
/* get no reminders of their own - the owner gets one daily nudge          */
/* (reminders.js).                                                         */
/* ===================================================================== */


const clip = (s, n) => String(s ?? "").trim().slice(0, n);
const ymd = (s) => (/^\d{4}-\d{2}-\d{2}$/.test(String(s || "").trim()) ? String(s).trim() : null);
const hhmm = (s) => {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(s || "").trim());
  return m && +m[1] < 24 && +m[2] < 60 ? `${m[1].padStart(2, "0")}:${m[2]}` : null;
};

export function createPlans({ prisma, familyTz, notify = async () => {} }) {
  async function findPerson(name) {
    const n = String(name || "").trim().toLowerCase();
    if (!n) return null;
    const all = await prisma.familyMember.findMany();
    return all.find((m) => m.name.toLowerCase() === n) || all.find((m) => m.name.toLowerCase().startsWith(n)) || null;
  }
  async function unallocated() {
    return (await prisma.taskList.findFirst({ where: { name: "Unallocated" } }))?.id ?? null;
  }
  async function calendarFor(memberId) {
    return (memberId && await prisma.calendar.findFirst({ where: { memberId, defaultVisibility: "FULL" }, orderBy: { id: "asc" } })) ||
      await prisma.calendar.findFirst({ where: { memberId: null }, orderBy: { id: "asc" } });
  }

  /// The full outline of one plan, or null if it isn't there or isn't theirs to see.
  async function outline({ eventId, ideaId }, viewer) {
    let owner;
    if (eventId) {
      const e = await prisma.event.findUnique({ where: { id: Number(eventId) }, include: { member: true } });
      if (!e || e.cancelled) return null;
      owner = { kind: "event", id: e.id, title: e.title, startsAt: e.startsAt, endsAt: e.endsAt, allDay: e.allDay,
                notes: e.notes ?? null, member: e.member ? { id: e.member.id, name: e.member.name } : null };
    } else {
      const i = await prisma.idea.findUnique({ where: { id: Number(ideaId) }, include: { author: true } });
      if (!i || !visibleTo(i, viewer)) return null;
      owner = { kind: "idea", id: i.id, title: i.title, notes: i.summary ?? null, visibility: i.visibility,
                member: i.author ? { id: i.author.id, name: i.author.name } : null };
    }
    const tasks = await prisma.task.findMany({
      where: { parentId: null, ...(owner.kind === "event" ? { eventId: owner.id } : { ideaId: owner.id }) },
      include: { member: true, children: { include: { member: true }, orderBy: [{ position: "asc" }, { id: "asc" }] } },
      orderBy: [{ position: "asc" }, { id: "asc" }]
    });
    return { owner, tasks };
  }

  /* --------------------------------------------------------------- write */

  /// Saves a whole plan in one go (ChatGPT in the car, or Jade). With a date
  /// it lands on the calendar; without one it waits in the person's ideas.
  async function savePlan(a, me) {
    const title = clip(a.title, 200);
    if (!title) return "A plan needs a title.";
    const tasks = Array.isArray(a.tasks) ? a.tasks.slice(0, 60) : [];
    const date = ymd(a.date);
    const time = hhmm(a.start_time);
    const owner = a.person ? await findPerson(a.person) : null;
    if (a.person && !owner) return `There is nobody called ${a.person} in this family.`;
    const listId = await unallocated();

    let link, where;
    if (date) {
      const calendar = await calendarFor(owner?.id);
      if (!calendar) return "There is no family calendar to put it on.";
      const startsAt = zonedToUtc(date, time || "00:00", familyTz);
      const minutes = time ? Math.max(15, Math.min(1440, Number(a.duration_minutes) || 60)) : 1440;
      const event = await prisma.event.create({
        data: {
          title, startsAt, endsAt: new Date(startsAt.getTime() + minutes * 60000 - (time ? 0 : 60000)), allDay: !time,
          notes: a.notes ? clip(a.notes, 4000) : null,
          memberId: owner?.id ?? null, calendarId: calendar.id, timeZone: familyTz
        }
      });
      link = { eventId: event.id };
      where = `on the calendar for ${date}${time ? ` at ${time}` : ""}`;
    } else {
      const idea = await prisma.idea.create({
        data: {
          title, isPlan: true, status: "PLANNED", visibility: "PRIVATE", authorId: me?.id ?? null,
          shortLine: clip(`Plan · ${tasks.length} task${tasks.length === 1 ? "" : "s"}: ${tasks.map((t) => t.title).join(", ")}`, 160),
          summary: a.notes ? clip(a.notes, 4000) : null
        }
      });
      link = { ideaId: idea.id };
      where = "in the ideas board (no date yet, private to them)";
    }

    let count = 0, subCount = 0;
    for (const [i, t] of tasks.entries()) {
      if (!clip(t?.title, 200)) continue;
      const who = t.person ? await findPerson(t.person) : null;
      const due = ymd(t.date);
      const parent = await prisma.task.create({
        data: {
          title: clip(t.title, 200), notes: t.notes ? clip(t.notes, 2000) : null, listId, position: i,
          memberId: who?.id ?? null, dueAt: due ? zonedToUtc(due, "09:00", familyTz) : null, ...link
        }
      });
      count++;
      const subs = Array.isArray(t.subtasks) ? t.subtasks.slice(0, 40) : [];
      for (const [j, st] of subs.entries()) {
        if (!clip(st?.title, 200)) continue;
        const sw = st.person ? await findPerson(st.person) : null;
        await prisma.task.create({
          data: { title: clip(st.title, 200), notes: st.notes ? clip(st.notes, 2000) : null, listId, position: j,
                  memberId: sw?.id ?? null, parentId: parent.id }
        });
        subCount++;
      }
    }
    if (link.eventId) {
      await notify({ title: `New plan: ${title}`, body: `Added by ${me?.name || "someone"}.`, kind: "CHANGE",
                     authorId: me?.id ?? null, entity: "EVENT", entityId: link.eventId });
    }
    return `Saved the plan "${title}" ${where}: ${count} task${count === 1 ? "" : "s"} and ${subCount} sub-task${subCount === 1 ? "" : "s"}.`;
  }

  /// Gives an undated plan (an idea) a date: it becomes the plan event and
  /// its tasks move across with everything under them.
  async function schedule({ ideaId, date, time, memberId, durationMins }, me) {
    const idea = await prisma.idea.findUnique({ where: { id: Number(ideaId) } });
    if (!idea || !idea.isPlan) return { error: "That isn't a plan." };
    if (!visibleTo(idea, me)) return { error: "That plan isn't yours to schedule." };
    const day = ymd(date);
    if (!day) return { error: "Pick a date." };
    const t = hhmm(time);
    const calendar = await calendarFor(memberId ? Number(memberId) : null);
    if (!calendar) return { error: "There is no family calendar to put it on." };
    const startsAt = zonedToUtc(day, t || "00:00", familyTz);
    const minutes = t ? Math.max(15, Math.min(1440, Number(durationMins) || 60)) : 1440;
    const event = await prisma.event.create({
      data: {
        title: idea.title, startsAt, endsAt: new Date(startsAt.getTime() + minutes * 60000 - (t ? 0 : 60000)), allDay: !t,
        notes: idea.summary, memberId: memberId ? Number(memberId) : null, calendarId: calendar.id, timeZone: familyTz
      }
    });
    await prisma.task.updateMany({ where: { ideaId: idea.id, parentId: null }, data: { eventId: event.id, ideaId: null } });
    await prisma.idea.update({ where: { id: idea.id }, data: { status: "DONE", isPlan: false } });
    await notify({ title: `New plan: ${idea.title}`, body: `Put on the calendar by ${me?.name || "someone"}.`, kind: "CHANGE",
                   authorId: me?.id ?? null, entity: "EVENT", entityId: event.id });
    return { eventId: event.id };
  }

  /* --------------------------------------------------- ChatGPT connector */

  async function findPlan(words, me) {
    const w = String(words || "").trim();
    if (!w) return null;
    const event = await findPlanEvent(prisma, w);
    if (event) return { eventId: event.id };
    const ideas = await prisma.idea.findMany({
      where: { isPlan: true, title: { contains: w, mode: "insensitive" } }, orderBy: { updatedAt: "desc" }
    });
    const idea = ideas.find((i) => visibleTo(i, me));
    return idea ? { ideaId: idea.id } : null;
  }

  async function getPlanText(a, me) {
    const which = await findPlan(a.plan, me);
    if (!which) return `No plan called "${a.plan}" found.`;
    const o = await outline(which, me);
    if (!o) return `No plan called "${a.plan}" found.`;
    const fmt = (d) => new Intl.DateTimeFormat("en-AU", { timeZone: familyTz, weekday: "short", day: "numeric", month: "short" }).format(d);
    const head = o.owner.kind === "event"
      ? `Plan: ${o.owner.title} - on the calendar ${fmt(o.owner.startsAt)}${o.owner.member ? ` (${o.owner.member.name})` : ""}`
      : `Plan: ${o.owner.title} - no date yet (in ideas)`;
    const tick = (t) => (t.status === "DONE" ? "[x]" : "[ ]");
    const lines = [head];
    if (o.owner.notes) lines.push(`Notes: ${o.owner.notes}`);
    for (const t of o.tasks) {
      lines.push(`${tick(t)} [task ${t.id}] ${t.title}${t.member ? ` (${t.member.name})` : ""}${t.dueAt ? ` - by ${fmt(t.dueAt)}` : ""}${t.notes ? ` - note: ${t.notes}` : ""}`);
      for (const c of t.children) lines.push(`    ${tick(c)} [task ${c.id}] ${c.title}${c.member ? ` (${c.member.name})` : ""}${c.notes ? ` - note: ${c.notes}` : ""}`);
    }
    if (!o.tasks.length) lines.push("(no tasks yet)");
    return lines.join("\n");
  }

  /// Adds tasks (and sub-tasks) to a plan that already exists. A task whose
  /// title matches one already there gets the new sub-tasks under it.
  async function addToPlan(a, me) {
    const which = await findPlan(a.plan, me);
    if (!which) return `No plan called "${a.plan}" found.`;
    const o = await outline(which, me);
    if (!o) return `No plan called "${a.plan}" found.`;
    const listId = await unallocated();
    const link = which.eventId ? { eventId: which.eventId } : { ideaId: which.ideaId };
    let added = 0, subs = 0, pos = o.tasks.length;
    for (const t of (Array.isArray(a.tasks) ? a.tasks : []).slice(0, 60)) {
      const name = clip(t?.title, 200);
      if (!name) continue;
      let parent = o.tasks.find((x) => x.title.toLowerCase() === name.toLowerCase());
      if (!parent) {
        const who = t.person ? await findPerson(t.person) : null;
        const due = ymd(t.date);
        parent = await prisma.task.create({ data: {
          title: name, notes: t.notes ? clip(t.notes, 2000) : null, listId, position: pos++,
          memberId: who?.id ?? null, dueAt: due ? zonedToUtc(due, "09:00", familyTz) : null, ...link
        } });
        parent.children = [];
        added++;
      }
      let sp = parent.children.length;
      for (const st of (Array.isArray(t.subtasks) ? t.subtasks : []).slice(0, 40)) {
        if (!clip(st?.title, 200)) continue;
        const sw = st.person ? await findPerson(st.person) : null;
        await prisma.task.create({ data: { title: clip(st.title, 200), notes: st.notes ? clip(st.notes, 2000) : null,
          listId, position: sp++, memberId: sw?.id ?? null, parentId: parent.id } });
        subs++;
      }
    }
    return `Added ${added} task${added === 1 ? "" : "s"} and ${subs} sub-task${subs === 1 ? "" : "s"} to "${o.owner.title}".`;
  }

  async function schedulePlanText(a, me) {
    const which = await findPlan(a.plan, me);
    if (!which) return `No plan called "${a.plan}" found.`;
    if (which.eventId) return "That plan is already on the calendar - use update_event to move it.";
    const who = a.person ? await findPerson(a.person) : null;
    if (a.person && !who) return `There is nobody called ${a.person} in this family.`;
    const r = await schedule({ ideaId: which.ideaId, date: a.date, time: a.start_time, memberId: who?.id, durationMins: a.duration_minutes }, me);
    return r.error || `Put on the calendar for ${a.date}${a.start_time ? ` at ${a.start_time}` : ""}, with all its tasks. The family has been told.`;
  }

  /* -------------------------------------------------------------- routes */

  const router = express.Router();
  router.get("/outline", async (req, res) => {
    const o = await outline({ eventId: req.query.event, ideaId: req.query.idea }, req.me);
    if (!o) return res.status(404).json({ error: "No such plan" });
    res.json(o);
  });
  router.post("/schedule", async (req, res) => {
    const r = await schedule(req.body || {}, req.me);
    if (r.error) return res.status(400).json(r);
    res.json(r);
  });
  router.post("/start", async (req, res) => {
    // A blank undated plan from the app ("New plan" in Ideas).
    const title = clip(req.body?.title, 200);
    if (!title) return res.status(400).json({ error: "Give the plan a name." });
    const idea = await prisma.idea.create({ data: {
      title, isPlan: true, status: "PLANNED", visibility: "PRIVATE", authorId: req.me?.id ?? null, shortLine: "Plan"
    } });
    res.status(201).json({ ideaId: idea.id });
  });

  return { router, outline, savePlan, getPlanText, addToPlan, schedulePlanText };
}

export const PLAN_TOOLS = [
  {
    name: "save_plan",
    title: "Save a plan",
    description:
      "Save a whole plan in one go - e.g. Christmas dinner, a trip, painting the deck - after talking it through. " +
      "A plan has at most THREE levels: the plan itself, its tasks, and sub-tasks under a task. Nothing deeper: " +
      "fold any finer detail into that item's notes. When the person asks to hear the plan back, read it in this " +
      "same shape. Get a clear yes before saving. With a date it goes on the calendar as a plan; with no date it " +
      "waits privately in their ideas until they give it one (schedule_plan).",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "e.g. \"Christmas dinner\"" },
        date: { type: "string", description: "YYYY-MM-DD - only if they gave one" },
        start_time: { type: "string", description: "HH:MM 24 hour - leave out for all day" },
        duration_minutes: { type: "number" },
        person: { type: "string", description: "Whose plan it is (first name); leave out for the family" },
        notes: { type: "string", description: "Anything about the plan as a whole" },
        tasks: {
          type: "array",
          description: "Level 2 - the main tasks",
          items: {
            type: "object",
            properties: {
              title: { type: "string" },
              person: { type: "string", description: "First name of who does it" },
              date: { type: "string", description: "YYYY-MM-DD to have it done by" },
              notes: { type: "string" },
              subtasks: {
                type: "array",
                description: "Level 3 - the steps under this task. The last level.",
                items: {
                  type: "object",
                  properties: {
                    title: { type: "string" },
                    person: { type: "string" },
                    notes: { type: "string" }
                  },
                  required: ["title"]
                }
              }
            },
            required: ["title"]
          }
        }
      },
      required: ["title", "tasks"]
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  },
  {
    name: "get_plan",
    title: "Read a plan",
    description: "Read back a plan - its tasks, sub-tasks, who has what, and what is ticked off. Use for \"read me the Christmas plan\" and before changing one.",
    inputSchema: { type: "object", properties: { plan: { type: "string", description: "A few words of its name" } }, required: ["plan"] },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: "add_to_plan",
    title: "Add to a plan",
    description:
      "Add tasks or sub-tasks to a plan that already exists. To add sub-tasks under an existing task, repeat that " +
      "task's exact title with the new subtasks. Still three levels at most. To tick off or change one item, use " +
      "complete_task / update_task with the number from get_plan.",
    inputSchema: {
      type: "object",
      properties: {
        plan: { type: "string", description: "A few words of the plan's name" },
        tasks: { type: "array", items: { type: "object", properties: {
          title: { type: "string" }, person: { type: "string" }, date: { type: "string" }, notes: { type: "string" },
          subtasks: { type: "array", items: { type: "object", properties: { title: { type: "string" }, person: { type: "string" }, notes: { type: "string" } }, required: ["title"] } }
        }, required: ["title"] } }
      },
      required: ["plan", "tasks"]
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  },
  {
    name: "schedule_plan",
    title: "Put a plan on the calendar",
    description: "Give a plan that has no date yet (it is waiting in their ideas) a date, so it goes on the calendar with all its tasks.",
    inputSchema: {
      type: "object",
      properties: {
        plan: { type: "string" },
        date: { type: "string", description: "YYYY-MM-DD" },
        start_time: { type: "string", description: "HH:MM, leave out for all day" },
        duration_minutes: { type: "number" },
        person: { type: "string", description: "Whose plan; leave out for the family" }
      },
      required: ["plan", "date"]
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  }
];
