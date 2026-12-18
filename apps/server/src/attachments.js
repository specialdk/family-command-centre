import express, { Router } from "express";
import { visibleTo } from "./ideas.js";
import { reduceEvent, WITH_VISIBILITY } from "./visibility.js";

/* Attachments (item 1, 18 Dec 2026) - files on a task, an event or a
   workspace. Anyone in the family can add one; they are kept when the task is
   done, and go only when their task, event or workspace is deleted.

   Files live in the database (the Attachment table), so there is nothing
   extra to set up on Railway or hand over to Rhian.

   Who can see a file is who can see what it is on:
   - a workspace's files follow the workspace's visibility (private ideas
     stay private);
   - an event's files only for those who see the event in full - not on a
     "Busy" or private event;
   - a task's files for the family, as tasks are.

   Gmail (next step) will add files through addFile() with origin "gmail". */

export const MAX_BYTES = 15 * 1024 * 1024;
const ALLOWED = /^(application\/pdf|image\/(png|jpe?g|gif|webp|heic|heif)|text\/(plain|csv)|application\/(msword|vnd\.openxmlformats-officedocument\.[\w.]+|vnd\.ms-excel|rtf|zip)|message\/rfc822)$/i;
const EXT_TYPES = {
  pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  heic: "image/heic", txt: "text/plain", csv: "text/csv", doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  eml: "message/rfc822"
};
/* Shown in the browser rather than downloaded: only kinds a browser can't be
   tricked into running as a page. */
const INLINE = /^(application\/pdf|image\/(png|jpe?g|gif|webp)|text\/plain)$/i;

const cleanName = (s) => String(s || "file").replace(/[\\/\r\n"]/g, "_").replace(/\s+/g, " ").trim().slice(0, 150) || "file";
export const typeFor = (name, given) => {
  const g = String(given || "").split(";")[0].trim().toLowerCase();
  if (ALLOWED.test(g)) return g;
  const ext = String(name || "").split(".").pop().toLowerCase();
  return EXT_TYPES[ext] || null;
};

const SUMMARY = { id: true, fileName: true, mimeType: true, size: true, taskId: true, eventId: true, ideaId: true,
                  origin: true, emailFrom: true, emailSubject: true, createdAt: true, addedBy: { select: { id: true, name: true } } };

export function createAttachments({ prisma }) {
  /* Can this person see the thing a file is on? */
  async function canSee(target, me) {
    if (target.ideaId) {
      const i = await prisma.idea.findUnique({ where: { id: target.ideaId } });
      return Boolean(i && visibleTo(i, me));
    }
    if (target.eventId) {
      const e = await prisma.event.findUnique({ where: { id: target.eventId }, include: WITH_VISIBILITY });
      if (!e) return false;
      if (e.memberId && e.memberId === me?.id) return true;
      const shown = reduceEvent(e);
      return Boolean(shown && !shown.busy);
    }
    if (target.taskId) return Boolean(await prisma.task.findUnique({ where: { id: target.taskId }, select: { id: true } }));
    return false;
  }

  const targetOf = (q) => {
    const n = (v) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : null);
    const t = { taskId: n(q.taskId), eventId: n(q.eventId), ideaId: n(q.ideaId) };
    return [t.taskId, t.eventId, t.ideaId].filter(Boolean).length === 1 ? t : null;
  };

  /* Used by the upload route now, and by the Gmail import later. */
  async function addFile(target, { fileName, mimeType, data, addedById = null, origin = "upload", emailFrom = null, emailSubject = null }) {
    const type = typeFor(fileName, mimeType);
    if (!type) return { error: "That kind of file can't be attached. PDFs, pictures, Word, Excel and text files can." };
    if (!data?.length) return { error: "The file is empty." };
    if (data.length > MAX_BYTES) return { error: `Too big - files can be up to ${MAX_BYTES / 1024 / 1024} MB.` };
    const a = await prisma.attachment.create({
      data: { ...target, fileName: cleanName(fileName), mimeType: type, size: data.length, data,
              addedById, origin, emailFrom: emailFrom ? String(emailFrom).slice(0, 200) : null,
              emailSubject: emailSubject ? String(emailSubject).slice(0, 300) : null },
      select: SUMMARY
    });
    return { attachment: a };
  }

  const router = Router();

  // List: GET /api/attachments?taskId=5  (no file contents)
  router.get("/", async (req, res) => {
    const target = targetOf(req.query);
    if (!target) return res.status(400).json({ error: "Say which task, event or workspace." });
    if (!(await canSee(target, req.me))) return res.status(404).json({ error: "That isn't here." });
    res.json(await prisma.attachment.findMany({ where: target, select: SUMMARY, orderBy: { createdAt: "asc" } }));
  });

  // Upload: POST /api/attachments?taskId=5&name=slip.pdf  with the file as the body
  router.post("/", express.raw({ type: () => true, limit: MAX_BYTES + 1024 }), async (req, res) => {
    const target = targetOf(req.query);
    if (!target) return res.status(400).json({ error: "Say which task, event or workspace." });
    if (!(await canSee(target, req.me))) return res.status(404).json({ error: "That isn't here." });
    const r = await addFile(target, {
      fileName: req.query.name, mimeType: req.get("content-type"),
      data: Buffer.isBuffer(req.body) ? req.body : null, addedById: req.me?.id ?? null
    });
    if (r.error) return res.status(400).json({ error: r.error });
    res.json(r.attachment);
  });

  // Open or download: GET /api/attachments/12/file  (?download=1 to save it)
  router.get("/:id/file", async (req, res) => {
    const a = await prisma.attachment.findUnique({ where: { id: Number(req.params.id) } });
    if (!a || !(await canSee({ taskId: a.taskId, eventId: a.eventId, ideaId: a.ideaId }, req.me))) {
      return res.status(404).json({ error: "That file isn't here." });
    }
    const inline = INLINE.test(a.mimeType) && !req.query.download;
    res.set("Content-Type", a.mimeType);
    res.set("Content-Length", String(a.size));
    res.set("Content-Disposition", `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(a.fileName)}`);
    res.set("X-Content-Type-Options", "nosniff");
    res.set("Content-Security-Policy", "sandbox");
    res.set("Cache-Control", "private, max-age=300");
    res.send(Buffer.from(a.data));
  });

  // Remove: the person who added it, or a parent.
  router.delete("/:id", async (req, res) => {
    const a = await prisma.attachment.findUnique({ where: { id: Number(req.params.id) }, select: { id: true, addedById: true, taskId: true, eventId: true, ideaId: true } });
    if (!a || !(await canSee(a, req.me))) return res.status(404).json({ error: "That file isn't here." });
    if (a.addedById !== req.me?.id && req.me?.role !== "PARENT") {
      return res.status(403).json({ error: "Only the person who added it, or a parent, can remove it." });
    }
    await prisma.attachment.delete({ where: { id: a.id } });
    res.json({ ok: true });
  });

  return { router, addFile, canSee };
}
