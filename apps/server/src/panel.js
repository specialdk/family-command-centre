import { reduceEvents, WITH_VISIBILITY } from "./visibility.js";
import { addShoppingItem, itemKey } from "./plan.js";

/* The family panel (30 Dec 2026) - a sign-in for a shared screen on the wall.

   It is nobody: no name, no assistant, no private anything. Whoever walks
   past can read it, so the server gives it only what the wall shows, and lets
   it do only what the wall does: tick a task or a routine, and add to or tick
   off the shopping list.
   Everything not listed in ALLOWED is refused, including routes added later. */

const ALLOWED = [
  ["GET",   /^\/dashboard$/],
  ["GET",   /^\/plan$/],                    // tonight's dinner
  ["GET",   /^\/recipes\/\d+\/image$/],     // and its picture
  ["PATCH", /^\/tasks\/\d+$/],
  ["PATCH", /^\/chores\/\d+$/],
  ["POST",  /^\/shopping$/],
  ["PATCH", /^\/shopping\/\d+$/]
];
export const panelMay = (method, path) => ALLOWED.some(([m, re]) => m === method && re.test(path));

const PERSON = { id: true, name: true, initials: true, colorKey: true, role: true, sortOrder: true };
const SHOP = { id: true, name: true, quantity: true, store: true, aisle: true, checked: true };
/* A plan's tasks live in the planning window, and a plan can be private. */
const inPlan = (t) => Boolean(t.eventId || t.parentId || t.idea?.isPlan);
const CHECK_AISLE = "Check you have";       // as in MealPlan.jsx
const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o[k]]));

export function createPanel({ prisma, describeRecurrence }) {
  async function dashboard(_req, res) {
    const [members, all, events, notifications, shopping] = await Promise.all([
      prisma.familyMember.findMany({ select: PERSON, orderBy: [{ sortOrder: "asc" }, { id: "asc" }] }),
      prisma.task.findMany({
        include: { member: { select: PERSON }, idea: { select: { isPlan: true } } },
        orderBy: [{ status: "asc" }, { dueAt: "asc" }, { position: "asc" }, { createdAt: "desc" }]
      }),
      prisma.event.findMany({ include: WITH_VISIBILITY, where: { cancelled: false }, orderBy: { startsAt: "asc" } }),
      /* Only notices someone wrote to the whole family. The automatic ones
         can name an event that is private. */
      prisma.notification.findMany({
        where: { kind: "FAMILY_NOTICE", memberId: null },
        include: { author: { select: PERSON } }, orderBy: { createdAt: "desc" }, take: 5
      }),
      prisma.shoppingItem.findMany({
        select: SHOP, orderBy: [{ checked: "asc" }, { position: "asc" }, { id: "asc" }]
      })
    ]);
    const TASK = ["id", "title", "status", "kind", "dueAt", "scheduledFor", "completedAt", "needsHelp", "memberId", "member"];
    res.json({
      members,
      tasks: all.filter((t) => t.kind === "TASK" && !inPlan(t)).map((t) => ({ ...pick(t, TASK), inPlan: false })),
      chores: all.filter((t) => t.kind !== "TASK").map((c) => ({
        ...pick(c, TASK), completed: c.status === "DONE", cadence: describeRecurrence(c.recurrenceRule)
      })),
      events: reduceEvents(events).map((e) => ({
        ...pick(e, ["id", "title", "startsAt", "endsAt", "allDay", "location", "recurrenceRule", "recurrenceParentId",
                    "originalStartsAt", "memberId", "busy"]),
        member: e.member ? pick(e.member, Object.keys(PERSON)) : null
      })),
      notifications: notifications.map((n) => ({ ...n, reads: [] })),
      calendars: [], taskLists: [], meals: [], shopping
    });
  }

  /* Ticks only. Says nothing about who did it: the panel does not know. */
  async function tick(req, res) {
    const id = Number(req.params.id);
    const chore = req.path.startsWith("/api/chores/");
    const done = chore ? req.body?.completed : { DONE: true, OPEN: false }[req.body?.status];
    if (typeof done !== "boolean") return res.status(400).json({ error: "The panel can only tick things off." });
    const t = await prisma.task.findUnique({ where: { id }, include: { idea: { select: { isPlan: true } } } });
    if (!t || (t.kind !== "TASK") !== chore || (!chore && inPlan(t))) return res.status(404).json({ error: "That isn't here." });
    await prisma.task.update({ where: { id }, data: { status: done ? "DONE" : "OPEN", completedAt: done ? new Date() : null } });
    await prisma.activityLog.create({
      data: { action: "task.update", entity: "Task", entityId: id, memberId: t.memberId, detail: { from: "panel" } }
    }).catch(() => {});
    res.json({ ok: true });
  }

  /* Onto the shopping list. Two people noticing the milk is one milk, and
     something waiting under "Check you have" has just been checked. */
  async function addItem(req, res) {
    const name = String(req.body?.name || "").trim();
    const key = itemKey(name);
    if (!key) return res.status(400).json({ error: "Type what you need." });
    const same = (await prisma.shoppingItem.findMany({ where: { checked: false }, select: SHOP })).filter((i) => itemKey(i.name) === key);
    const listed = same.find((i) => i.aisle !== CHECK_AISLE);
    if (listed) return res.json({ ...listed, already: true });
    if (same[0]) return res.json(await prisma.shoppingItem.update({ where: { id: same[0].id }, data: { aisle: "Pantry" }, select: SHOP }));
    const { id } = await addShoppingItem(prisma, { name });
    res.status(201).json(await prisma.shoppingItem.findUnique({ where: { id }, select: SHOP }));
  }

  async function tickItem(req, res) {
    if (typeof req.body?.checked !== "boolean") return res.status(400).json({ error: "The panel can only tick things off." });
    const { count } = await prisma.shoppingItem.updateMany({ where: { id: Number(req.params.id) }, data: { checked: req.body.checked } });
    if (!count) return res.status(404).json({ error: "That isn't on the list any more." });
    res.json({ ok: true });
  }

  return { dashboard, tick, addItem, tickItem };
}
