/**
 * Wake budget per sender: at most `max` wakes within a sliding `windowMs`. Two agents that mention each other
 * therefore stop after a few rounds, whatever their prompts say. The caller never refunds a drop.
 */
export class WakeBudget {
  private readonly seen = new Map<string, number[]>();
  constructor(private readonly max: number, private readonly windowMs: number, private readonly now: () => number = Date.now) {}

  /** True and counted if the sender may wake now; false (not counted) if the budget is spent. */
  take(sender: string): boolean {
    const t = this.now();
    const recent = (this.seen.get(sender) ?? []).filter((x) => t - x < this.windowMs);
    if (recent.length >= this.max) { this.seen.set(sender, recent); return false; }
    recent.push(t);
    this.seen.set(sender, recent);
    return true;
  }
}
