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
