import {pipe} from 'effect';
import * as EffectString from 'effect/String';
import type {DocsBlock} from '../content/docsTypes.js';

function headingSlug(text: string): string {
  return pipe(
    text,
    EffectString.normalize('NFKD'),
    EffectString.toLowerCase,
    EffectString.replace(/[\u0300-\u036f'’]/g, ''),
    EffectString.replace(/[^a-z0-9]+/g, '-'),
    EffectString.replace(/^-|-$/g, ''),
  );
}

export interface DocsHeading {
  readonly id: string;
  readonly text: string;
}

/** The headings of an article by block index. A repeated heading gets a number, so each id names one section. */
export function docsHeadings(body: readonly DocsBlock[]): ReadonlyMap<number, DocsHeading> {
  const headings = new Map<number, DocsHeading>();
  const used = new Set<string>();
  for (const [index, block] of body.entries()) {
    if (block.type !== 'heading') continue;
    const slug = headingSlug(block.text) || 'section';
    let id = slug;
    for (let count = 2; used.has(id); count += 1) id = `${slug}-${count}`;
    used.add(id);
    headings.set(index, {id, text: block.text});
  }
  return headings;
}
