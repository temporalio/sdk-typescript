import { helpers, makeTestFunction } from './helpers-integration';
import { successString } from './workflows';

const maximalHistoryRecipe = {
  module: 'packages/test/src/history-corpus/factories-current.ts',
  export: 'makeCurrentRecipe4',
};
const test = makeTestFunction({ workflowsPath: require.resolve('./workflows') });

test.history(maximalHistoryRecipe, 'Worker functions when asked not to run Activities', async (t) => {
  const { createWorker, executeWorkflow } = helpers(t);
  const worker = await createWorker();
  const result = await worker.runUntil(executeWorkflow(successString));
  t.is(result, 'success');
});
