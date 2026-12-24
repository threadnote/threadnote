import {parseResourceId} from '@threadnote/store/resource-id';
import {Option} from 'effect';
import * as EffectString from 'effect/String';

/** Removes control, format, line separator and default-ignorable characters; they can hide text or split a secret. */
export const withoutInvisibleCharacters = EffectString.replace(
  /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]+/gu,
  '',
);

const canonicalAddress = Option.liftThrowable((uri: string) => parseResourceId(uri).canonicalUri);

/** False for the address of a stored note whose file name has characters that a text or a command must not repeat. */
export const isPlainAddress = (uri: string): boolean =>
  withoutInvisibleCharacters(uri) === uri && Option.contains(canonicalAddress(uri), uri);
