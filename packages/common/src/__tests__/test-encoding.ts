import test from 'ava';
import { TextEncoder as SdkTextEncoder, encode } from '../encoding';

const nativeEncoder = new TextEncoder();

// A lone surrogate is encoded as U+FFFD, and must not swallow the character that follows it.
const cases: Record<string, string> = {
  'lone high surrogate before ASCII': '\ud800a',
  'lone high surrogate before 2-byte char': '\ud800\u00e9',
  'lone high surrogate before 3-byte char': '\ud800\u0800',
  'lone high surrogate before another high surrogate': '\ud800\ud800',
  'lone high surrogate before a surrogate pair': '\ud800\u{1f600}',
  'lone high surrogate in the middle of text': 'abc\udbffdef',
  'lone high surrogate at the end': 'abc\ud800',
  'lone low surrogate': 'a\udc00b',
  'valid surrogate pair': 'a\u{1f600}b',
};

for (const [name, input] of Object.entries(cases)) {
  test(`encode matches the native TextEncoder: ${name}`, (t) => {
    t.deepEqual(Array.from(encode(input)), Array.from(nativeEncoder.encode(input)));
    t.deepEqual(Array.from(new SdkTextEncoder().encode(input)), Array.from(nativeEncoder.encode(input)));
  });
}
