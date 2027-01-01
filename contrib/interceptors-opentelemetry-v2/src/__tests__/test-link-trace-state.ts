import test from 'ava';
import { ProtobufTraceSerializer } from '@opentelemetry/otlp-transformer';
import { TraceState } from '@opentelemetry/core';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { SpanExporter } from '../workflow/span-exporter';
import { makeWorkflowExporter } from '../worker';

test('link trace state survives the workflow sink boundary', (t) => {
  const memory = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(memory)] });
  const context = { traceId: '1234567890abcdef1234567890abcdef', spanId: '1234567890abcdef', traceFlags: 1 };
  const span = provider.getTracer('test').startSpan('linked', {
    links: [
      { context: { ...context, traceState: new TraceState('vendor=state') }, attributes: { key: 'value' } },
      { context },
    ],
  });
  span.end();
  const workflowExporter = new SpanExporter();
  const sink = makeWorkflowExporter(new SimpleSpanProcessor(memory), resourceFromAttributes({}));
  Object.assign(workflowExporter, {
    exporter: {
      export: (spans: Parameters<typeof sink.export.fn>[1]) => sink.export.fn({} as never, structuredClone(spans)),
    },
  });
  workflowExporter.export(memory.getFinishedSpans(), (result) => t.is(result.code, 0));
  const reconstructed = memory.getFinishedSpans()[1]!;
  t.truthy(ProtobufTraceSerializer.serializeRequest([reconstructed]));
  const links = reconstructed.links;
  const { traceState, ...linkedContext } = links[0]!.context;
  t.deepEqual(linkedContext, context);
  t.is(traceState?.serialize(), 'vendor=state');
  t.is(traceState?.get('vendor'), 'state');
  t.deepEqual(links[0]!.attributes, { key: 'value' });
  t.deepEqual(links[1]!.context, { ...context, traceState: undefined });
});
