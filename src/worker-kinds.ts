/**
 * The CLI family of a worker kind (#182): `pi-minisforum`, `pi-deepseek-mac` and `pi` are all `pi`; `agy-evo` is `agy`;
 * `claude-opus` is `claude`. Two kind names of one CLI are variants (another machine, another provider), not another
 * agent: the one-step-one-worker rules compare families, or two pi workers ran on one step for ten minutes (koushi-matrix
 * p223.4, 2026-12-18: pi-minisforum on minisforum-w4 and pi-deepseek-mac on mac-w9). Any other kind is its own family.
 */
export function kindFamily(kind: string): string {
  const k = String(kind ?? "").trim().toLowerCase();
  if (k === "pi" || k.startsWith("pi-") || k.startsWith("pi_")) return "pi";
  if (k === "agy" || k.startsWith("agy-")) return "agy";
  if (k === "claude" || k.startsWith("claude-")) return "claude";
  return k;
}
