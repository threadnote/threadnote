import {describe, expect, it} from '@effect/vitest';
import {detectSecretMatches, scrubberBlocker} from '@threadnote/platform/scrubber';

const blocked = [
  String.raw`\\server\share\file.txt`,
  String.raw`\\server/share`,
  String.raw`\\wsl.localhost\Ubuntu\home\jane\work.txt`,
  String.raw`\\?\C:\x`,
  String.raw`\\.\pipe\name`,
  String.raw`{"a":"\\\\server\\share\\x"}`,
];

const allowed = [
  String.raw`{"plan":"{\"text\":\"End.\\n\\nNext\"}"}`,
  String.raw`{"a":"{\"b\":\"x \\\"q\\\"\\y\"}"}`,
  String.raw`{"a":"{\"b\":\"A[\\\"Spec .pdf\\\"]\"}"}`,
];

describe('Windows absolute path scrubber', () => {
  it.each(blocked)('detects UNC path %s', text => {
    expect(detectSecretMatches(text)).toContain('Windows absolute path');
    expect(scrubberBlocker(text)).toBeDefined();
  });

  it.each(allowed)('ignores nested JSON escapes %s', text => {
    expect(detectSecretMatches(text)).not.toContain('Windows absolute path');
  });
});
