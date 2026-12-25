import {Array as EffectArray} from 'effect';
import * as EffectString from 'effect/String';
import * as Effect from 'effect';

interface ScrubberPattern {
  readonly name: string;
  // When present, applyScrubber can replace every match with this string when
  // redact=true. Credentials intentionally omit placeholders so publish/share
  // paths block instead of relying on best-effort redaction.
  readonly placeholder?: string;
  readonly regex: RegExp;
}

export interface ScrubberResult {
  readonly blocker?: string;
  /** The line of one match, and whether `redact` can replace it. The text can have more problems before that line. */
  readonly blockedAt?: {readonly line: number; readonly redactable: boolean};
  readonly cleaned: string;
  readonly redactions: ReadonlyArray<{readonly count: number; readonly name: string}>;
}

export interface ScrubberOptions {
  readonly additionalPatterns?: readonly ScrubberPattern[];
  readonly redact: boolean;
}

const UNC_HOST = String.raw`[^\\/\s)>"'\`,]+`;
const UNC_SHARE = String.raw`[^\\/\s)>"'\`,][^\s)>"'\`,]*`;
const UNC_PREFIXES = [
  [String.raw`\\\\`, String.raw`[\\/]`],
  [String.raw`\\\\\\\\`, String.raw`(?:\\\\|/)`],
  [String.raw`\\\\\\\\\\\\\\\\`, String.raw`(?:\\\\\\\\|/)`],
] as const;
const WINDOWS_ABSOLUTE_PATH_REGEX = new RegExp(
  String.raw`(?<![A-Za-z0-9_])(?:[A-Za-z]:[\\/][^\s)>"'\`,]+|\/[A-Za-z]\/(?:Users|Documents and Settings)[\\/][^\s)>"'\`,]+|` +
    EffectArray.join(
      EffectArray.map(UNC_PREFIXES, ([lead, sep]) => `${lead}${UNC_HOST}${sep}${UNC_SHARE}`),
      '|',
    ) +
    ')',
  'i',
);

const PEM_LABEL = '[A-Z0-9 ]*(?:PRIVATE KEY(?: BLOCK)?|SECRET KEY BLOCK)';
const SSH2_LABEL = 'SSH2 [A-Z0-9 ]*PRIVATE KEY';
// The header has an algorithm, so a text that only names it is not a key.
const PUTTY_HEADER = 'PuTTY-User-Key-File-[0-9]+:[ \\t]*(?:ssh|ecdsa)-';

/**
 * The header or the end mark of a private key: PEM and PGP (five dashes), SSH2 (four dashes and spaces) or PuTTY. A
 * text can start inside a key, so an end mark alone is a key too. Dashes that belong to the next marker too are left
 * for it. A PuTTY key ends with its MAC. Eight hexadecimal digits are enough, because the text can end inside the MAC.
 */
export const PRIVATE_KEY_MARKER = new RegExp(
  EffectArray.join(
    [
      `-----(?<pem>BEGIN|END) ${PEM_LABEL}(?:-----(?!(?:BEGIN|END) )|(?=-----))`,
      `---- (?<ssh2>BEGIN|END) ${SSH2_LABEL}(?: ----(?! (?:BEGIN|END) )|(?= ----))`,
      `(?<putty>${PUTTY_HEADER}|Private-MAC:[ \\t]*[0-9A-Fa-f]{8,})`,
    ],
    '|',
  ),
);

// Seeded files and the recall index store scrubbed text. A change to these patterns, or to the redaction below, must
// increase SEED_REDACTION_VERSION (apps/threadnote/src/seeding.ts), and RECALL_CANDIDATE_TEXT_VERSION and
// RECALL_INVENTORY_POLICY_VERSION (packages/recall).
export const SCRUBBER_PATTERNS: readonly ScrubberPattern[] = [
  // A copy: a caller can recompile a catalog pattern in place, and the key redaction needs the marker groups.
  {name: 'private key', regex: new RegExp(PRIVATE_KEY_MARKER)},
  {name: 'API key (sk-...)', regex: /\bsk-[A-Za-z0-9_-]{16,}/},
  {name: 'GitHub token', regex: /\bgh[pousr]_[A-Za-z0-9_]{16,}/},
  {name: 'GitHub fine-grained PAT', regex: /\bgithub_pat_[A-Za-z0-9_]{20,}/},
  {name: 'GitLab PAT', regex: /\bglpat-[A-Za-z0-9_-]{20,}/},
  {name: 'bearer token', regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/i},
  {name: 'basic auth header', regex: /\bBasic\s+[A-Za-z0-9+/]{16,}={0,2}\b/i},
  {
    name: 'JWT',
    // The lookbehind and the lookahead read each run of characters once. Without them, a long run with many `-eyJ` takes
    // seconds.
    regex: /(?<![\w-])(?=[\w-]+\.[\w-]{10,}\.[\w-]{10,})(?:[\w-]*?-)?eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}/,
  },
  {name: 'AWS access key', regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/},
  {name: 'AWS secret access key', regex: /\baws_secret_access_key\s*[:=]\s*["']?[A-Za-z0-9/+=]{35,}["']?/i},
  {name: 'AWS session token', regex: /\baws_session_token\s*[:=]\s*["']?[A-Za-z0-9/+=]{40,}["']?/i},
  {name: 'npm token', regex: /\bnpm_[A-Za-z0-9]{36}/},
  {name: 'PyPI token', regex: /\bpypi-AgE[A-Za-z0-9_-]{47,}/},
  {name: 'Hugging Face token', regex: /\bhf_[A-Za-z0-9]{30,}/},
  {name: 'DigitalOcean token', regex: /\bdo[opr]_v1_[a-f0-9]{64}/},
  {name: 'Linear token', regex: /\blin_(?:api|oauth)_[A-Za-z0-9]{32,}/},
  {name: 'Google API key', regex: /\bAIza[0-9A-Za-z_-]{35}\b/},
  {name: 'Google OAuth token', regex: /\bya29\.[0-9A-Za-z_-]{20,}/},
  {name: 'Stripe key', regex: /\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}\b/},
  {name: 'Stripe webhook secret', regex: /\bwhsec_[0-9A-Za-z]{16,}\b/},
  {
    name: 'Discord token',
    regex: /\b(?:mfa\.[A-Za-z0-9_-]{20,}|[MN][A-Za-z0-9_-]{23}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,})\b/,
  },
  {
    name: 'Discord webhook',
    regex: /https:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_-]+/i,
  },
  {name: 'Slack token', regex: /\bx(?:app|ox[abcdeprs])(?:-\d-)?[A-Za-z0-9._-]{10,}/i},
  {name: 'Slack webhook', regex: /https:\/\/hooks\.slack\.com\/services\/[A-Z0-9]+\/[A-Z0-9]+\/[A-Za-z0-9]+/i},
  {
    name: 'URL password',
    // Any scheme. The lookbehind starts a scheme only at a run start, and at most 16 colons in the password keep
    // scans linear. The user name may hold an at sign. A port, an empty password, an IPv6 host, and an image digest
    // (name:tag@sha256:<hex>) are not passwords. Known misses: after a non-empty user name, a 1-5 digit password
    // before a raw "/", "?" or "#" (reads as a port), and a password with more than 16 colons.
    regex:
      /(?<![a-z0-9+.-])[a-z0-9+.-]+:\/\/(?!\[[\da-f]*:)(?:[^\s/?#:@]+@(?=[^\s/?#:@]+:[^\s/?#@]+@))?(?:[^\s/?#:@]+:(?!\d{1,5}[/?#])|:)(?!@)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s:@]*(?::[^\s:@]*){0,16})@(?!sha(?:256|512):[\da-f]{16})[^\s)>"'`,]*/i,
  },

  {
    name: 'macOS home path',
    placeholder: '<local-path>',
    // Match a real POSIX macOS home root, not Git-Bash/WSL/Windows path
    // fragments such as /c/Users, /mnt/c/Users, or C:/Users.
    regex: /(?<![A-Za-z0-9_:])\/Users\/[^\s)>"'`,]+/,
  },
  {
    name: 'linux home path',
    placeholder: '<local-path>',
    // Not in the path of a web address. The limit keeps the lookbehind short.
    regex: /(?<!\bhttps?:\/\/[\w.:~%+/-]{1,500})\/home\/[^\s)>"'`,]+/,
  },
  {
    name: 'Cursor workspace path',
    placeholder: '<local-path>',
    regex: /(?<![A-Za-z0-9_])\/(?:workspace|workspaces)(?:\/[^\s)>"'`,]+)*/i,
  },
  {
    name: 'temporary path',
    placeholder: '<local-path>',
    regex: /(?<![A-Za-z0-9_])\/(?:private\/)?tmp(?:\/[^\s)>"'`,]+)*/i,
  },
  {
    name: 'Windows absolute path',
    placeholder: '<local-path>',
    // A UNC host may not hold a quote or backslash and a share may not start with a separator, so JSON
    // escapes such as \\n and \\" are not read as UNC paths. Each nesting depth has its own separator.
    regex: WINDOWS_ABSOLUTE_PATH_REGEX,
  },
  {
    name: 'WSL mounted drive path',
    placeholder: '<local-path>',
    regex: /(?<![A-Za-z0-9_])\/mnt\/[A-Za-z]\/[^\s)>"'`,]+/i,
  },
];

export function applyScrubber(content: string, options: ScrubberOptions): ScrubberResult {
  let cleaned = content;
  const redactions: Array<{count: number; name: string}> = [];
  const patterns = [...SCRUBBER_PATTERNS, ...(options.additionalPatterns ?? [])];
  for (const pattern of patterns) {
    const match = new RegExp(pattern.regex.source, pattern.regex.flags).exec(cleaned);
    if (match === null) {
      continue;
    }
    if (!pattern.placeholder || !options.redact) {
      return blockedResult(content, pattern.name, lineAt(cleaned, match.index), pattern.placeholder !== undefined);
    }
    const globalRegex = globalize(pattern.regex);
    const matches =
      Effect.pipe(
        cleaned,
        EffectString.match(globalRegex),
        Effect.Option.getOrElse(() => null),
      ) ?? [];
    cleaned = Effect.pipe(cleaned, EffectString.replace(globalRegex, pattern.placeholder));
    redactions.push({count: matches.length, name: pattern.name});
  }
  return {cleaned, redactions};
}

function blockedResult(content: string, blocker: string, line: number, redactable: boolean): ScrubberResult {
  return {blocker, blockedAt: {line, redactable}, cleaned: content, redactions: []};
}

/** The number of a line, from 1. A redaction never removes a line end, so the number is also correct in the original text. */
function lineAt(content: string, index: number): number {
  return Effect.pipe(content, EffectString.slice(0, index), EffectString.split('\n')).length;
}

// One character of a value that is a plain secret. Quotes, brackets and `*` belong to code or a mask.
const VALUE_CHARACTER = String.raw`[^\s"'\x60<>(){}\[\],;*\\]`;
// The start of a value that names something: a variable, a sample, a digest, an address, a relative or home path, a
// member of a usual settings object, or a type such as Uint8Array.
const NO_SECRET = String.raw`(?!\$|your|example|sha\d+[:-]|[a-z][a-z0-9+.-]{0,20}:\/\/|(?:~|\.{1,2})\/|(?:process|import|environment|env|config|settings|options|secrets|vars?|this|self|os)\??\.|\w{0,30}(?:int|float)\d{1,2}array)`;

/** A value with a letter and a digit, so that a word such as `required` is none. The limits keep each scan short. */
function secretValue(minimum: number): string {
  return (
    `${NO_SECRET}(?=${VALUE_CHARACTER}{0,64}?\\d)(?=${VALUE_CHARACTER}{0,64}?[a-z])` +
    `(?:${VALUE_CHARACTER}{64}|${VALUE_CHARACTER}{${minimum},63}(?!${VALUE_CHARACTER}|\\())`
  );
}

// Markdown marks can close before or after the colon. A quote after it closes the text of a command: `grep 'password='`.
const COLON = String.raw`[\\"'\x60*_]{0,6}[ \t]{0,4}[:=][*_]{0,6}[ \t]{0,4}[\\"'\x60*_]{0,6}`;
// The next cell, only in a line that starts with `|`: a shell pipe or a union type in code is no table row.
const NEXT_CELL = String.raw`[\x60*_:]{0,6}[ \t]{0,200}\|(?<=(?:^|\n)[ \t>]{0,8}\|[^\n]{0,200})[ \t]{1,40}[\x60*_]{0,6}`;
const ASSIGNMENT_SEPARATOR = `(?:${COLON}|${NEXT_CELL})`;
// `token` also names counts and short references, so its value must be longer. Each group is the text before the value.
const CREDENTIAL_ASSIGNMENT = new RegExp(
  `((?:pass(?:word|wd|phrase)|secret|(?:api|access|private|secret)[ _-]?key)${ASSIGNMENT_SEPARATOR})${secretValue(8)}|` +
    `(token${ASSIGNMENT_SEPARATOR})${secretValue(20)}`,
  'i',
);

const AUTHORIZATION_SCHEME = '(?:basic|digest|token|api-?key|negotiate|ntlm|oauth|hawk|ssws|dpop|geniekey|splunk)';
const FILE_PATH = String.raw`[\w.@-]*(?:/[\w.@-]+)+\.[a-z]{1,5}(?!\w)`;
const AUTHORIZATION = String.raw`authorization[\w.-]{0,40}${ASSIGNMENT_SEPARATOR}(?:[ \t]{0,40}\r?\n)?[ \t]{0,40}\[?(?:bearer|${AUTHORIZATION_SCHEME})[ \t]{1,8}(?!${FILE_PATH})`;
// Digest and other schemes give the credential in a list: `username="u", response="V"`. A line can end after a comma.
const PARAMETER = String.raw`[\w-]{1,40}=(?:\\{0,4}"[^"\n]{0,2000}"|'[^'\n]{0,2000}'|\[REDACTED\]|[^\s"',\\\x60)\]}]{0,2000})`;
const NEXT_PARAMETER = String.raw`(?:[ \t]{0,4},[ \t,]{0,8}(?:\r?\n[ \t]{0,40})?|[ \t]{1,8})`;
const AUTHORIZATION_CREDENTIAL = new RegExp(
  String.raw`${AUTHORIZATION}(?:${PARAMETER}${NEXT_PARAMETER}){0,20}(?:[\w-]{1,40}=[\\"']{0,5})?${secretValue(8)}`,
  'i',
);

const CREDENTIAL_VALUE_NAME = 'password, secret, key or token value';

/**
 * The check of text that goes to a team: the catalog, and values under a credential key. The catalog does not have the
 * other rules, because it also stops the import of files and of notes that a team already has.
 */
export function applyPublicationScrubber(content: string, options: Pick<ScrubberOptions, 'redact'>): ScrubberResult {
  const result = applyScrubber(content, {
    ...options,
    additionalPatterns: [
      {name: CREDENTIAL_VALUE_NAME, regex: CREDENTIAL_ASSIGNMENT},
      {name: 'authorization header', regex: AUTHORIZATION_CREDENTIAL},
    ],
  });
  if (result.blocker !== undefined) return result;
  const line = labeledSecretLine(result.cleaned);
  return line === undefined ? result : blockedResult(content, CREDENTIAL_VALUE_NAME, line, false);
}

export function scrubberBlocker(content: string): string | undefined {
  return applyScrubber(content, {redact: false}).blocker;
}

export function detectSecretMatches(content: string): readonly string[] {
  const matches: string[] = [];
  for (const pattern of SCRUBBER_PATTERNS) {
    if (matchesPattern(pattern.regex, content)) {
      matches.push(pattern.name);
    }
  }
  return matches;
}

export function credentialScrubberBlocker(content: string): string | undefined {
  for (const pattern of SCRUBBER_PATTERNS) {
    if (pattern.placeholder === undefined && matchesPattern(pattern.regex, content)) {
      return pattern.name;
    }
  }
  return undefined;
}

/** A line that starts a key of each format. The cut of a text puts it back. */
const PRIVATE_KEY_HEADER_LINES = {
  pem: '-----BEGIN PRIVATE KEY-----',
  ssh2: '---- BEGIN SSH2 PRIVATE KEY ----',
  putty: 'PuTTY-User-Key-File-3: ssh-key',
} as const;
type PrivateKeyFormat = keyof typeof PRIVATE_KEY_HEADER_LINES;

/** More characters than a marker has. */
const PRIVATE_KEY_MARKER_LIMIT = 128;

interface PrivateKeyRange {
  readonly start: number;
  readonly end: number;
  /** The format of a key without an end mark. */
  readonly open?: PrivateKeyFormat;
}

function privateKeyMarker(marker: RegExpMatchArray): {readonly format: PrivateKeyFormat; readonly begins: boolean} {
  const {pem, ssh2, putty = ''} = marker.groups ?? {};
  if (pem !== undefined) return {format: 'pem', begins: pem === 'BEGIN'};
  if (ssh2 !== undefined) return {format: 'ssh2', begins: ssh2 === 'BEGIN'};
  return {format: 'putty', begins: Effect.pipe(putty, EffectString.startsWith('PuTTY'))};
}

/**
 * The private keys of a text, in order. A key goes from its header to the first end mark of the same format after it, or
 * to the end of the text. The text can start inside a key, so an end mark without a header closes a key that starts at
 * the text start or at the end of the previous key.
 */
function privateKeyRanges(content: string): readonly PrivateKeyRange[] {
  const ranges: PrivateKeyRange[] = [];
  let previousEnd = 0;
  let header: {readonly format: PrivateKeyFormat; readonly start: number} | undefined;
  for (const marker of Effect.pipe(content, EffectString.matchAll(globalize(PRIVATE_KEY_MARKER)))) {
    const start = marker.index ?? 0;
    const {begins, format} = privateKeyMarker(marker);
    if (begins) {
      header ??= {format, start};
      continue;
    }
    if (header !== undefined && header.format !== format) continue;
    const end = start + marker[0].length;
    ranges.push({start: header?.start ?? previousEnd, end});
    previousEnd = end;
    header = undefined;
  }
  if (header !== undefined) ranges.push({start: header.start, end: content.length, open: header.format});
  return ranges;
}

/**
 * Replaces each private key, with its header and end mark, with `<secret>`. With `keepLines`, the line ends of the key
 * stay, so each other line keeps its number.
 */
export function redactPrivateKeys(content: string, options: {readonly keepLines?: boolean} = {}): string {
  const ranges = privateKeyRanges(content);
  if (ranges.length === 0) return content;
  const output: string[] = [];
  let cursor = 0;
  for (const {start, end} of ranges) {
    output.push(Effect.pipe(content, EffectString.slice(cursor, start)), '<secret>');
    if (options.keepLines === true)
      output.push(Effect.pipe(content, EffectString.slice(start, end), EffectString.replace(/[^\n]+/gu, '')));
    cursor = end;
  }
  output.push(Effect.pipe(content, EffectString.slice(cursor)));
  return EffectArray.join(output, '');
}

/**
 * The last `maximum` characters of a text. When the cut is inside a private key, the rest of the key is dropped or gets
 * a header line again, so that a later redaction removes it. Only the dropped part and a short overlap are searched, so
 * `maximum` must not be less than the length of a marker. That header line can make the result longer than `maximum`.
 */
export function redactableTail(content: string, maximum: number): string {
  const cut = content.length - maximum;
  if (cut <= 0) return content;
  const overlap = Effect.pipe(content, EffectString.slice(0, cut + PRIVATE_KEY_MARKER_LIMIT));
  // The overlap can end inside a MAC. Without these digits the key stays open, and the complete MAC closes it later.
  const searched = Effect.pipe(overlap, EffectString.replace(/(?<![0-9A-Fa-f])[0-9A-Fa-f]+$/, ''));
  const key = Effect.Option.getOrUndefined(EffectArray.findLast(privateKeyRanges(searched), ({start}) => start < cut));
  if (key?.open !== undefined)
    return `${PRIVATE_KEY_HEADER_LINES[key.open]}\n${Effect.pipe(content, EffectString.slice(cut))}`;
  return Effect.pipe(content, EffectString.slice(Math.max(cut, key?.end ?? 0)));
}

export function redactSensitiveText(content: string): string {
  return redactWithPatterns(content, SCRUBBER_PATTERNS);
}

/** Redacts credentials only; local paths stay, for text that names local commands to run. */
export function redactCredentialText(content: string): string {
  return redactWithPatterns(content, CREDENTIAL_PATTERNS);
}

const CREDENTIAL_PATTERNS = EffectArray.filter(SCRUBBER_PATTERNS, ({placeholder}) => placeholder === undefined);

// The order matters: the assignment redaction would remove a key header after `password=` and keep the rest of the key,
// and each rule after the patterns could remove the start of a text that a pattern finds.
function redactWithPatterns(content: string, patterns: readonly ScrubberPattern[]): string {
  let redacted = redactCredentialAssignments(redactPrivateKeys(content));
  for (const {placeholder, regex} of patterns)
    redacted = Effect.pipe(redacted, EffectString.replace(globalize(regex), placeholder ?? '<secret>'));
  redacted = redactValuesBelowKeys(redactPublicationAssignments(redactCredentialAssignments(redacted, true)));
  return Effect.pipe(redacted, EffectString.replace(AUTHORIZATION_VALUE, '$1[REDACTED]'));
}

// The value after a scheme is a list, a value that blocks a publication, or the last word of the text or line. A word of
// letters only is normal text: `Authorization: Basic access`.
const AUTHORIZATION_VALUE = new RegExp(
  String.raw`(${AUTHORIZATION})(?:${PARAMETER}(?:${NEXT_PARAMETER}${PARAMETER}){0,20}|${secretValue(8)}${VALUE_CHARACTER}*|` +
    String.raw`(?![a-z]+[.:!?]*(?:[\s\\"'\x60]|$))${NO_SECRET}${VALUE_CHARACTER}+(?=[\\"'\x60]|[ \t]{0,40}(?:\r?\n|$)))`,
  'gi',
);

const KEY_LINE_END = String.raw`[\w.-]{0,40}[*_\x60]{0,6}[ \t]{0,4}[:=][*_]{0,6}[ \t]{0,40}`;
const LINE_START = String.raw`(?:[ \t>]{0,20}\r?\n){0,8}[ \t]{0,12}(?:(?:>|[-+*]|\d{1,3}[.)])[ \t]{1,8}){0,4}`;
const FENCE = '(?:\x60{3,6}|~{3,6})';
const FENCE_LINE = String.raw`(?:\r?\n${LINE_START})?${FENCE}[^\n\x60]{0,80}\n${LINE_START}`;
const NEXT_LINE = String.raw`\r?\n${LINE_START}(?!${FENCE})[*_\x60]{0,2}`;
const PASSWORD_KEY = 'pass(?:word|wd|phrase)';
// Below a password key, the first line in a fence or a line with one word is the value. Below each other key, the value
// has the form that blocks a publication: a list or a fence there often holds names from the code, which recall finds.
const VALUE_BELOW_KEY = new RegExp(
  String.raw`(${PASSWORD_KEY}${KEY_LINE_END}${FENCE_LINE})(?!${FENCE}|>)\S[^\r\n]*|` +
    String.raw`(${PASSWORD_KEY}${KEY_LINE_END}${NEXT_LINE})(?=[^\sA-Za-z0-9]{0,64}[A-Za-z0-9])(?!\[REDACTED\])\S*[^\s:](?=[ \t]{0,40}(?:\r?\n|$))|` +
    `((?:secret|(?:api|access|private|secret)[ _-]?key)${KEY_LINE_END}(?:${FENCE_LINE}|${NEXT_LINE}))(?!${FILE_PATH})${secretValue(8)}${VALUE_CHARACTER}*|` +
    `((?:token|authorization|credential|session)${KEY_LINE_END}(?:${FENCE_LINE}|${NEXT_LINE}))(?!${FILE_PATH})${secretValue(20)}${VALUE_CHARACTER}*`,
  'gi',
);
const HAS_FENCE = new RegExp(FENCE);
const FENCE_LINE_START = new RegExp(
  String.raw`^[ \t>]{0,20}(?:(?:[-+*]|\d{1,3}[.)])[ \t]{1,8})?${FENCE}(?![^\n]*\x60)`,
  'gm',
);

/** Replaces the value on a line below its key, in a fence or after a list or quote mark. */
function redactValuesBelowKeys(content: string): string {
  let position = 0;
  let inFence = false;
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- Effect String.replace does not accept a replacer callback.
  return content.replace(VALUE_BELOW_KEY, (match: string, ...groups: readonly (string | number | undefined)[]) => {
    const offset = Number(groups[4]);
    const before = Effect.pipe(content, EffectString.slice(position, offset));
    if (EffectArray.fromIterable(EffectString.matchAll(FENCE_LINE_START)(before)).length % 2 === 1) inFence = !inFence;
    position = offset + match.length;
    const key = String(groups[0] ?? groups[1] ?? groups[2] ?? groups[3]);
    if (HAS_FENCE.test(key)) {
      inFence = !inFence;
      // The fence closes the block that holds the key, so the text after it is not the value.
      if (!inFence) return match;
    }
    return `${key}[REDACTED]`;
  });
}

// A match can end inside a value: after 64 characters, or before punctuation. The value goes on while a value character
// follows the punctuation, so the comma of `V, then` and the end of the JSON string in `"V","b"` stay.
const CREDENTIAL_ASSIGNMENT_TO_END = new RegExp(
  `(?:${CREDENTIAL_ASSIGNMENT.source})(?:${VALUE_CHARACTER}+|[<>(){}\\[\\],;*\\\\]*["'\x60]?(?=${VALUE_CHARACTER}))*`,
  `${CREDENTIAL_ASSIGNMENT.flags}g`,
);

/** Replaces each value that blocks a publication under a credential key. The key stays visible. */
function redactPublicationAssignments(content: string): string {
  return Effect.pipe(content, EffectString.replace(CREDENTIAL_ASSIGNMENT_TO_END, '$1$2[REDACTED]'));
}

function indexOrEnd(content: string, character: string, start: number): number {
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- The native search position argument changes the search origin; Effect String has no position parameter.
  const index = content.indexOf(character, start);
  return index < 0 ? content.length : index;
}

// The end of a Markdown label or of a table cell is not the value: `**Password:** value`.
const ONLY_MARKS = /^[*_|]{1,6}$/;
// The start of a fence is not the value either, but in a line with more text it can hold the value.
const ONLY_FENCE = /(?:`{3,6}|~{3,6})[\w+#.-]{0,20}[ \t]*(?:\r?\n|$)/y;
// On a later line than the key, the mark of a list, quote, heading or rule and the name of the next field are not the
// value: an empty `token:` before `status: active`.
const LATER_LINE_MARKS = /^(?:>{1,4}|[-+]|-{3,10}|#{1,6}|\d{1,3}[.)]|[a-z_.-]{1,64}:)$/i;

// A scheme before its credential is not the value. In `Authorization: token : V` the word is a key, not a scheme. After an
// open backtick or bracket, only a complete pair counts: other text can follow the credential without a space.
const SCHEME_BEFORE_VALUE = new RegExp(
  String.raw`(?:[*_]{1,3})?${AUTHORIZATION_SCHEME}(?=\s{1,8}[^\s:=])|` +
    String.raw`[\x60[]${AUTHORIZATION_SCHEME}(?=[ \t]{1,8}[^\s"'\x60\]]{1,2000}[\x60\]](?!\w))`,
  'iy',
);
// `password => "V"` in PHP or Ruby. Without the quotes it is a function in code. Only a complete string without another
// key counts, because the end of the word is the safer end for other text.
const ARROW_BEFORE_STRING =
  /=>[ \t]{0,40}(?:(\\{0,8}["'])(?:(?!\w[ \t]{0,40}[:=])[^"'\\\n]){1,500}\1|\[REDACTED\])(?=[,;)\]}]{0,8}(?:\s|$)(?![ \t]{0,40}[:=]))/y;
const REPLACED_VALUE = /["']?(?:\[REDACTED\]|<secret>)/y;

/**
 * With `readsNextKey`, after the patterns: the name of the next field that follows an empty key is a key too, as in
 * `credentials:` before `password: x`, and a value with an open quote goes to the end of its line.
 */
function redactCredentialAssignments(content: string, readsNextKey = false): string {
  const output: string[] = [];
  let cursor = 0;
  let search = 0;
  // Keep both positions: searching again at each separator is quadratic when the other one is absent or far away.
  let colon = -1;
  let equals = -1;
  let newline = -1;
  while (search < content.length) {
    if (colon < search) colon = indexOrEnd(content, ':', search);
    if (equals < search) equals = indexOrEnd(content, '=', search);
    const separator = Math.min(colon, equals);
    if (separator === content.length) break;
    search = separator + 1;
    let keyEnd = separator;
    while (keyEnd > cursor && isAssignmentWhitespace(content[keyEnd - 1])) keyEnd -= 1;
    let nameEnd = keyEnd;
    if (nameEnd > cursor && isQuote(content[nameEnd - 1])) {
      nameEnd -= 1;
      while (nameEnd > cursor && content[nameEnd - 1] === '\\') nameEnd -= 1;
    }
    let keyStart = nameEnd;
    while (keyStart > cursor && isCredentialKeyCharacter(content[keyStart - 1])) keyStart -= 1;
    const key = Effect.pipe(content, EffectString.slice(keyStart, nameEnd), EffectString.toLowerCase);
    if (!sensitiveCredentialKey(key)) continue;
    ARROW_BEFORE_STRING.lastIndex = separator;
    let valueStart = ARROW_BEFORE_STRING.test(content) ? search + 1 : search;
    let onLaterLine = false;
    while (valueStart < content.length && isAssignmentWhitespace(content[valueStart])) {
      if (content[valueStart] === '\n') onLaterLine = true;
      valueStart += 1;
    }
    const quoting = Effect.pipe(content, EffectString.slice(nameEnd, keyEnd));
    if (
      TOKEN_COUNT_KEY.test(key) &&
      // A number on a later line than its key can be unrelated.
      !Effect.pipe(content, EffectString.slice(keyEnd, valueStart), EffectString.includes('\n')) &&
      visibleTokenCount(content, cursor, keyStart, quoting, valueStart)
    )
      continue;
    let valueEnd: number | undefined;
    let delimiter = '';
    if (quoting === '') {
      const lineEnd = openQuoteEnd(content, valueStart);
      // Before the search for the end of the value: in text without spaces, each search reads the rest of the line.
      REPLACED_VALUE.lastIndex = valueStart;
      if (readsNextKey && lineEnd === undefined && REPLACED_VALUE.test(content)) continue;
      valueEnd = credentialValueEnd(content, valueStart);
      const value = Effect.pipe(content, EffectString.slice(valueStart, valueEnd));
      ONLY_FENCE.lastIndex = valueStart;
      SCHEME_BEFORE_VALUE.lastIndex = valueStart;
      if (
        ONLY_MARKS.test(value) ||
        ONLY_FENCE.test(content) ||
        (onLaterLine && LATER_LINE_MARKS.test(value)) ||
        (Effect.pipe(key, EffectString.includes('authorization')) && SCHEME_BEFORE_VALUE.test(content))
      ) {
        if (!readsNextKey) search = valueEnd ?? search;
        continue;
      }
      // The first pass keeps the quote and the words after the first one, because a pattern can need them.
      if (lineEnd !== undefined) {
        if (readsNextKey) valueEnd = lineEnd;
        else valueStart += 1;
      }
    } else if (readsNextKey) {
      // The first pass reads each key in quotes.
      continue;
    } else {
      const numberEnd = jsonNumberEnd(content, valueStart);
      if (numberEnd !== undefined) {
        valueEnd = numberEnd;
        delimiter = quoting;
      } else {
        let quote = valueStart;
        while (content[quote] === '\\') quote += 1;
        const escapes = quote - valueStart;
        if (!isQuote(content[quote])) continue;
        // The same quote at a different escape level closes the string that contains the key.
        if (content[quote] === content[keyEnd - 1] && escapes !== keyEnd - 1 - nameEnd) continue;
        if (newline < valueStart) newline = indexOrEnd(content, '\n', valueStart);
        valueStart = quote + 1;
        valueEnd = quotedValueEnd(content, valueStart, escapes, newline, onLaterLine);
      }
    }
    if (valueEnd === undefined) continue;
    output.push(Effect.pipe(content, EffectString.slice(cursor, valueStart)), delimiter, '[REDACTED]', delimiter);
    cursor = valueEnd;
    search = valueEnd;
  }
  output.push(Effect.pipe(content, EffectString.slice(cursor)));
  return EffectArray.join(output, '');
}

function isQuote(value: string | undefined): boolean {
  return value === '"' || value === "'";
}

// The complete key, in lower case, with one separator style. `new_tokens` alone is not a count.
const TOKEN_COUNT_KEY =
  /^-{0,2}(?:(?:max|min)([_-]?)(?:(?:input|output|prompt|completion|total|context|reasoning|thinking|new)\1)?tokens|(?:budget|input|output|prompt|completion|total|context|reasoning|thinking)[_-]?tokens|token[_-]?(?:count|limit|budget))$/;
const TOKEN_COUNT_KEY_BOUNDARY = /[ \t\r\n\v\f([{,;`]/;
// An unquoted value reads to the next whitespace, so only closing punctuation can follow the number.
const UNQUOTED_TOKEN_COUNT = /\d{1,9}[,;.)\]}`"'\\]*(?![^ \t\r\n\v\f])/y;
// The same end as jsonNumberEnd: the text after it is not part of the value.
const QUOTED_TOKEN_COUNT = /\d{1,9}(?=[\s,}\]\\"']|$)/y;

/** The same rule for a parsed value: a whole number of at most nine digits under a complete token-count key. */
export function isVisibleTokenCount(key: string, value: unknown): boolean {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= 999_999_999 &&
    TOKEN_COUNT_KEY.test(Effect.pipe(key, EffectString.toLowerCase))
  );
}

/** A short plain number under a token-count key stays visible when the key is complete and not part of a redacted value. */
function visibleTokenCount(
  content: string,
  cursor: number,
  keyStart: number,
  quoting: string,
  valueStart: number,
): boolean {
  const opening = keyStart - quoting.length;
  if (opening !== 0 && opening <= cursor) return false;
  const completeKey =
    quoting === ''
      ? opening === 0 || TOKEN_COUNT_KEY_BOUNDARY.test(content[opening - 1])
      : Effect.pipe(content, EffectString.slice(opening, keyStart)) === quoting && content[opening - 1] !== '\\';
  const count = quoting === '' ? UNQUOTED_TOKEN_COUNT : QUOTED_TOKEN_COUNT;
  count.lastIndex = valueStart;
  return completeKey && count.test(content);
}

const JSON_NUMBER = /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i;
const JSON_NUMBER_DELIMITER = /[\s,}\]\\"']/g;

function jsonNumberEnd(content: string, start: number): number | undefined {
  JSON_NUMBER_DELIMITER.lastIndex = start;
  const end = JSON_NUMBER_DELIMITER.exec(content)?.index ?? content.length;
  return JSON_NUMBER.test(Effect.pipe(content, EffectString.slice(start, end))) ? end : undefined;
}

function quotedValueEnd(
  content: string,
  start: number,
  escapes: number,
  lineEnd: number,
  onLaterLine: boolean,
): number | undefined {
  const quote = content[start - 1];
  let closing = indexOrEnd(content, quote, start);
  while (closing < lineEnd) {
    let run = 0;
    while (content[closing - run - 1] === '\\') run += 1;
    // Each JSON string level doubles the backslashes and adds one, so a longer run can be an escaped quote.
    if (run % (2 * (escapes + 1)) === escapes) break;
    closing = indexOrEnd(content, quote, closing + 1);
  }
  let end = closing - escapes;
  if (closing >= lineEnd) {
    end = lineEnd < content.length ? nextLineCueStart(content, start, lineEnd) : lineEnd;
  } else if (onLaterLine) {
    // In YAML the string on the next line can be a nested key.
    let separator = closing + 1;
    while (content[separator] === ' ') separator += 1;
    if (content[separator] === ':') return undefined;
  }
  return end > start ? end : undefined;
}

/**
 * The credential can be on the next line, where the rules find it only after its key or scheme. Returns the start of a
 * sensitive key, a scheme, or both at the end of the line; `lineEnd` when there is none.
 */
function nextLineCueStart(content: string, start: number, lineEnd: number): number {
  const back = (from: number, matches: (value: string | undefined) => boolean) => {
    let index = from;
    while (index > start && matches(content[index - 1])) index -= 1;
    return index;
  };
  const textEnd = back(lineEnd, isAssignmentWhitespace);
  const tail = Effect.pipe(content, EffectString.slice(Math.max(start, textEnd - 7), textEnd));
  const schemeStart = textEnd - (/\b(?:bearer|basic)$/i.exec(tail)?.[0].length ?? 0);
  const separator = back(schemeStart, isAssignmentWhitespace) - 1;
  if (separator > start && (content[separator] === ':' || content[separator] === '=')) {
    const keyEnd = back(separator, isAssignmentWhitespace);
    const keyStart = back(keyEnd, isCredentialKeyCharacter);
    const key = Effect.pipe(content, EffectString.slice(keyStart, keyEnd), EffectString.toLowerCase);
    if (sensitiveCredentialKey(key)) return keyStart;
  }
  return schemeStart < textEnd ? schemeStart : lineEnd;
}

function sensitiveCredentialKey(key: string): boolean {
  return (
    Effect.pipe(key, EffectString.includes('token')) ||
    Effect.pipe(key, EffectString.includes('secret')) ||
    Effect.pipe(key, EffectString.includes('password')) ||
    Effect.pipe(key, EffectString.includes('apikey')) ||
    Effect.pipe(key, EffectString.includes('api_key')) ||
    Effect.pipe(key, EffectString.includes('api-key')) ||
    Effect.pipe(key, EffectString.includes('authorization')) ||
    Effect.pipe(key, EffectString.includes('credential')) ||
    Effect.pipe(key, EffectString.includes('session'))
  );
}

/**
 * The end of the line when the value starts with a quote that does not close. A quote before a space closes the text of a
 * command: `grep 'password=' file`.
 */
function openQuoteEnd(content: string, start: number): number | undefined {
  const quote = content[start];
  if (!isQuote(quote) || start + 1 >= content.length || isAssignmentWhitespace(content[start + 1])) return undefined;
  if (indexOrEnd(content, quote, start + 1) < content.length) return undefined;
  const lineEnd = indexOrEnd(content, '\n', start);
  return content[lineEnd - 1] === '\r' ? lineEnd - 1 : lineEnd;
}

function credentialValueEnd(content: string, start: number): number | undefined {
  if (start >= content.length || isAssignmentWhitespace(content[start])) return undefined;
  const quote = content[start];
  if (quote === '"' || quote === "'") {
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- The native search position argument changes the search origin; Effect String has no position parameter.
    const closing = content.indexOf(quote, start + 1);
    if (closing > start + 1) return closing + 1;
  }
  if (
    Effect.pipe(content, __effectPipeInput => {
      const __effectPipeStage0 = Effect.pipe(__effectPipeInput, EffectString.slice(start, start + 'Bearer'.length));
      const __effectPipeStage1 = Effect.pipe(__effectPipeStage0, EffectString.toLowerCase);
      return __effectPipeStage1;
    }) === 'bearer'
  ) {
    let tokenStart = start + 'Bearer'.length;
    if (isAssignmentWhitespace(content[tokenStart])) {
      while (tokenStart < content.length && isAssignmentWhitespace(content[tokenStart])) tokenStart += 1;
      let tokenEnd = tokenStart;
      while (
        tokenEnd < content.length &&
        !isAssignmentWhitespace(content[tokenEnd]) &&
        content[tokenEnd] !== '"' &&
        content[tokenEnd] !== "'"
      ) {
        tokenEnd += 1;
      }
      if (tokenEnd > tokenStart) return tokenEnd;
    }
  }
  let end = start;
  while (end < content.length && !isAssignmentWhitespace(content[end])) end += 1;
  return end > start ? end : undefined;
}

function isCredentialKeyCharacter(value: string | undefined): boolean {
  if (!value) return false;
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- This runs for each key character; an Option for each one makes JSON 1.5 times slower.
  const code = value.charCodeAt(0);
  return (
    value === '_' ||
    value === '.' ||
    value === '-' ||
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122)
  );
}

function isAssignmentWhitespace(value: string | undefined): boolean {
  return value === ' ' || value === '\t' || value === '\r' || value === '\n' || value === '\v' || value === '\f';
}

const globalPatterns = new WeakMap<RegExp, {readonly source: string; readonly flags: string; readonly regex: RegExp}>();
const MAXIMUM_CACHED_PATTERN_CODE_UNITS = 64 * 1_024;

function globalize(regex: RegExp): RegExp {
  // Patterns are public and may be recompiled in place. Observe both inputs
  // on every use, and keep the stateful matching clone private.
  const flags = regex.flags;
  const source = regex.source;
  const cached = globalPatterns.get(regex);
  if (cached?.source === source && cached.flags === flags) {
    cached.regex.lastIndex = 0;
    return cached.regex;
  }
  const globalRegex = new RegExp(source, Effect.pipe(flags, EffectString.includes('g')) ? flags : `${flags}g`);
  if (source.length <= MAXIMUM_CACHED_PATTERN_CODE_UNITS)
    globalPatterns.set(regex, {source, flags, regex: globalRegex});
  else globalPatterns.delete(regex);
  return globalRegex;
}

function matchesPattern(regex: RegExp, content: string): boolean {
  return new RegExp(regex.source, regex.flags).test(content);
}

// Only for text that goes to a team: it also finds values with quotes, brackets and other special characters. The
// redaction does not use it, because it could cut code.

// `pass` also ends normal words and names in code: `bypass`, `first pass`, `isFirstPass`. A number can follow the name.
const PASSWORD_LABEL = String.raw`(?:pass(?:word|wd|phrase|code)|pwd|(?:(?<![a-z]|[a-z][ \t])|(?<=(?:db|pg|sql|smtp|user|root|admin)[ \t]?))pass)(?:[_-]?\d{1,3})?`;
const CREDENTIAL_LABEL = `(?:${PASSWORD_LABEL}|secret|(?:api|access|private|secret)[ _-]?key|(?<long>token))`;
// `Password (staging):` or `password for db:`. Without the space, the brackets hold the parameters of a function.
const LABEL_REMARK = String.raw`(?:[*_\x60]{0,6}[ \t]{1,4}(?:\([^()\n]{1,60}\)|for(?:[ \t]{1,4}[\w.@-]{1,40}){1,3}))?`;
const LABEL_COLON = String.raw`${LABEL_REMARK}(?:[ \t]{0,4}(?::=[ \t]{0,4}["'\x60]?|:[ \t]{0,4}str(?:ing)?[ \t]{0,4}=[ \t]{0,4}["'\x60])|\\{0,4}["'\x60]?[ \t]{0,4}=>[ \t]{0,4}\\{0,4}["'\x60]|${COLON})`;
const LINE_BELOW = String.raw`(?:[|>][-+]?)?[ \t]{0,40}(?:${FENCE_LINE}|${NEXT_LINE})["'\x60]?(?=\S{1,300}[ \t]{0,40}(?:\r?\n|$))`;
// `mysql -pV`, `curl -u user:V` and `docker login --password V`.
const COMMAND_OPTION =
  String.raw`\bmysql(?:dump|admin)?\b[^\n]{0,200}?[ \t]-p["']?|` +
  String.raw`\bcurl\b[^\n]{0,200}?[ \t](?:-u|--user)[ \t=]{0,4}["']?[^\s:"']{1,64}:|--password[ \t]{1,4}["']?`;
/** A credential name and all text before its value, which is after the colon or alone on a line below. */
const LABEL_BEFORE_VALUE = new RegExp(`${CREDENTIAL_LABEL}${LABEL_COLON}(?:${LINE_BELOW})?|${COMMAND_OPTION}`, 'gi');
const CELL_LABEL_END = String.raw`${LABEL_REMARK}[*_\x60: \t]{0,6}$`;
const LABEL_CELL = new RegExp(`${CREDENTIAL_LABEL}${CELL_LABEL_END}`, 'i');
// Below `Secret` and `Token`, a table often holds names.
const COLUMN_LABEL = new RegExp(`(?:${PASSWORD_LABEL}|(?:api|access|private|secret)[ _-]?key)${CELL_LABEL_END}`, 'i');
// The line below the header, also in the output of psql.
const TABLE_RULE = /^[-|+: \t]+$/;

/** The check reads at most this many characters of a value, so many names in one line stay fast. */
const VALUE_LIMIT = 300;
// The value ends before the next field, `;Database=` or `,"port":`, before an escape of the string that holds it, and
// where code closes the expression that holds it: `null})).status` or `value1')`.
const VALUE_END = /\s|\\[nrt"'\x60]|[,;&]["']?[\w-]+["']?[:=]|[)\]}](?=[)\]}.,;])|["'\x60](?=[)\]},;])/;

const SECRET_START = new RegExp(`^${NO_SECRET}`, 'i');
/** Text that names, hides or computes a value: a variable, a template, a sample, a mask, a list, a pattern or a type. */
const NO_VALUE = new RegExp(
  EffectArray.join(
    [
      `^${FILE_PATH}`,
      String.raw`^/(?:[\w.@/-]*$|[\^[(\\])`,
      String.raw`^>[\w$.]*\(`,
      String.raw`\$[{(]|#\{|\{[{%]|<%|^[bfr]{1,2}["']`,
      String.raw`\*{3}|\.{3}|\u2026|\u2022|x{4}`,
      String.raw`^%[\w-]+%|^\d{1,5}:\d|^[\w-]+:$`,
      String.raw`^(?:argon2|pbkdf2|base64)[\w-]*$`,
      String.raw`^<(?:[^<>]*>[\W_]*|[a-z][\w-]*|\w+>.*</\w+>[\W_]*)$`,
      String.raw`^[([{].*[)\]}][.,;:]*$|^\[\]`,
      String.raw`^[([{]["']?[\w$-]+["']?[:,]`,
      String.raw`\\[dws]|\[\^?(?:a-z|0-9)|\(\.[*+]`,
      String.raw`^[\w$.]+<[\w$.,<>[\]|"']*(?:>[)\]?!,;=]*|,)$`,
    ],
    '|',
  ),
  'i',
);
/** `AUTH0_CLIENT_SECRET` or `apps/web2/src`. The case matters. */
const VARIABLE_OR_PATH = /^(?:[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+|[a-z0-9.@_-]*(?:\/[a-z0-9.@_-]*)+)$/;
const CODE_CALL = /^!?[\w$]+(?:[?!]?\.[\w$]+)*(?:\?\.)?(?=[([])/;
const AFTER_CALL = /^(?:$|[\s.,;:?)\]}"'\x60([]|!\.)/;

function labeledSecretLine(content: string): number | undefined {
  for (const {0: label, groups, index = 0} of Effect.pipe(content, EffectString.matchAll(LABEL_BEFORE_VALUE))) {
    // The output of a test: `--- PASS: TestShareV2`.
    if (/^PASS\W*:/.test(label) && !/[\w.-]/.test(content[index - 1] ?? '')) continue;
    const start = index + label.length;
    const text = Effect.pipe(content, EffectString.slice(start, start + VALUE_LIMIT));
    const quote = content[start - 1];
    const closing = isQuote(quote) || quote === '\x60' ? indexOrEnd(text, quote, 0) : text.length;
    if (isSecretValue(text, closing, groups?.long)) return lineAt(content, start);
  }
  return tableSecretLine(content);
}

/** `text` starts with the value and goes on after it, so that a call with spaces in it is complete. */
function isSecretValue(text: string, limit: number, long: string | undefined): boolean {
  const end = Math.min(limit, VALUE_END.exec(text)?.index ?? text.length);
  const value = Effect.pipe(text, EffectString.slice(0, end), EffectString.replace(/[*_.,]{1,10}$/, ''));
  return (
    value.length >= (long === undefined ? 8 : 20) &&
    /[a-z]/i.test(value) &&
    /\d/.test(value) &&
    SECRET_START.test(value) &&
    !NO_VALUE.test(value) &&
    !VARIABLE_OR_PATH.test(value) &&
    !startsWithCall(Effect.pipe(text, EffectString.slice(0, limit)))
  );
}

/** `hash2(value, 10)` or `users[0].name`. In a password, a bracket does not close, or the text goes on after it. */
function startsWithCall(text: string): boolean {
  const name = CODE_CALL.exec(text)?.[0];
  if (name === undefined) return false;
  let depth = 0;
  for (let index = name.length; index < text.length && text[index] !== '\n'; index += 1) {
    if (/[([{]/.test(text[index])) depth += 1;
    else if (/[)\]}]/.test(text[index])) depth -= 1;
    if (depth === 0) return AFTER_CALL.test(Effect.pipe(text, EffectString.slice(index + 1, index + 3)));
  }
  return /^[^\n]*(?:[([{,]|=>)[ \t\r]*(?:\n|$)/.test(text);
}

/** Reads the cell after a credential name, and each column of a table that has a password or a key as its header. */
function tableSecretLine(content: string): number | undefined {
  let header: readonly string[] = [];
  let columns: readonly number[] = [];
  let lineNumber = 0;
  for (const line of Effect.pipe(content, EffectString.split('\n'))) {
    lineNumber += 1;
    const row = Effect.pipe(line, EffectString.replace(/^[ \t>]{1,20}/, ''), EffectString.trimEnd);
    const isRule = TABLE_RULE.test(row);
    if (!isRule && !Effect.pipe(row, EffectString.includes('|'))) {
      header = [];
      columns = [];
      continue;
    }
    // The output of mysql also has a rule above the header and below the last row.
    if (isRule) {
      if (header.length > 0)
        columns = EffectArray.flatMap(header, (cell, index) => (COLUMN_LABEL.test(cell) ? [index] : []));
      header = [];
      continue;
    }
    const cells = EffectArray.map(
      Effect.pipe(row, EffectString.replace(/^\|/, ''), EffectString.split(/(?<!\\)\|/)),
      cell =>
        Effect.pipe(
          cell,
          EffectString.trim,
          EffectString.replace(/^[*_\x60]{1,6}|[*_\x60]{1,6}$/g, ''),
          EffectString.slice(0, VALUE_LIMIT),
        ),
    );
    for (const index of columns) {
      if (index >= cells.length) break;
      if (!/\s/.test(cells[index]) && isSecretValue(cells[index], cells[index].length, undefined)) return lineNumber;
    }
    if (Effect.pipe(row, EffectString.startsWith('|')))
      for (let index = 1; index < cells.length; index += 1) {
        const label = LABEL_CELL.exec(cells[index - 1]);
        if (label !== null && isSecretValue(cells[index], cells[index].length, label.groups?.long)) return lineNumber;
      }
    if (columns.length === 0) header = cells;
  }
  return undefined;
}
