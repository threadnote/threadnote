/** Preload of the edit hook: one read of a file never ends, as on a network volume that does not answer. */
const pipe = process.env.THREADNOTE_TEST_BLOCKED_PIPE;
// The child processes of the hook keep their normal behavior.
if (pipe !== undefined && process.argv.includes('code-brief-hook')) void Bun.file(pipe).text();
