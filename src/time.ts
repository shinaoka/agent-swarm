/**
 * Times as the agents and the owner read them: in the project's IANA zone, with the offset, so a time is never ambiguous
 * ("2026-12-02 12:17 +09:00"). Stored times stay UTC ISO strings (the ledgers, the book); only what a person or a model
 * reads goes through here.
 */
const fmt = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
  let f = fmt.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false, timeZoneName: "longOffset" });
    fmt.set(tz, f);
  }
  return f;
}

function parts(ms: number, tz: string): Record<string, string> {
  return Object.fromEntries(formatter(tz).formatToParts(ms).map((p) => [p.type, p.value]));
}

/** `2026-12-02 12:17 +09:00`, in `tz`. */
export function formatIn(ms: number, tz: string): string {
  const p = parts(ms, tz);
  const gmt = p.timeZoneName ?? "GMT";
  const off = gmt === "GMT" ? "+00:00" : gmt.replace("GMT", "");
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute} ${off}`;
}

/** `tz`'s offset from UTC at `ms`, in milliseconds (east of UTC positive). */
export function offsetMs(ms: number, tz: string): number {
  const gmt = parts(ms, tz).timeZoneName ?? "GMT";
  const m = /^GMT([+-])(\d{2}):(\d{2})$/.exec(gmt);
  if (!m) return 0;
  return (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) * 60_000;
}
