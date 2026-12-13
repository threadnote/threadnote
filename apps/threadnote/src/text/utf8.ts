const utf8Encoder = new TextEncoder();

/** UTF-8 byte length of a string, or of a value's JSON encoding. */
export function encodedMcpBytes(value: unknown): number {
  return utf8Encoder.encode(typeof value === 'string' ? value : JSON.stringify(value)).byteLength;
}

/** Keeps whole code points within `maximumBytes` and marks a cut with an ellipsis. */
export function compactMcpUtf8Text(value: string, maximumBytes: number): string {
  if (utf8Prefix(value, maximumBytes).length === value.length) return value;
  const ellipsis = '…';
  return utf8Prefix(value, Math.max(0, maximumBytes - encodedMcpBytes(ellipsis))) + ellipsis;
}

/** The longest prefix of whole code points that fits in `maximumBytes`. */
export function utf8Prefix(value: string, maximumBytes: number): string {
  let bytes = 0;
  let prefix = '';
  for (const character of value) {
    const characterBytes = encodedMcpBytes(character);
    if (bytes + characterBytes > maximumBytes) break;
    bytes += characterBytes;
    prefix += character;
  }
  return prefix;
}
