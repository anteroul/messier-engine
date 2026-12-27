// The assistant's spending: what this month's requests cost (in this browser, as far as prices are known), and the
// limits the user set, per message and per month. Checked before every request, so a limit is passed by one request at
// most. The provider's own limits are the ones that can't be passed; this one is a brake.
import { money } from '../../agent/llm/prices';

const SPENT_KEY = 'messier.assistant.spent';

export interface SpendingLimits {
  /** Dollars; 0: no limit. */
  message: number;
  month: number;
}

type Store = Pick<Storage, 'getItem' | 'setItem'>;

export const monthOf = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;

function store(): Store | null {
  try {
    return localStorage;
  } catch {
    return null;
  }
}

/** Kept for when storage is off or full: the month's total lasts until the page closes. */
let memory: { month: string; usd: number } | null = null;

export function spentThisMonth(now = new Date(), s: Store | null = store()): number {
  let rec = memory;
  try {
    const raw = s?.getItem(SPENT_KEY);
    if (raw) rec = JSON.parse(raw) as typeof memory;
  } catch {
    // Unreadable: what this page counted.
  }
  return rec && rec.month === monthOf(now) && Number.isFinite(rec.usd) ? rec.usd : 0;
}

export function addSpending(usd: number, now = new Date(), s: Store | null = store()): void {
  // Read again each time: other tabs spend too.
  memory = { month: monthOf(now), usd: spentThisMonth(now, s) + usd };
  try {
    s?.setItem(SPENT_KEY, JSON.stringify(memory));
  } catch {
    // Kept in memory.
  }
}

/** Why the next request mustn't go out, or null. */
export function overLimit(limits: SpendingLimits, message: number, month: number): string | null {
  if (limits.month > 0 && month >= limits.month) {
    return `Stopped: this month's requests cost about ${money(month)}, and your limit is ${money(limits.month)}. Change it on the account screen (the provider's name, above).`;
  }
  if (limits.message > 0 && message >= limits.message) {
    return `Stopped: this message cost about ${money(message)}, and your limit per message is ${money(limits.message)}. Send another to go on, or change the limit on the account screen (the provider's name, above).`;
  }
  return null;
}
