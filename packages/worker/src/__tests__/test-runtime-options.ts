import test from 'ava';
import { compileOptions, type OtelCollectorExporter } from '../runtime-options';

function compileOtelOptions(options: Omit<OtelCollectorExporter['otel'], 'url'> = {}) {
  const { metricsExporter } = compileOptions({
    telemetryOptions: { metrics: { otel: { url: 'http://127.0.0.1:4317', ...options } } },
  }).runtimeOptions;
  if (metricsExporter?.type !== 'otel') throw new Error('Expected an OTEL exporter');
  return metricsExporter;
}

test('histogram aggregation defaults to explicit buckets', (t) => {
  t.deepEqual(compileOtelOptions().histogramAggregation, { type: 'explicit-buckets' });
});

test('explicit histogram aggregation preserves bucket overrides', (t) => {
  const histogramBucketOverrides = { request_latency: [1, 5, 10] };
  const options = compileOtelOptions({
    histogramAggregation: { type: 'explicit-buckets' },
    histogramBucketOverrides,
  });
  t.deepEqual(options.histogramAggregation, { type: 'explicit-buckets' });
  t.deepEqual(options.histogramBucketOverrides, histogramBucketOverrides);
});

test('unset exponential histogram options leave defaults to Core', (t) => {
  t.deepEqual(compileOtelOptions({ histogramAggregation: { type: 'exponential' } }).histogramAggregation, {
    type: 'exponential',
    maxSize: null,
    maxScale: null,
    nameSuffix: null,
  });
});

for (const maxScale of [-10, 0, 20]) {
  test(`exponential histogram options preserve custom values with scale ${maxScale}`, (t) => {
    const histogramAggregation = { type: 'exponential', maxSize: 80, maxScale, nameSuffix: '_exp' } as const;
    t.deepEqual(compileOtelOptions({ histogramAggregation }).histogramAggregation, histogramAggregation);
  });
}

test('exponential histogram aggregation rejects bucket overrides', (t) => {
  t.throws(
    () =>
      compileOtelOptions({
        histogramAggregation: { type: 'exponential' },
        histogramBucketOverrides: { request_latency: [1, 5, 10] },
      }),
    { instanceOf: TypeError, message: /histogramBucketOverrides/ }
  );
});

test('histogram aggregation rejects an unknown type', (t) => {
  t.throws(() => compileOtelOptions({ histogramAggregation: { type: 'bogus' } as any }), {
    instanceOf: TypeError,
    message: /metrics\.otel\.histogramAggregation/,
  });
});

for (const [name, values] of [
  ['maxSize', [0, 1.5, 2 ** 31, Infinity]],
  ['maxScale', [-11, 21, 1.5, NaN]],
  ['nameSuffix', ['']],
] as const) {
  for (const value of values) {
    test(`exponential histogram aggregation rejects ${name}=${String(value)}`, (t) => {
      t.throws(() => compileOtelOptions({ histogramAggregation: { type: 'exponential', [name]: value } }), {
        instanceOf: TypeError,
        message: new RegExp(`metrics\\.otel\\.histogramAggregation\\.${name}`),
      });
    });
  }
}
