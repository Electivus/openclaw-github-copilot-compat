// Per-token prices from the account's /models catalog. Copilot lists billing only when the
// catalog is requested with X-GitHub-Api-Version 2026-06-01 (the version the Pi extension sends):
// whole credits per batch_size tokens, where a credit is USD 0.01 (Pi README, "Output limit and
// prices"). OpenClaw prices in USD per million tokens. The listed number drops the fraction of a
// credit, so a price such as 12.5 credits shows as 12.
export const PRICES_API_VERSION = "2026-06-01";

// Copilot Fusion's session token priced every measured pair at 0.70 of the list price on
// 2026-12-09 (docs/fusion.md). A measurement, not a contract.
export const FUSION_PRICE_FACTOR = 0.7;

type Rates = { input: number; output: number; cacheRead: number; cacheWrite: number };
export type Cost = Rates & { tieredPricing?: (Rates & { range: [number, number] | [number] })[] };

export const ZERO_COST: Cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const amount = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

export function costFromBilling(billing: unknown, now: number): Cost | undefined {
  const prices = record(record(billing)?.token_prices);
  if (!prices) return undefined;
  const batch = amount(prices.batch_size);
  // A running promotion (billing.promo) takes its discount off every price until ends_at.
  const promo = record(record(billing)?.promo);
  const discount = amount(promo?.discount_percent);
  const running = discount !== undefined && discount <= 100 &&
    (promo?.ends_at === undefined || (typeof promo.ends_at === "string" && Date.parse(promo.ends_at) > now));
  const paid = running ? 100 - discount : 100;
  const tier = (value: unknown): Rates | undefined => {
    const listed = record(value);
    // /auto's selected_model spells the cache read price cache_read_price.
    const credits = [listed?.input_price, listed?.output_price, listed?.cache_price ?? listed?.cache_read_price, listed?.cache_write_price].map(amount);
    if (credits.some(c => c === undefined)) return undefined;
    // A free model lists a batch_size of 0 and every price at 0.
    if (!batch) return credits.every(c => c === 0) ? { ...ZERO_COST } : undefined;
    const [input, output, cacheRead, cacheWrite] = credits.map(c => c! * paid * 100 / batch);
    return { input, output, cacheRead, cacheWrite };
  };
  const base = tier(prices.default);
  if (!base || prices.long_context === undefined) return base;
  const long = tier(prices.long_context);
  if (!long) return undefined;
  // The long-context price applies to the whole request once its prompt passes the default tier's limit.
  const limit = amount(record(prices.default)?.context_max);
  const same = (Object.keys(base) as (keyof Rates)[]).every(key => base[key] === long[key]);
  if (same || !limit) return base;
  return { ...base, tieredPricing: [{ ...base, range: [0, limit + 1] }, { ...long, range: [limit + 1] }] };
}

export function scaleCost(cost: Cost, factor: number): Cost {
  const scale = <T extends Rates>(rates: T): T =>
    ({ ...rates, input: rates.input * factor, output: rates.output * factor, cacheRead: rates.cacheRead * factor, cacheWrite: rates.cacheWrite * factor });
  return { ...scale(cost), ...(cost.tieredPricing ? { tieredPricing: cost.tieredPricing.map(scale) } : {}) };
}
