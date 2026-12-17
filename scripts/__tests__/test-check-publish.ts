import test from 'ava';
import { publishedReleaseProblem } from '../release/check-publish.ts';

test('publish check rejects a tag other than v plus the package version', (t) => {
  t.is(publishedReleaseProblem('1.26.0', 'v1.25.0'), 'Release tag v1.25.0 does not match package version 1.26.0');
  t.is(publishedReleaseProblem('1.26.0', '1.26.0'), 'Release tag 1.26.0 does not match package version 1.26.0');
});
