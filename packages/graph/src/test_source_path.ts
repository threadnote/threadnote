/**
 * Test sources by language convention: test directories (Maven `src/test/` too), `.test.` and `.spec.` names,
 * Python `test_*.py` and `*_test.py`, Go `*_test.go`, and Java or Kotlin `*Test` and `*Tests` classes.
 */
export function isTestSourcePath(path: string): boolean {
  return /(?:^|\/)__tests__\/|(?:^|\/)tests?\/|\.(?:test|spec)\.[^/]+$|(?:^|\/)test_[^/]+\.py$|_test\.(?:py|go)$|Tests?\.(?:java|kt)$/u.test(
    path,
  );
}
