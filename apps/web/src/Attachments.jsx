import React, { useEffect, useRef, useState } from "react";

/* Files on a task, an event or a workspace (item 1, 18 Dec 2026).
   Give exactly one of taskId, eventId, ideaId. Anyone who can see the item
   can add a file; the person who added it, or a parent, can remove it.
   Files stay when a task is done. Open shows it in a new tab (PDFs and
   pictures); other kinds download. */

const kb = (n) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const icon = (t) => (/pdf/.test(t) ? "📄" : /^image\//.test(t) ? "🖼️" : /sheet|excel|csv/.test(t) ? "📊" : /word|rtf/.test(t) ? "📝" : /rfc822/.test(t) ? "✉️" : "📎");
const day = (v) => new Intl.DateTimeFormat("en-AU", { day: "numeric", month: "short" }).format(new Date(v));

export default function Attachments({ taskId, eventId, ideaId, viewer, compact = false }) {
  const key = taskId ? `taskId=${taskId}` : eventId ? `eventId=${eventId}` : ideaId ? `ideaId=${ideaId}` : null;
  const [files, setFiles] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const input = useRef(null);

  const call = async (url, opts = {}) => {
    const res = await fetch(url, { credentials: "include", ...opts });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
    return body;
  };
  const load = async () => {
    if (!key) return;
    try { setFiles(await call(`/api/attachments?${key}`)); }
    catch (e) { setError(e.message); setFiles([]); }
  };
  useEffect(() => { load(); }, [key]);

  const upload = async (list) => {
    const picked = Array.from(list || []);
    if (!picked.length) return;
    setBusy(true); setError("");
    try {
      for (const f of picked) {
        await call(`/api/attachments?${key}&name=${encodeURIComponent(f.name)}`, {
          method: "POST", headers: { "Content-Type": f.type || "application/octet-stream" }, body: f
        });
      }
    } catch (e) { setError(e.message); }
    if (input.current) input.current.value = "";
    await load();
    setBusy(false);
  };
  const remove = async (a) => {
    if (!window.confirm(`Remove "${a.fileName}"?`)) return;
    setBusy(true); setError("");
    try { await call(`/api/attachments/${a.id}`, { method: "DELETE" }); await load(); }
    catch (e) { setError(e.message); }
    setBusy(false);
  };

  if (!key) return null;
  const isParent = viewer?.role === "PARENT";
  return (
    <div className="attachments" style={{ marginTop: compact ? 10 : 16 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
        <p className="eyebrow" style={{ margin: 0, flex: 1 }}>ATTACHMENTS{files?.length ? ` · ${files.length}` : ""}</p>
        <button type="button" className="chip-button" disabled={busy} onClick={() => input.current?.click()} style={{ padding: "4px 12px" }}>
          {busy ? "Working…" : "📎 Add file"}
        </button>
        <input ref={input} type="file" multiple hidden onChange={(e) => upload(e.target.files)}
          accept=".pdf,image/*,.doc,.docx,.xls,.xlsx,.csv,.txt,.eml" />
      </div>
      {files === null ? null : files.length === 0 ? (
        !compact && <p style={{ color: "var(--muted)", fontSize: 13, margin: "6px 0 0" }}>None yet. PDFs, pictures, Word and Excel files, up to 15 MB.</p>
      ) : (
        <ul className="attachment-list">
          {files.map((a) => (
            <li key={a.id}>
              <span aria-hidden="true">{icon(a.mimeType)}</span>
              <a href={`/api/attachments/${a.id}/file`} target="_blank" rel="noopener noreferrer" title="Open">{a.fileName}</a>
              <small>
                {[kb(a.size), a.origin === "gmail" ? `from email${a.emailFrom ? ` · ${a.emailFrom}` : ""}` : a.addedBy?.name, day(a.createdAt)].filter(Boolean).join(" · ")}
              </small>
              <a href={`/api/attachments/${a.id}/file?download=1`} className="attachment-action" title="Download">⬇</a>
              {(a.addedBy?.id === viewer?.id || isParent) && (
                <button type="button" className="attachment-action" title="Remove" onClick={() => remove(a)} disabled={busy}>✕</button>
              )}
            </li>
          ))}
        </ul>
      )}
      {error && <div className="alert" style={{ marginTop: 8 }}>{error}</div>}
    </div>
  );
}
