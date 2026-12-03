import test from 'ava';
import { fetchSamples } from './fetch-samples.js';

test('only lists top-level sample directories with a package.json', async (t) => {
  const requestedUrls: string[] = [];
  // Stubbed HTTP client: no request is made to GitHub.
  const fakeGet = async (url: string) => {
    requestedUrls.push(url);
    return {
      body: JSON.stringify({
        truncated: false,
        tree: [
          { path: '.github/package.json', type: 'blob' },
          { path: 'hello-world/package.json', type: 'blob' },
          { path: 'message-passing/execute-update/package.json', type: 'blob' },
          { path: 'package.json', type: 'blob' },
          { path: 'test/package.json', type: 'blob' },
        ],
      }),
    };
  };

  const samples = await fetchSamples(fakeGet);

  t.deepEqual(samples, ['hello-world']);
  t.is(requestedUrls.length, 1);
});
