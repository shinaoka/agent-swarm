/**
 * The CLI family of a worker kind (#182): `pi-minisforum`, `pi-deepseek-mac` and `pi` are all `pi`; `agy-evo` is `agy`;
 * `claude-opus` is `claude`. Two kind names of one CLI are variants (another machine, another provider), not another
 * agent: the one-step-one-worker rules compare families, or two pi workers ran on one step for ten minutes (koushi-matrix
 * p223.4, 2026-12-18: pi-minisforum on minisforum-w4 and pi-deepseek-mac on mac-w9). Any other kind is its own family.
 */
/**
 * #242/#243: the *model* family, which is what a verdict is about. `kindFamily` groups every `pi-*` together (one CLI), but
 * a GPT slot (`pi-mac`) and a DeepSeek slot (`pi-deepseek-mac`) are different models on different providers: a request for
 * one must not be filled by the other. Likewise an opus request is not a sonnet slot.
 */
export function modelFamily(kind: string): string {
  const k = String(kind ?? "").trim().toLowerCase();
  if (k.startsWith("pi-deepseek") || k.includes("deepseek")) return "pi-deepseek";
  if (k.startsWith("pi")) return "pi-gpt";
  if (k.startsWith("claude") && k.includes("sonnet")) return "claude-sonnet";
  if (k.startsWith("claude") && k.includes("opus")) return "claude-opus";
  if (k.startsWith("claude")) return "claude";
  if (k.startsWith("agy")) return "agy";
  return k;
}

/** The model family a kind needs, from a request's `model` hint (`gpt`, `deepseek`, `sonnet`, `opus`, `gemini`). */
export function modelFamilyOfHint(hint: string | undefined): string | undefined {
  const h = String(hint ?? "").trim().toLowerCase();
  if (!h) return undefined;
  if (/gpt|openai|codex/.test(h)) return "pi-gpt";
  if (/deepseek/.test(h)) return "pi-deepseek";
  if (/sonnet/.test(h)) return "claude-sonnet";
  if (/opus/.test(h)) return "claude-opus";
  if (/agy|gemini|antigravity/.test(h)) return "agy";
  return undefined;
}

export function kindFamily(kind: string): string {
  const k = String(kind ?? "").trim().toLowerCase();
  if (k === "pi" || k.startsWith("pi-") || k.startsWith("pi_")) return "pi";
  if (k === "agy" || k.startsWith("agy-")) return "agy";
  if (k === "claude" || k.startsWith("claude-")) return "claude";
  return k;
}
