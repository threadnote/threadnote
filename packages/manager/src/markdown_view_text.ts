import {Array as EffectArray} from 'effect';
import * as Effect from 'effect';
import * as EffectString from 'effect/String';

interface MarkdownNode {
  readonly type: string;
  readonly value?: string;
  readonly position?: {readonly start: {readonly offset?: number}; readonly end: {readonly offset?: number}};
  children?: MarkdownNode[];
}

/**
 * Shows a note as its author wrote it: each line stays a line, and `__init__.py` and `a*b*c` keep the
 * marks that Markdown reads as bold or italic text.
 */
export function remarkStoredText() {
  return (tree: MarkdownNode, file: {toString(): string}): void => restore(tree, String(file));
}

function restore(node: MarkdownNode, source: string): void {
  if (!node.children) return;
  node.children = EffectArray.flatMap(node.children, (child): MarkdownNode[] => {
    if (child.type === 'text') return lines(child.value ?? '');
    const start = child.position?.start.offset ?? 0;
    const end = child.position?.end.offset ?? 0;
    const written = Effect.pipe(source, EffectString.slice(start, end));
    const literal =
      (child.type === 'strong' && /^__\w+__$/u.test(written)) ||
      (child.type === 'emphasis' &&
        /^\w\*\w+\*\w$/u.test(Effect.pipe(source, EffectString.slice(Math.max(0, start - 1), end + 1))));
    if (literal) return [{type: 'text', value: written}];
    restore(child, source);
    return [child];
  });
}

function lines(text: string): MarkdownNode[] {
  return EffectArray.flatMap(Effect.pipe(text, EffectString.split(/\r?\n/u)), (value, index) => [
    ...(index === 0 ? [] : [{type: 'break'}]),
    {type: 'text', value},
  ]);
}
