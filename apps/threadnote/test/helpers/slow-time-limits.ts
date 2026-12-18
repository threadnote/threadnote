/** Preload of a child process and its read workers: time limits take twenty times longer than on the host. */
// The detached index worker keeps its normal speed, so it still stops soon after the test.
const FACTOR = process.argv.includes('--threadnote-recall-embedding-worker-v1') ? 1 : 20;

const hrtime = process.hrtime.bigint.bind(process.hrtime);
const started = hrtime();
process.hrtime.bigint = () => started + (hrtime() - started) / BigInt(FACTOR);

const schedule = globalThis.setTimeout;
globalThis.setTimeout = Object.assign(
  (callback: (...values: unknown[]) => void, milliseconds = 0, ...values: unknown[]) =>
    schedule(callback, milliseconds * FACTOR, ...values),
  schedule,
);
