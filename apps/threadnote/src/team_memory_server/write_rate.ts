import {Clock, Effect} from 'effect';

/** The durable write rate of each share: the refill rate and the size of its token bucket. */
export interface TeamMemoryWriteRate {
  readonly durableWritesPerMinute: number;
  readonly durableWriteBurst: number;
}

export type TeamMemoryWriteToken =
  | {
      readonly _tag: 'taken';
      /** Gives the token back, for a write that failed before its commit. */
      readonly release: Effect.Effect<void>;
    }
  | {readonly _tag: 'empty'; readonly retryAfterMs: number};

/**
 * The bucket level is kept in units of 1/60000 token, so one millisecond refills exactly `durableWritesPerMinute`
 * units: the refill is continuous, without rounding, and a caller that waits `retryAfterMs` finds a token.
 */
const UNITS_PER_TOKEN = 60_000;

/** One token bucket per share for durable writes, full at the first write of the share. */
export function makeTeamMemoryWriteRateLimiter(rate: TeamMemoryWriteRate) {
  const capacity = rate.durableWriteBurst * UNITS_PER_TOKEN;
  const buckets = new Map<string, {level: number; refilledAt: number}>();
  return {
    /** Takes one token of the share, or tells how long until its next token. */
    take: (share: string): Effect.Effect<TeamMemoryWriteToken> =>
      Effect.map(Clock.currentTimeMillis, now => {
        const bucket = buckets.get(share) ?? {level: capacity, refilledAt: now};
        buckets.set(share, bucket);
        const elapsed = Math.max(0, now - bucket.refilledAt);
        bucket.level = Math.min(capacity, bucket.level + elapsed * rate.durableWritesPerMinute);
        bucket.refilledAt = now;
        if (bucket.level < UNITS_PER_TOKEN)
          return {
            _tag: 'empty',
            retryAfterMs: Math.ceil((UNITS_PER_TOKEN - bucket.level) / rate.durableWritesPerMinute),
          };
        bucket.level -= UNITS_PER_TOKEN;
        return {
          _tag: 'taken',
          release: Effect.sync(() => {
            bucket.level = Math.min(capacity, bucket.level + UNITS_PER_TOKEN);
          }),
        };
      }),
  };
}
