import * as EffectString from 'effect/String';

/** Removes control, format, line separator and default-ignorable characters; they can hide text or split a secret. */
export const withoutInvisibleCharacters = EffectString.replace(
  /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]+/gu,
  '',
);
