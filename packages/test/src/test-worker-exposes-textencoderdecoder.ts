import { helpers, makeTestFunction } from './helpers-integration';
import { textEncoderDecoder, textEncoderDecoderFromImport } from './workflows';

const maximalHistoryRecipe = {
  module: 'packages/test/src/history-corpus/factories-current.ts',
  export: 'makeCurrentRecipe1',
};
const test = makeTestFunction({ workflowsPath: require.resolve('./workflows') });

test.history(maximalHistoryRecipe, 'Worker runtime exposes TextEncoder and TextDecoder as globals', async (t) => {
  const { createWorker, executeWorkflow } = helpers(t);
  const worker = await createWorker();
  const result = await worker.runUntil(
    executeWorkflow(textEncoderDecoder, {
      args: ['a string that will be encoded and decoded'],
      workflowExecutionTimeout: '5s',
    })
  );
  t.is(result, 'a string that will be encoded and decoded');
});

test.history(
  maximalHistoryRecipe,
  'Worker runtime exposes TextEncoder and TextDecoder as overrided import of util',
  async (t) => {
    const { createWorker, executeWorkflow } = helpers(t);
    const worker = await createWorker();
    const result = await worker.runUntil(
      executeWorkflow(textEncoderDecoderFromImport, {
        args: ['a string that will be encoded and decoded'],
        workflowExecutionTimeout: '5s',
      })
    );
    t.is(result, 'a string that will be encoded and decoded');
  }
);
