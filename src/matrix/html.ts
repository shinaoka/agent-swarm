/**
 * A Matrix message's HTML form (`format: org.matrix.custom.html`). Clients render Markdown only when the event carries
 * it: a plain `body` with `| a | b |` stays pipes. This renders the small, common subset the agents write — tables,
 * fenced code, headings, lists, bold/italic, inline code and links — and returns undefined for a body with none of
 * them, so an ordinary sentence is sent as plain text.
 */
const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => ESC[c]);

const RICH = /\||```|^#{1,6} |\*\*|__|`[^`]+`|^\s*[-*+] |^\s*\d+\. |\[[^\]]+\]\(https?:/m;

/** Inline Markdown: code spans first (their content is escaped verbatim), then the rest. */
function inline(s: string): string {
  const codes: string[] = [];
  s = s.replace(/`([^`]+)`/g, (_, c: string) => { codes.push(`<code>${esc(c)}</code>`); return `\u0000${codes.length - 1}\u0000`; });
  s = esc(s);
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>").replace(/__([^_]+)__/g, "<strong>$1</strong>");
  s = s.replace(/(^|[^*])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>");
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2">$1</a>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i: string) => codes[Number(i)]);
}

const isTableSeparator = (l: string): boolean => /^\s*\|?[\s:|-]+\|?\s*$/.test(l) && l.includes("-");
const cells = (l: string): string[] => l.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());

/** The HTML form of a message body, or undefined when it has no Markdown worth rendering. Mentions become pills. */
export function matrixHtml(body: string, mentions: string[] = []): string | undefined {
  if (!RICH.test(body)) return undefined;
  const lines = body.split("\n");
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (/^\s*```/.test(line)) {
      const fence = line.trim().slice(3).trim();
      const buf: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i]!)) buf.push(lines[i++]!);
      i++; // the closing fence
      out.push(`<pre><code${fence ? ` class="language-${esc(fence)}"` : ""}>${esc(buf.join("\n"))}</code></pre>`);
      continue;
    }
    if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) {
      const head = cells(line), rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i]!.includes("|") && lines[i]!.trim() !== "") rows.push(cells(lines[i++]!));
      out.push(`<table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`).join("")}</tbody></table>`);
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) { const n = h[1]!.length; out.push(`<h${n}>${inline(h[2]!)}</h${n}>`); i++; continue; }
    if (/^\s*[-*+]\s+/.test(line) || /^\s*\d+\.\s+/.test(line)) {
      const ordered = /^\s*\d+\.\s+/.test(line);
      const items: string[] = [];
      while (i < lines.length && ((ordered ? /^\s*\d+\.\s+/ : /^\s*[-*+]\s+/).test(lines[i]!) || /^\s{2,}\S/.test(lines[i]!))) {
        const m = /^\s*(?:[-*+]|\d+\.)\s+(.*)$/.exec(lines[i]!);
        if (!m) { items[items.length - 1] += " " + inline(lines[i]!.trim()); i++; continue; }
        items.push(inline(m[1]!)); i++;
      }
      out.push(`<${ordered ? "ol" : "ul"}>${items.map((t) => `<li>${t}</li>`).join("")}</${ordered ? "ol" : "ul"}>`);
      continue;
    }
    if (line.trim() === "") { i++; continue; }
    // A paragraph: consecutive plain lines, single newlines as breaks.
    const para: string[] = [];
    while (i < lines.length && lines[i]!.trim() !== "" && !/^\s*```/.test(lines[i]!) && !/^#{1,6}\s+/.test(lines[i]!) && !/^\s*[-*+]\s+/.test(lines[i]!) && !/^\s*\d+\.\s+/.test(lines[i]!)) para.push(inline(lines[i++]!));
    out.push(`<p>${para.join("<br>")}</p>`);
  }
  let html = out.join("\n");
  // A mention is a pill only when the HTML carries the matrix.to link; the text stays the id.
  for (const id of mentions) html = html.split(esc(id)).join(`<a href="https://matrix.to/#/${id}">${esc(id)}</a>`);
  return html || undefined;
}
