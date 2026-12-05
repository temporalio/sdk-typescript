import test from 'ava';
import type { PayloadTypeInfo } from '../type-info';
import { extractWorkflowType, extractWorkflowTypeAndConfig } from '../workflow-options';

const typeInfo: PayloadTypeInfo = {
  inputTypes: [{}],
  outputType: {},
};

test('resolves call-site type information for a string Workflow type', (t) => {
  t.deepEqual(extractWorkflowTypeAndConfig('workflow', typeInfo), {
    type: 'workflow',
    typeInfo,
  });
});

test('resolves definition-supplied type information for a Workflow function', (t) => {
  const workflow = Object.assign(async function workflow(): Promise<void> {}, {
    staticOptions: { typeInfo },
  });

  t.deepEqual(extractWorkflowTypeAndConfig(workflow), {
    type: 'workflow',
    typeInfo,
  });
  t.is(extractWorkflowType(workflow), 'workflow');
});

test('rejects call-site type information for a Workflow function', (t) => {
  async function workflow(): Promise<void> {}

  t.throws(() => extractWorkflowTypeAndConfig(workflow, typeInfo), {
    instanceOf: TypeError,
    message: /Workflow type information cannot be supplied at the call site/,
  });
});

test('ignores explicitly undefined static options', (t) => {
  const workflow = Object.assign(async function workflow(): Promise<void> {}, {
    staticOptions: undefined,
  });

  t.deepEqual(extractWorkflowTypeAndConfig(workflow), {
    type: 'workflow',
    typeInfo: undefined,
  });
});

test('uses the original name of a bound Workflow function', (t) => {
  class Workflows {
    async example(): Promise<void> {}
  }
  const instance = new Workflows();
  const example = instance.example.bind(instance);

  t.is(example.name, 'bound example');
  t.is(extractWorkflowType(example), 'example');
  t.is(extractWorkflowType(example.bind(undefined)), 'example');
});

test('rejects a bound anonymous Workflow function', (t) => {
  const workflow = (() => async (): Promise<void> => {})().bind(undefined);

  t.throws(() => extractWorkflowType(workflow), {
    instanceOf: TypeError,
    message: /the workflow function is anonymous/,
  });
});
