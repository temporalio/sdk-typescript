import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { files, sha256 } from './protocol.mjs';
import { discoverTestAliases } from './discovery-syntax.mjs';

const root = process.cwd();
const require = createRequire(import.meta.url);
const ts = require('typescript-compat');
const tracked = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' })
  .split('\0')
  .filter((file) => /\.(?:[cm]?js|tsx?|mts|cts)$/.test(file) && !file.endsWith('.d.ts'));
const modules = new Map();
const workspace = new Map();
for (const file of execFileSync('git', ['ls-files', '*package.json'], { encoding: 'utf8' }).trim().split('\n')) {
  try {
    const pkg = JSON.parse(await readFile(file, 'utf8'));
    if (pkg.name) workspace.set(pkg.name, path.posix.join(path.posix.dirname(file), 'src/index.ts'));
  } catch {
    /* A missing optional package does not make producer discovery complete. */
  }
}
const location = (module, node) => ({
  file: module.file,
  line: module.ast.getLineAndCharacterOfPosition(node.getStart()).line + 1,
});
function unwrap(node) {
  while (
    node &&
    (ts.isAsExpression(node) ||
      ts.isTypeAssertionExpression(node) ||
      ts.isParenthesizedExpression(node) ||
      ts.isSatisfiesExpression(node))
  ) {
    node = node.expression;
  }
  return node;
}
for (const file of tracked) {
  const text = await readFile(file, 'utf8');
  const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const module = {
    file,
    text,
    ast,
    imports: new Map(),
    functions: new Map(),
    variables: new Map(),
    exports: [],
    aliases: new Set(),
    hooks: [],
    registrations: [],
  };
  for (const statement of ast.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      const specifier = statement.moduleSpecifier.text;
      if (statement.importClause?.name)
        module.imports.set(statement.importClause.name.text, { specifier, name: 'default' });
      const bindings = statement.importClause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) module.imports.set(bindings.name.text, { specifier, name: '*' });
      else if (bindings)
        for (const item of bindings.elements) {
          module.imports.set(item.name.text, { specifier, name: item.propertyName?.text ?? item.name.text });
        }
    }
    if (ts.isExportDeclaration(statement) && statement.moduleSpecifier) {
      module.exports.push({
        specifier: statement.moduleSpecifier.text,
        names:
          statement.exportClause && ts.isNamedExports(statement.exportClause)
            ? new Map(
                statement.exportClause.elements.map((item) => [
                  item.name.text,
                  item.propertyName?.text ?? item.name.text,
                ])
              )
            : undefined,
      });
    }
  }
  function index(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) module.variables.set(node.name.text, node);
    if (ts.isFunctionLike(node) && node.body) {
      let name = node.name?.getText(ast);
      if (!name && (ts.isVariableDeclaration(node.parent) || ts.isPropertyAssignment(node.parent)))
        name = node.parent.name?.getText(ast);
      if (name) {
        const entries = module.functions.get(name) ?? [];
        entries.push(node);
        module.functions.set(name, entries);
      }
    }
    ts.forEachChild(node, index);
  }
  index(ast);
  modules.set(file, module);
}
function resolveModule(from, specifier) {
  let candidate;
  if (specifier.startsWith('.')) candidate = path.posix.normalize(path.posix.join(path.posix.dirname(from), specifier));
  else {
    const pkg = [...workspace.keys()]
      .sort((a, b) => b.length - a.length)
      .find((name) => specifier === name || specifier.startsWith(name + '/'));
    if (!pkg) return undefined;
    candidate =
      specifier === pkg
        ? workspace.get(pkg)
        : workspace.get(pkg).replace(/src\/index\.ts$/, 'src/') + specifier.slice(pkg.length + 1).replace(/^lib\//, '');
  }
  const choices = [
    candidate,
    candidate.replace(/\.js$/, '.ts'),
    ...['.ts', '.tsx', '.mts', '.js', '/index.ts', '/index.js'].map((suffix) => candidate + suffix),
  ];
  return choices.find((file) => modules.has(file));
}
function symbol(module, name, visited = new Set()) {
  const key = `${module.file}:${name}`;
  if (visited.has(key)) return [];
  visited.add(key);
  if (module.functions.has(name)) return module.functions.get(name).map((node) => ({ module, node }));
  const variable = module.variables.get(name);
  if (variable) {
    const initializer = unwrap(variable.initializer);
    if (initializer && ts.isIdentifier(initializer)) return symbol(module, initializer.text, visited);
    if (initializer) return [{ module, node: initializer }];
  }
  const imported = module.imports.get(name);
  if (imported) {
    const file = resolveModule(module.file, imported.specifier);
    return file ? symbol(modules.get(file), imported.name, visited) : [];
  }
  return module.exports.flatMap((item) => {
    const file = resolveModule(module.file, item.specifier);
    if (!file || (item.names && !item.names.has(name))) return [];
    return symbol(modules.get(file), item.names?.get(name) ?? name, visited);
  });
}
function alias(module, name, visited = new Set()) {
  if (visited.has(name)) return false;
  visited.add(name);
  const imported = module.imports.get(name);
  if (
    imported &&
    ((imported.specifier === 'ava' && ['default', 'test'].includes(imported.name)) ||
      imported.specifier === 'node:test' ||
      imported.name === 'test')
  )
    return true;
  const declaration = module.variables.get(name);
  const value = unwrap(declaration?.initializer);
  if (!value) return false;
  if (ts.isIdentifier(value)) return alias(module, value.text, visited);
  if (ts.isPropertyAccessExpression(value)) return alias(module, value.expression.getText(module.ast), visited);
  if (ts.isConditionalExpression(value))
    return (
      alias(module, value.whenTrue.getText(module.ast), visited) ||
      alias(module, value.whenFalse.getText(module.ast), visited)
    );
  return (
    ts.isCallExpression(value) &&
    /(?:makeTestFunction|makeTestFn|makeConfigurableEnvironmentTestFn|withHistoryCapture)$/.test(
      value.expression.getText(module.ast)
    )
  );
}
const startMethods = new Map([
  ['startWorkflow', 'workflow-start-helper-or-native-client'],
  ['executeWorkflow', 'workflow-execute-helper'],
  ['startWorkflowExecution', 'workflow-start-service'],
  ['signalWithStartWorkflowExecution', 'signal-with-start-service'],
  ['executeMultiOperation', 'multi-operation-service'],
  ['resetWorkflowExecution', 'workflow-reset-service'],
  ['signalWithStart', 'signal-with-start'],
  ['startUpdateWithStart', 'update-with-start'],
  ['executeUpdateWithStart', 'update-with-start'],
  ['createSchedule', 'schedule-producer'],
  ['startOperation', 'nexus-operation-producer'],
  ['executeOperation', 'nexus-operation-producer'],
  ['saveHistory', 'history-artifact-write'],
]);
const supportingMethods = new Set([
  'createLocal',
  'createTimeSkipping',
  'createFromExistingServer',
  'createFromEnvConfig',
  'createTestWorkflowEnvironment',
  'createLocalTestEnvironment',
  'createWorker',
  'createWorkerWithDefaults',
]);
const pureReceivers =
  /^(t|assert|JSON|Math|Object|Array|Buffer|String|Number|Boolean|Date|Promise|console|process|fs|path|Reflect|Uint8Array|crypto|test)(\.|$)/;
function calls(module, node, callback) {
  function visit(value) {
    if (value !== node && ts.isFunctionDeclaration(value)) return;
    if (value !== node && ts.isFunctionLike(value)) {
      // Object methods returned by helper factories are not executed by calling
      // that factory. Callback arguments within a test remain potential paths.
      let parent = value.parent;
      while (parent && parent !== node && !ts.isCallExpression(parent) && !ts.isReturnStatement(parent))
        parent = parent.parent;
      if (parent && ts.isReturnStatement(parent)) return;
    }
    if (ts.isCallExpression(value)) callback(value);
    ts.forEachChild(value, visit);
  }
  visit(node);
}
function trace(module, nodes, limit = 250) {
  const pending = nodes.map((node) => ({ module, node, path: [] }));
  const visited = new Set();
  const producers = [],
    unresolved = [],
    fixtureCalls = [];
  while (pending.length && visited.size < limit) {
    const entry = pending.shift();
    const key = `${entry.module.file}:${entry.node.pos}:${entry.node.end}`;
    if (visited.has(key)) continue;
    visited.add(key);
    calls(entry.module, entry.node, (call) => {
      const expression = call.expression.getText(entry.module.ast);
      const name = ts.isPropertyAccessExpression(call.expression) ? call.expression.name.text : expression;
      const point = { ...location(entry.module, call), expression };
      const chain = [...entry.path, point];
      let kind = startMethods.get(name);
      if (['start', 'execute'].includes(name))
        kind = /\bworkflow\b|(?:^|\.)client(?:\.|$)/i.test(expression)
          ? 'workflow-client-start-or-execute'
          : 'unresolved-start-or-execute';
      if (['create', 'trigger', 'backfill', 'update'].includes(name) && /schedule/i.test(expression))
        kind = 'schedule-producer';
      if (/^(spawn|spawnSync|fork|execFile|execFileSync|exec|execSync)$/.test(name))
        kind = 'subprocess-potential-producer';
      if (kind) {
        producers.push({ kind, point, path: chain });
        return;
      }
      if (supportingMethods.has(name) || (name === 'create' && /Worker/.test(expression))) fixtureCalls.push(point);
      if (pureReceivers.test(expression)) return;
      let targets = [];
      if (ts.isIdentifier(call.expression)) targets = symbol(entry.module, name);
      else if (ts.isPropertyAccessExpression(call.expression) && ts.isIdentifier(call.expression.expression)) {
        const imported = entry.module.imports.get(call.expression.expression.text);
        const file = imported?.name === '*' ? resolveModule(entry.module.file, imported.specifier) : undefined;
        targets = file
          ? symbol(modules.get(file), name)
          : (entry.module.functions.get(name) ?? []).map((node) => ({ module: entry.module, node }));
      }
      const functions = targets.filter(({ node }) => ts.isFunctionLike(node) || ts.isObjectLiteralExpression(node));
      if (functions.length) for (const target of functions) pending.push({ ...target, path: chain });
      else if (!supportingMethods.has(name)) unresolved.push(point);
    });
  }
  return {
    producers: [...new Map(producers.map((item) => [JSON.stringify(item.point), item])).values()],
    unresolved_calls: [...new Map(unresolved.map((item) => [JSON.stringify(item), item])).values()],
    fixture_calls: [...new Map(fixtureCalls.map((item) => [JSON.stringify(item), item])).values()],
    traversal_limit_reached: pending.length > 0,
  };
}
let runtimeDiscovery = { results: [] };
try {
  runtimeDiscovery = JSON.parse(await readFile('build/history-corpus/discovered-runtime-registrations.json', 'utf8'));
} catch {}
const manifests = [];
const receipts = new Map();
let evidenceFiles = [];
try {
  evidenceFiles = JSON.parse(await readFile('build/history-corpus/expanded-evidence-files.json', 'utf8'));
} catch {}
for (const reportFile of evidenceFiles) {
  const report = JSON.parse(await readFile(reportFile, 'utf8'));
  for (const item of report.validated_cases ?? []) {
    const key = JSON.stringify([item.manifest_sha256, item.history_sha256]);
    const entries = receipts.get(key) ?? [];
    entries.push({ role: report.validation_role, runtime_version: report.runtime_version, report: reportFile });
    receipts.set(key, entries);
  }
}
for (const file of await files('build/history-corpus/validated-cases-expanded', 'manifest.json')) {
  const bytes = await readFile(file);
  const manifest = JSON.parse(bytes);
  if (manifest.producing_sdk_version !== '1.28.0') continue;
  manifests.push({
    file,
    manifest,
    receipts: receipts.get(JSON.stringify([sha256(bytes), manifest.history_sha256])) ?? [],
  });
}
const registrations = [];
for (const module of modules.values()) {
  for (const name of new Set([...module.imports.keys(), ...module.variables.keys()]))
    if (alias(module, name)) module.aliases.add(name);
  const discoveredAliases = discoverTestAliases(module.ast);
  for (const name of discoveredAliases.keys()) module.aliases.add(name);
  function hooks(node) {
    if (
      ts.isCallExpression(node) &&
      module.aliases.has(node.expression.getText(module.ast).split('.')[0]) &&
      /\.(before|after|beforeEach|afterEach)(\.|$)/.test(node.expression.getText(module.ast))
    ) {
      module.hooks.push(node);
    }
    ts.forEachChild(node, hooks);
  }
  hooks(module.ast);
  function visit(node) {
    if (ts.isCallExpression(node)) {
      const expression = node.expression.getText(module.ast);
      const base = expression.split('.')[0];
      const explicit = /(?:^|\.)testWorkflowHistory$/.test(expression);
      if (
        explicit ||
        (module.aliases.has(base) && !/\.(macro|before|after|beforeEach|afterEach)(\.|$)/.test(expression))
      ) {
        const history = expression.endsWith('.history');
        let args = [...node.arguments];
        let titleNode = args[history ? 1 : 0];
        let title = titleNode && ts.isStringLiteralLike(titleNode) ? titleNode.text : undefined;
        if (explicit && args[0] && ts.isObjectLiteralExpression(args[0])) {
          titleNode = args[0].properties.find((p) => p.name?.getText(module.ast) === 'title')?.initializer;
          title = titleNode && ts.isStringLiteralLike(titleNode) ? titleNode.text : undefined;
        }
        const bodies = args.flatMap((arg) =>
          ts.isFunctionLike(arg) || ts.isObjectLiteralExpression(arg)
            ? [arg]
            : ts.isIdentifier(arg)
              ? symbol(module, arg.text)
                  .filter((item) => item.module === module)
                  .map((item) => item.node)
              : []
        );
        const result = trace(module, bodies);
        const runtimeRows = runtimeDiscovery.results
          .filter((item) => item.file === module.file && item.status === 0)
          .flatMap((item) => item.registrations)
          .filter((item) => {
            const escaped = module.file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const frame = item.stack?.match(new RegExp(`${escaped}:(\\d+):\\d+`));
            return (
              frame &&
              Number(frame[1]) >= location(module, node).line &&
              Number(frame[1]) <= module.ast.getLineAndCharacterOfPosition(node.end).line + 1
            );
          });
        const fixtureResult = trace(
          module,
          module.hooks.flatMap((hook) => [...hook.arguments].filter((arg) => ts.isFunctionLike(arg)))
        );
        result.producers.push(...fixtureResult.producers);
        const loops = [];
        for (let parent = node.parent; parent; parent = parent.parent) {
          if (ts.isForOfStatement(parent) || ts.isForInStatement(parent) || ts.isForStatement(parent)) {
            loops.push({ ...location(module, parent), source: parent.getText(module.ast).split('{')[0].trim() });
          }
        }
        const evidence = manifests.filter(
          ({ manifest }) =>
            (title !== undefined || runtimeRows.length) &&
            path.basename(manifest.test_file ?? '').replace(/\.js$/, '.ts') === path.posix.basename(module.file) &&
            (runtimeRows.length
              ? runtimeRows.some((row) => row.title === manifest.test)
              : manifest.test === title || manifest.registration_title === title)
        );
        const blockers = [];
        if (discoveredAliases.get(base) === 'conventional-name-unresolved-factory')
          blockers.push({
            code: 'registration_alias_factory_unresolved',
            expression: module.variables.get(base)?.initializer?.getText(module.ast),
            registration: location(module, node),
          });
        if (!history && !explicit)
          blockers.push({
            code: 'no_explicit_replay_factory',
            registration: location(module, node),
            producer_sites: result.producers.map((item) => item.point),
            required_action:
              'Review this exact body/fixture and declare its committed workflow/converter/interceptor factory',
          });
        if ((!title || loops.length) && !runtimeRows.length)
          blockers.push({
            code: 'runtime_title_or_variant_expansion_unresolved',
            registration: location(module, node),
            title_expression: titleNode?.getText(module.ast),
            loops,
          });
        if (args.some((arg) => ts.isIdentifier(arg) && arg.text === 'configMacro'))
          blockers.push({
            code: 'multiple_worker_profiles_required',
            macro: 'configMacro',
            definition: 'packages/test/src/helpers-integration-multi-codec.ts',
            profiles: ['plain/default converter', 'ByteSkewerPayloadCodec'],
            required_action: 'Explicit per-worker factory binding; no inference or single-factory default',
          });
        for (const producer of result.producers.filter(
          (item) =>
            item.kind === 'subprocess-potential-producer' ||
            (item.kind === 'workflow-start-helper-or-native-client' && /\.startWorkflow$/.test(item.point.expression))
        )) {
          blockers.push({ code: 'producer_path_outside_js_service_observer', producer });
        }
        if (!evidence.length)
          blockers.push({
            code: 'no_matching_current_replay_receipt',
            registration: location(module, node),
            unresolved_calls: result.unresolved_calls.slice(0, 12),
            fixture_calls: result.fixture_calls,
          });
        registrations.push({
          id: `${module.file}:${location(module, node).line}:${title ?? titleNode?.getText(module.ast) ?? expression}`,
          ...location(module, node),
          expression,
          title,
          title_expression: titleNode?.getText(module.ast),
          alias_discovery: discoveredAliases.get(base) ?? 'project-import-or-type-alias',
          runtime_instances: runtimeRows.map((item) => ({
            title: item.title,
            flags: item.flags,
            discovery_only: true,
          })),
          argument_sources: args.map((arg) => arg.getText(module.ast).slice(0, 300)),
          explicit_history_registration: explicit,
          corpus_opt_in: history,
          factory_expression: history ? args[0]?.getText(module.ast) : undefined,
          fixture_declaration: module.variables.get(base)?.initializer?.getText(module.ast),
          hooks: module.hooks.map((hook) => ({
            ...location(module, hook),
            expression: hook.expression.getText(module.ast),
          })),
          fixture_producer_discovery: fixtureResult,
          loops,
          macro_or_reference: !args.some((arg) => ts.isFunctionLike(arg)),
          producer_discovery: result,
          status: evidence.length
            ? blockers.some((b) => b.code !== 'no_explicit_replay_factory')
              ? 'partial_or_variant_evidence'
              : 'exported_with_evidence'
            : result.producers.length || explicit
              ? 'producer_candidate_blocked'
              : 'producer_status_unresolved',
          evidence: evidence.map(({ file, manifest, receipts }) => ({
            case: path.dirname(file),
            test_id: manifest.test,
            workflow_type: manifest.workflow_type,
            factory: manifest.replay_factory,
            source_revision: manifest.source_revision,
            receipts,
          })),
          blockers,
        });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(module.ast);
}
const report = {
  schema_version: 1,
  source_revision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  discovery_commands: ['git ls-files -z', 'node scripts/history-corpus/inventory.mjs'],
  tracked_source_files_examined: modules.size,
  notes: [
    'Repo-wide AST registration/call-path overapproximation. No bodies, hooks, factories or servers execute during this discovery.',
    'Static source-site IDs are not falsely presented as fully expanded runtime AVA IDs.',
    'Unresolved calls/variants and missing evidence remain concrete per-registration blockers, never inferred non-producers.',
    'Actual current evidence is joined from immutable manifests and byte-bound successful replay reports.',
  ],
  summary: Object.fromEntries(
    [...new Set(registrations.map((item) => item.status))].map((status) => [
      status,
      registrations.filter((item) => item.status === status).length,
    ])
  ),
  registrations,
};
await writeFile(
  process.argv[2] ?? 'build/history-corpus/repo-producer-inventory.json',
  JSON.stringify(report, null, 2)
);
console.log(
  JSON.stringify({ files: modules.size, registrations: registrations.length, summary: report.summary }, null, 2)
);
