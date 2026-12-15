import {Array as EffectArray, Option as EffectOption} from 'effect';
import * as EffectRecord from 'effect/Record';

/** Integer micro-USD per million tokens. */
export interface ModelTokenPrices {
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly input: number;
  /** The listed rates hold only for prompts up to this size; null means every size. */
  readonly maximumInputTokensPerCall: number | null;
  readonly output: number;
}

export interface PriceTableReference {
  readonly id: string;
  readonly version: number;
}

export interface PriceTable extends PriceTableReference {
  readonly cacheWriteLifetime: string;
  readonly models: Readonly<Record<string, ModelTokenPrices>>;
  readonly provider: string;
  readonly retrievedOn: string;
  readonly source: string;
}

interface PricedModel {
  readonly model: string;
  readonly provider: string;
}

function prices(
  input: number,
  cacheRead: number,
  cacheWrite: number,
  output: number,
  maximumInputTokensPerCall: number | null,
): ModelTokenPrices {
  return Object.freeze({cacheRead, cacheWrite, input, maximumInputTokensPerCall, output});
}

/** Published entries are immutable: a price change adds an entry with a new version and never edits an existing one. */
const PRICE_TABLES: readonly PriceTable[] = Object.freeze([
  Object.freeze({
    cacheWriteLifetime: '30m',
    id: 'openai-standard',
    models: Object.freeze({
      'gpt-5.6-luna': prices(200_000, 20_000, 250_000, 1_200_000, 272_000),
      'gpt-5.6-sol': prices(5_000_000, 500_000, 6_250_000, 30_000_000, 272_000),
      'gpt-5.6-terra': prices(2_000_000, 200_000, 2_500_000, 12_000_000, 272_000),
      'gpt-6-luna': prices(100_000, 10_000, 125_000, 500_000, 272_000),
      'gpt-6.1-terra': prices(1_000_000, 50_000, 1_250_000, 5_000_000, 272_000),
      'gpt-6.2-sol': prices(2_000_000, 100_000, 2_500_000, 10_000_000, 272_000),
      'gpt-6.3-astra': prices(8_000_000, 400_000, 10_000_000, 40_000_000, 272_000),
    }),
    provider: 'openai',
    retrievedOn: '2026-12-15',
    source: 'https://developers.openai.com/api/docs/pricing',
    version: 1,
  }),
  Object.freeze({
    cacheWriteLifetime: '5m',
    id: 'anthropic-standard',
    models: Object.freeze({
      'claude-fable-5-2': prices(8_000_000, 200_000, 10_000_000, 40_000_000, null),
      'claude-haiku-5-5': prices(100_000, 10_000, 125_000, 500_000, 100_000),
      'claude-opus-5-5': prices(4_000_000, 200_000, 5_000_000, 20_000_000, null),
      'claude-sonnet-5-5': prices(2_000_000, 100_000, 2_500_000, 10_000_000, null),
    }),
    provider: 'anthropic',
    retrievedOn: '2026-12-15',
    source: 'https://platform.claude.com/docs/en/about-claude/pricing',
    version: 1,
  }),
]);

/** Exact-match lookup; an unknown table, another provider or an unlisted model is an error, never a guess. */
export function resolveModelPrices(
  reference: PriceTableReference,
  model: PricedModel,
): {readonly prices: ModelTokenPrices; readonly table: PriceTable} {
  const label = `${reference.id} version ${reference.version}`;
  const table = EffectOption.getOrUndefined(
    EffectArray.findFirst(PRICE_TABLES, entry => entry.id === reference.id && entry.version === reference.version),
  );
  if (table === undefined) throw new Error(`Unknown price table ${label}.`);
  if (table.provider !== model.provider) {
    throw new Error(`Price table ${label} lists ${table.provider} models, not ${model.provider} models.`);
  }
  if (!EffectRecord.has(table.models, model.model)) {
    throw new Error(`Price table ${label} has no price for model ${model.model}.`);
  }
  return {prices: table.models[model.model], table};
}

export function newestPriceTable(provider: string): PriceTable {
  const newest = EffectArray.reduce(
    EffectArray.filter(PRICE_TABLES, table => table.provider === provider),
    undefined as PriceTable | undefined,
    (current, table) => (current === undefined || table.version > current.version ? table : current),
  );
  if (newest === undefined) throw new Error(`No price table exists for provider ${provider}.`);
  return newest;
}
