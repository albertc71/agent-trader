import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

const root = fileURLToPath(new URL('../../', import.meta.url));

// Follow runtime edges, including literal dynamic imports, not erased TypeScript imports.
function imports(path: string): (string | null)[] {
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
  const edges: (string | null)[] = [];
  const add = (node: ts.Node | undefined) => edges.push(node && ts.isStringLiteralLike(node) ? node.text : null);
  const visit = (node: ts.Node) => {
    if (ts.isImportTypeNode(node)) return;
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      if (!clause?.isTypeOnly && (clause?.name || !clause?.namedBindings || !ts.isNamedImports(clause.namedBindings)
        || clause.namedBindings.elements.length === 0 || clause.namedBindings.elements.some(binding => !binding.isTypeOnly))) add(node.moduleSpecifier);
    } else if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier) {
      add(node.moduleSpecifier);
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
        || ts.isIdentifier(node.expression) && node.expression.text === 'require')) {
      add(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return edges;
}

test('AGT-257 signed live order path reaches no model caller in its runtime import graph', () => {
  const seen = new Set<string>();
  const walk = (path: string, chain: string[]) => {
    if (seen.has(path)) return;
    seen.add(path);
    const local = relative(root, path).replaceAll('\\', '/');
    const next = [...chain, local];
    const trace = next.join(' -> ');
    assert.doesNotMatch(local, /^src\/(?:research\/|llm\/(?!models\.ts$)|jev\/client\.ts$|planner\/(?:agents|claude-api|.*-cli|subscription-clis|acp-connection|cli-process)\.ts$)/, trace);
    for (const spec of imports(path)) {
      assert.notEqual(spec, null, `Unresolved runtime import in ${trace}`);
      if (spec!.startsWith('.')) {
        const dependency = resolve(dirname(path), spec!);
        assert.ok(existsSync(dependency), `${trace} -> ${spec}`);
        walk(dependency, next);
      } else {
        assert.doesNotMatch(spec!, /^@(?:anthropic-ai|typesafe-ai)\//, `${trace} -> ${spec}`);
      }
    }
  };
  for (const entry of ['scripts/ibkr-live.ts', 'src/loop/service.ts']) walk(resolve(root, entry), []);
});
