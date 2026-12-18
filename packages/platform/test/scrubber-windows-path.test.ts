import {describe, expect, it} from '@effect/vitest';
import {detectSecretMatches, redactSensitiveText} from '@threadnote/platform/scrubber';

const blocked = [
  String.raw`\\server\share\file.txt`,
  String.raw`\\server/share`,
  String.raw`\\wsl.localhost\Ubuntu\home\jane\work.txt`,
  String.raw`\\wsl$\Ubuntu\home\jane`,
  String.raw`\\server@SSL\DavWWWRoot\x`,
  String.raw`\\?\C:\x`,
  String.raw`\\.\pipe\name`,
  String.raw`{"a":"\\\\server\\share\\x"}`,
  String.raw`{"a":"\\\\\\\\server\\\\share\\\\x"}`,
];

const allowed = [
  String.raw`{"plan":"{\"text\":\"End.\\n\\nNext\"}"}`,
  String.raw`{"a":"{\"b\":\"x \\\"q\\\"\\y\"}"}`,
  String.raw`{"a":"{\"b\":\"A[\\\"Spec .pdf\\\"]\"}"}`,
  String.raw`End.\\\\n\\\\nNext`,
  String.raw`End.\\\\\\\\n\\\\\\\\nNext`,
  String.raw`End.\\r\\n\\r\\n`,
];

const redacted = [
  String.raw`\\server\share\Users\jane\secret.txt`,
  String.raw`\\?\C:\Users\jane\x`,
  String.raw`{"a":"\\\\server\\share\\dir\\x"}`,
];

describe('Windows absolute path scrubber', () => {
  it.each(blocked)('detects UNC path %s', text => {
    expect(detectSecretMatches(text)).toContain('Windows absolute path');
  });

  it.each(allowed)('ignores nested JSON escapes %s', text => {
    expect(detectSecretMatches(text)).not.toContain('Windows absolute path');
  });

  it.each(redacted)('redacts the whole path tail of %s', text => {
    expect(redactSensitiveText(text)).not.toMatch(/jane|Users|secret|dir|share/);
  });
});
