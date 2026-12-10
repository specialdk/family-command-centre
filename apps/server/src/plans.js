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
