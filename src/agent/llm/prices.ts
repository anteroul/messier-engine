// What models cost, for the assistant's cost estimates and spending limits. OpenRouter and xAI send prices with their
// model lists; the other providers don't, so theirs are here, as listed on their pricing pages on 2026-12-27 (standard
// tier). A model that isn't listed has no price: its tokens are still counted, but not its cost. These are estimates:
// the provider's bill is what counts.
import type { ModelInfo, Usage } from './llm';

/** US dollars per million tokens. */
export interface Rates {
  input: number;
  output: number;
  /** Input read from the provider's cache. */
  cacheRead: number;
  /** Input written to it (Anthropic charges more for it); absent: as `input`. */
  cacheWrite?: number;
}

export interface Price extends Rates {
  /** Requests with more input than `over` tokens cost these rates instead, for all of their tokens. */
  long?: Rates & { over: number };
}

const price = (input: number, output: number, cacheRead: number, cacheWrite?: number, long?: Price['long']): Price => ({
  input, output, cacheRead, ...(cacheWrite !== undefined ? { cacheWrite } : {}), ...(long ? { long } : {}),
});
const long = (over: number, input: number, output: number, cacheRead: number, cacheWrite?: number) => ({ over, ...price(input, output, cacheRead, cacheWrite) });

const PRICES: Record<string, Price> = {
  'claude-fable-5-2': price(8, 40, 0.2, 10),
  'claude-fable-5-1': price(10, 50, 0.25, 12.5),
  'claude-fable-5': price(10, 50, 1, 12.5),
  'claude-opus-5-6': price(4, 20, 0.2, 5),
  'claude-opus-5-5': price(4, 20, 0.2, 5),
  'claude-opus-5': price(5, 25, 0.5, 6.25),
  'claude-opus-4-8': price(5, 25, 0.5, 6.25),
  'claude-opus-4-7': price(5, 25, 0.5, 6.25),
  'claude-opus-4-6': price(5, 25, 0.5, 6.25),
  'claude-opus-4-5': price(5, 25, 0.5, 6.25),
  'claude-sonnet-5-6': price(2, 10, 0.1, 2.5),
  'claude-sonnet-5-5': price(2, 10, 0.1, 2.5),
  'claude-sonnet-5': price(2, 10, 0.2, 2.5),
  'claude-sonnet-4-6': price(3, 15, 0.3, 3.75),
  'claude-haiku-5-5': price(0.1, 0.5, 0.01, 0.125, long(100_000, 0.5, 2.5, 0.05, 0.625)),
  'claude-haiku-4-5': price(1, 5, 0.1, 1.25),

  'gpt-6.3-astra': price(8, 40, 0.4, 10, long(272_000, 16, 60, 0.8, 20)),
  'gpt-6.2-astra': price(8, 40, 0.4, 10, long(272_000, 16, 60, 0.8, 20)),
  'gpt-6-astra': price(10, 50, 1, 12.5, long(272_000, 20, 75, 2, 25)),
  'gpt-6.2-sol': price(2, 10, 0.1, 2.5, long(272_000, 4, 15, 0.2, 5)),
  'gpt-6.1-sol': price(2, 10, 0.1, 2.5, long(272_000, 4, 15, 0.2, 5)),
  'gpt-6-sol': price(2, 10, 0.2, 2.5, long(272_000, 4, 15, 0.4, 5)),
  'gpt-6.1-terra': price(1, 5, 0.05, 1.25, long(272_000, 2, 7.5, 0.1, 2.5)),
  'gpt-6-luna': price(0.1, 0.5, 0.01, 0.125, long(272_000, 0.2, 0.75, 0.02, 0.25)),
  'gpt-5.6-sol': price(5, 30, 0.5, 6.25, long(272_000, 10, 45, 1, 12.5)),
  'gpt-5.6-terra': price(2, 12, 0.2, 2.5, long(272_000, 4, 18, 0.4, 5)),
  'gpt-5.6-luna': price(0.2, 1.2, 0.02, 0.25, long(272_000, 0.4, 1.8, 0.04, 0.5)),
  'gpt-5.4': price(2.5, 15, 0.25, undefined, long(272_000, 5, 22.5, 0.5)),
  'gpt-5.4-mini': price(0.75, 4.5, 0.075),
  'gpt-5.4-nano': price(0.2, 1.25, 0.02),
  'gpt-5.2': price(1.75, 14, 0.175),
  'gpt-5.1': price(1.25, 10, 0.125),
  'gpt-4.1': price(2, 8, 0.5),
  'gpt-4.1-mini': price(0.4, 1.6, 0.1),
  'gpt-4o': price(2.5, 10, 1.25),
  'gpt-4o-mini': price(0.15, 0.6, 0.075),

  'gemini-4-carbon': price(4, 20, 0.2),
  'gemini-4-neon': price(3, 15, 0.15),
  'gemini-4-hydrogen': price(1.5, 7.5, 0.075),
  'gemini-helium': price(1.5, 7.5, 0.075),
  // The price from 2027-01-01 (half of it until then).
  'gemini-3.8-flash': price(1.5, 7.5, 0.15),
  'gemini-3.6-flash': price(1.5, 7.5, 0.15),
  'gemini-3.5-flash-lite': price(0.3, 2.5, 0.03),
  'gemini-3.1-flash-lite': price(0.25, 1.5, 0.025),
  'gemini-3-flash-preview': price(0.5, 3, 0.05),
};

/** The listed price of a model, by its id or a dated version of it (`claude-opus-4-5-20251101`). */
export function listedPrice(id: string): Price | undefined {
  return PRICES[id] ?? PRICES[id.replace(/-(\d{8}|\d{4}-\d{2}-\d{2})$/, '')];
}

/** What one request cost, in dollars; null when the model's price isn't known. */
export function costOf(usage: Usage, model: Pick<ModelInfo, 'id' | 'price'>): number | null {
  const p = model.price ?? listedPrice(model.id);
  if (!p) return null;
  const r = p.long && usage.input > p.long.over ? p.long : p;
  const written = usage.cacheWrite ?? 0;
  const fresh = Math.max(0, usage.input - usage.cacheRead - written);
  return (fresh * r.input + usage.cacheRead * r.cacheRead + written * (r.cacheWrite ?? r.input) + usage.output * r.output) / 1e6;
}

/** Dollars for people: `$0.0042`, `$0.13`, `$12.40`. */
export function money(usd: number): string {
  if (usd > 0 && usd < 0.0001) return '<$0.0001';
  return `$${usd.toFixed(usd > 0 && usd < 0.1 ? 4 : 2)}`;
}
