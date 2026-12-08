import test from 'ava';
import { stageDecision } from '../release/publish-packages.ts';

test('a version npm already lists is left alone', (t) => {
  t.is(stageDecision(['1.27.0', '1.28.0'], [], '1.28.0'), 'published');
  t.is(stageDecision(['1.28.0'], ['1.28.0'], '1.28.0'), 'published');
});

test('a staged version is not staged again, because npm view does not list it', (t) => {
  t.is(stageDecision(['1.27.0'], ['1.28.0'], '1.28.0'), 'already-staged');
  t.is(stageDecision(undefined, ['1.28.0'], '1.28.0'), 'already-staged');
});

test('a package that has never been published is created with the stage token', (t) => {
  t.is(stageDecision(undefined, [], '1.28.0'), 'stage-new');
});

test('an existing package is staged with the trusted publisher', (t) => {
  t.is(stageDecision(['1.27.0'], [], '1.28.0'), 'stage-existing');
});
