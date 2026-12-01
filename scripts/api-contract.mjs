// Compare the public DTO signatures, the actual Express registrations and this checkout's route table.
import { readFileSync, writeFileSync } from 'node:fs';
import ts from 'typescript';

function source(file) {
  return ts.createSourceFile(file, readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
}
const types = source('shared/types.ts');
const contract = types.statements.find(n => ts.isInterfaceDeclaration(n) && n.name.text === 'ApiContract');
const route = types.statements.find(n => ts.isTypeAliasDeclaration(n) && n.name.text === 'Route');
const documented = new Set();
const table = ['| Method and path | Input | Status | Response |', '| --- | --- | --- | --- |'];
for (const member of contract.members) {
  const [input, response, status = route.typeParameters[2].default] = member.type.typeArguments;
  documented.add(member.name.text);
  table.push(`| \`${member.name.text}\` | \`${input.getText()}\` | ${status.getText()} | \`${response.getText()}\` |`);
}
const actual = new Set();
function inspect(node) {
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
    const { expression, name } = node.expression;
    if (expression.getText() === 'app' && /^(get|post|patch|put|delete|head|options|all)$/.test(name.text)) {
      const path = node.arguments[0];
      if (!path || !ts.isStringLiteral(path)) throw new Error('Use literal paths for contracted routes.');
      const key = `${name.text.toUpperCase()} ${path.text}`;
      if (actual.has(key)) throw new Error(`Duplicate route: ${key}`);
      actual.add(key);
    }
  }
  ts.forEachChild(node, inspect);
}
inspect(source('server/app.ts'));
for (const key of new Set([...actual, ...documented])) {
  if (!actual.has(key) || !documented.has(key)) throw new Error(`Express/ApiContract mismatch: ${key}`);
}
const doc = new URL('../shared/api-contract.md', import.meta.url);
const current = readFileSync(doc, 'utf8').replaceAll('\r\n', '\n');
const marker = '<!-- Generated route tables -->';
if (!current.includes(marker)) throw new Error('Missing route table marker');
const result = `${current.split(marker)[0]}${marker}\n\n${table.join('\n')}\n`;
if (process.argv.includes('--check')) {
  if (current !== result) throw new Error('Route table is stale: run node scripts/api-contract.mjs');
} else writeFileSync(doc, result);
