import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const ts = require('typescript-compat');

/** Registration discovery only; it never evaluates module, fixture or test code. */
export function discoverTestAliases(ast) {
  const imports = new Map();
  const variables = new Map();
  const functions = new Map();
  const aliases = new Map();
  const knownFactory = /(?:^|\.)(?:makeTestFunction|makeTestFn|makeConfigurableEnvironmentTestFn|withHistoryCapture)$/;
  function index(node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const source = node.moduleSpecifier.text;
      if (node.importClause?.name) imports.set(node.importClause.name.text, { source, name: 'default' });
      const bindings = node.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings))
        for (const item of bindings.elements) {
          imports.set(item.name.text, { source, name: item.propertyName?.text ?? item.name.text });
        }
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) variables.set(node.name.text, node);
    if (ts.isFunctionDeclaration(node) && node.name) functions.set(node.name.text, node);
    ts.forEachChild(node, index);
  }
  index(ast);
  function unwrap(node) {
    while (
      node &&
      (ts.isAsExpression(node) ||
        ts.isTypeAssertionExpression(node) ||
        ts.isParenthesizedExpression(node) ||
        ts.isSatisfiesExpression(node) ||
        ts.isAwaitExpression(node))
    )
      node = node.expression;
    return node;
  }
  function returnsTest(fn, seen) {
    if (!fn?.body) return false;
    if (!ts.isBlock(fn.body)) return expression(fn.body, seen);
    let found = false;
    function visit(node) {
      if (node !== fn.body && ts.isFunctionLike(node)) return;
      if (ts.isReturnStatement(node) && expression(node.expression, new Set(seen))) found = true;
      ts.forEachChild(node, visit);
    }
    visit(fn.body);
    return found;
  }
  function nameIsTest(name, seen) {
    if (seen.has(name)) return false;
    seen.add(name);
    const imported = imports.get(name);
    if (
      imported &&
      ((imported.source === 'ava' && ['default', 'test'].includes(imported.name)) ||
        imported.source === 'node:test' ||
        imported.name === 'test')
    )
      return true;
    return expression(variables.get(name)?.initializer, seen);
  }
  function expression(raw, seen = new Set()) {
    const node = unwrap(raw);
    if (!node) return false;
    if (ts.isIdentifier(node)) return nameIsTest(node.text, seen);
    if (ts.isPropertyAccessExpression(node)) return expression(node.expression, seen);
    if (ts.isConditionalExpression(node))
      return expression(node.whenTrue, new Set(seen)) || expression(node.whenFalse, new Set(seen));
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText(ast);
      if (
        knownFactory.test(callee) ||
        (ts.isIdentifier(node.expression) && knownFactory.test(imports.get(callee)?.name ?? ''))
      )
        return true;
      if (callee === 'Object.assign') return expression(node.arguments[0], seen);
      const declaration = functions.get(callee) ?? unwrap(variables.get(callee)?.initializer);
      if (declaration && ts.isFunctionLike(declaration) && !seen.has(`factory:${callee}`)) {
        seen.add(`factory:${callee}`);
        return returnsTest(declaration, seen);
      }
    }
    return false;
  }
  for (const name of new Set([...imports.keys(), ...variables.keys()])) {
    if (nameIsTest(name, new Set())) aliases.set(name, 'import-or-local-wrapper-return');
  }
  // An opaque local factory must not make conventional registration calls
  // disappear. Such rows carry an unresolved-alias blocker, not an AVA proof.
  function conventional(node) {
    if (ts.isCallExpression(node)) {
      const base = node.expression.getText(ast).split('.')[0];
      const factory = unwrap(variables.get(base)?.initializer);
      const registrationShape =
        node.arguments[0] &&
        ts.isStringLiteralLike(node.arguments[0]) &&
        [...node.arguments].some((argument) => ts.isFunctionLike(argument)) &&
        factory &&
        ts.isCallExpression(factory);
      if ((['test', 'it', 'integrationTest', 'anyTest'].includes(base) || registrationShape) && !aliases.has(base)) {
        aliases.set(base, 'conventional-name-unresolved-factory');
      }
    }
    ts.forEachChild(node, conventional);
  }
  conventional(ast);
  return aliases;
}
