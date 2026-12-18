import React, { useRef, useState } from "react";
import "./richtext.css";

/* Rich text for Workspaces (17 Dec 2026).

   Stored as Markdown, because that is what ChatGPT writes and reads, so
   formatting survives whoever adds to it - a person in the app, Jade or
   ChatGPT. Supported: # headings (three levels), **bold**, *italic*,
   - bullets, 1. numbered lists, [links](https://...), `code`, paragraphs and
   blank-line spacing.

   Rendered straight to React elements - never as HTML - so nothing typed
   or pasted can run in the page. Links open in a new tab and only for
   http(s) and mailto addresses. */

const SAFE_URL = /^(https?:\/\/|mailto:)/i;

/* Inline: **bold**, *italic* / _italic_, `code`, [text](url), bare https links. */
function inline(text, key = "i") {
  const out = [];
  const re = /(\*\*([^*]+)\*\*)|(\*([^*\s][^*]*)\*)|((?<![A-Za-z0-9])_([^_\s][^_]*?)_(?![A-Za-z0-9]))|(`([^`]+)`)|(\[([^\]]+)\]\(([^)\s]+)\))|(https?:\/\/[^\s)]+)/g;
  let last = 0, m, n = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const k = `${key}-${n++}`;
    if (m[1]) out.push(<strong key={k}>{inline(m[2], k)}</strong>);
    else if (m[3]) out.push(<em key={k}>{inline(m[4], k)}</em>);
    else if (m[5]) out.push(<em key={k}>{inline(m[6], k)}</em>);
    else if (m[7]) out.push(<code key={k} className="rt-code">{m[8]}</code>);
    else if (m[9]) {
      out.push(SAFE_URL.test(m[11])
        ? <a key={k} href={m[11]} target="_blank" rel="noopener noreferrer">{inline(m[10], k)}</a>
        : m[10]);
    } else if (m[12]) out.push(<a key={k} href={m[12]} target="_blank" rel="noopener noreferrer">{m[12]}</a>);
    last = re.lastIndex;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function RichText({ text, style }) {
  const lines = String(text || "").replace(/\r\n?/g, "\n").split("\n");
  const blocks = [];
  let para = [], list = null;
  const flushPara = () => { if (para.length) { blocks.push({ t: "p", lines: para }); para = []; } };
  const flushList = () => { if (list) { blocks.push(list); list = null; } };

  for (const raw of lines) {
    const line = raw.trimEnd();
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    const ul = /^\s*[-*•]\s+(.*)$/.exec(line);
    const ol = /^\s*(\d+)[.)]\s+(.*)$/.exec(line);
    if (!line.trim()) { flushPara(); flushList(); continue; }
    if (h) { flushPara(); flushList(); blocks.push({ t: "h", level: Math.min(h[1].length, 3), text: h[2] }); continue; }
    if (ul || ol) {
      flushPara();
      const type = ul ? "ul" : "ol";
      const indent = /^\s*/.exec(line)[0].length >= 2;
      if (!list || list.t !== type) { flushList(); list = { t: type, items: [], start: ol ? Number(ol[1]) : 1 }; }
      list.items.push({ text: ul ? ul[1] : ol[2], indent });
      continue;
    }
    if (list && /^\s{2,}\S/.test(raw)) { list.items[list.items.length - 1].text += ` ${line.trim()}`; continue; }
    flushList(); para.push(line);
  }
  flushPara(); flushList();

  return (
    <div className="rich-text" style={style}>
      {blocks.map((b, i) => {
        if (b.t === "h") return React.createElement(`h${b.level + 2}`, { key: i, className: `rt-h${b.level}` }, inline(b.text, `h${i}`));
        if (b.t === "p") {
          return <p key={i}>{b.lines.map((l, j) => <React.Fragment key={j}>{j > 0 && <br />}{inline(l, `p${i}-${j}`)}</React.Fragment>)}</p>;
        }
        const Tag = b.t;
        return (
          <Tag key={i} start={b.t === "ol" && b.start !== 1 ? b.start : undefined}>
            {b.items.map((it, j) => <li key={j} className={it.indent ? "rt-indent" : undefined}>{inline(it.text, `l${i}-${j}`)}</li>)}
          </Tag>
        );
      })}
    </div>
  );
}

/* A plain text box with a small formatting bar and a preview. Simple on
   purpose: it writes the same Markdown ChatGPT does. */
export function RichEditor({ value, onChange, rows = 10, placeholder }) {
  const ref = useRef(null);
  const [preview, setPreview] = useState(false);

  const wrap = (before, after = before, fallback = "text") => {
    const el = ref.current; if (!el) return;
    const { selectionStart: a, selectionEnd: b } = el;
    const picked = value.slice(a, b) || fallback;
    const next = value.slice(0, a) + before + picked + after + value.slice(b);
    onChange(next);
    requestAnimationFrame(() => { el.focus(); el.setSelectionRange(a + before.length, a + before.length + picked.length); });
  };
  const prefix = (mark) => {
    const el = ref.current; if (!el) return;
    const { selectionStart: a, selectionEnd: b } = el;
    const start = value.lastIndexOf("\n", a - 1) + 1;
    const end = value.indexOf("\n", b); const stop = end === -1 ? value.length : end;
    const lines = value.slice(start, stop).split("\n");
    const marked = lines.map((l, i) => (typeof mark === "function" ? mark(i) : mark) + l.replace(/^(#{1,6}\s+|\s*[-*•]\s+|\s*\d+[.)]\s+)/, "")).join("\n");
    onChange(value.slice(0, start) + marked + value.slice(stop));
    requestAnimationFrame(() => el.focus());
  };
  const link = () => {
    const url = window.prompt("Link address (https://...)");
    if (url && SAFE_URL.test(url.trim())) wrap("[", `](${url.trim()})`, "link text");
  };

  const B = ({ label, title, onClick, style }) => (
    <button type="button" className="rt-tool" title={title} onMouseDown={(e) => e.preventDefault()} onClick={onClick} style={style}>{label}</button>
  );
  return (
    <div className="rich-editor">
      <div className="rt-toolbar">
        <B label="H1" title="Heading" onClick={() => prefix("# ")} />
        <B label="H2" title="Subheading" onClick={() => prefix("## ")} />
        <B label="B" title="Bold" onClick={() => wrap("**")} style={{ fontWeight: 700 }} />
        <B label="I" title="Italic" onClick={() => wrap("*")} style={{ fontStyle: "italic" }} />
        <B label="• List" title="Bullet points" onClick={() => prefix("- ")} />
        <B label="1. List" title="Numbered list" onClick={() => prefix((i) => `${i + 1}. `)} />
        <B label="Link" title="Add a link" onClick={link} />
        <span style={{ flex: 1 }} />
        <B label={preview ? "Edit" : "Preview"} title="Switch between editing and how it will look" onClick={() => setPreview((p) => !p)} />
      </div>
      {preview
        ? <div className="rt-preview"><RichText text={value || "*Nothing yet.*"} /></div>
        : <textarea ref={ref} value={value} rows={rows} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} className="rt-input" />}
    </div>
  );
}
