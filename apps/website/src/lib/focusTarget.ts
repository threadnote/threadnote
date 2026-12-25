import {pipe} from 'effect';
import * as EffectString from 'effect/String';
import {decodeOrRaw} from './routes.js';

/** Focus an element that is not a control, and keep the scroll position. */
export function focusInPlace(element: HTMLElement): void {
  if (!element.hasAttribute('tabindex')) element.tabIndex = -1;
  element.focus({preventScroll: true});
}

/** Focus the element that the URL hash names, and scroll to it unless told not to. Returns false when there is none. */
export function openHashTarget({hash}: Pick<URL, 'hash'>, scroll = true): boolean {
  const target = document.getElementById(decodeOrRaw(pipe(hash, EffectString.slice(1))));
  if (!target) return false;
  if (target instanceof HTMLDetailsElement) target.open = true;
  if (scroll) target.scrollIntoView();
  focusInPlace(target);
  return true;
}
