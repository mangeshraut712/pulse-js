/**
 * ScriptParser regressions: the old scanner treated a quote after `\\` as
 * escaped, stopped regex/comment scanning on `}`, and swallowed the next
 * declaration when a statement had no semicolon. Those misses dropped signals
 * and handlers from the compiled component.
 */
import { describe, test, expect } from 'bun:test';
import { ScriptParser } from '../src/server/script-parser';
import { ComponentCompiler } from '../src/server/component-compiler';
import { TemplateTransformer } from '../src/server/template-transformer';
import { createDefaultConfig } from '../src/bundler/types';

const parser = new ScriptParser();

describe('ScriptParser AST extraction', () => {
  test('a string ending in a backslash does not swallow the next declaration', () => {
    const r = parser.parse(`const path = "C:\\\\";\nconst [n, setN] = createSignal(1);`);
    expect(r.declarations.map((d) => d.name)).toEqual(['path']);
    expect(r.declarations[0].value).toBe('"C:\\\\"');
    expect(r.stateVars.map((s) => s.name)).toEqual(['n']);
    expect(r.stateVars[0].setterName).toBe('setN');
    expect(r.stateVars[0].value).toBe('1');
  });

  test('regex literals and comments do not terminate object/declaration scanning', () => {
    const r = parser.parse(`
      const re = /}/;
      const obj = { a: 1 /* } */, b: 2 };
      const [n, setN] = createSignal(obj.b);
    `);
    expect(r.declarations.map((d) => ({ name: d.name, value: d.value }))).toEqual([
      { name: 're', value: '/}/' },
      { name: 'obj', value: '{ a: 1 /* } */, b: 2 }' },
    ]);
    expect(r.stateVars.map((s) => s.name)).toEqual(['n']);
  });

  test('block comments are not parsed as declarations', () => {
    const r = parser.parse(`const a = 1; /* const fake = 2; */\nconst b = 3;`);
    expect(r.declarations.map((d) => d.name)).toEqual(['a', 'b']);
  });

  test('declarations without semicolons stay separate (ASI)', () => {
    const r = parser.parse(`const a = 1\nconst b = 2\nconst [c, setC] = createSignal(0)\nconst doubled = createMemo(() => c() * 2)`);
    expect(r.declarations.map((d) => d.name)).toEqual(['a', 'b']);
    expect(r.stateVars.map((s) => s.name)).toEqual(['c']);
    expect(r.computedVars.map((v) => v.name)).toEqual(['doubled']);
  });

  test('escaped quotes inside strings stay inside the declaration', () => {
    const r = parser.parse(`const s = "say \\"hi\\"";\nconst n = 1;`);
    expect(r.declarations.map((d) => d.name)).toEqual(['s', 'n']);
    expect(r.declarations[0].value).toBe('"say \\"hi\\""');
  });

  test('createSignal, createMemo, arrows, and function declarations keep their roles', () => {
    const r = parser.parse(`
      const [count, setCount] = createSignal(0);
      const doubled = createMemo(() => count() * 2);
      const inc = () => setCount(c => c + 1);
      function dec() { setCount(c => c - 1); }
      const label = 'n';
    `);
    expect(r.stateVars).toEqual([
      { name: 'count', setterName: 'setCount', value: '0', initialValue: null },
    ]);
    expect(r.computedVars.map((v) => v.name)).toEqual(['doubled']);
    expect(r.functions.map((f) => f.name)).toEqual(['inc', 'dec']);
    expect(r.declarations.map((d) => d.name)).toEqual(['label']);
  });

  test('const state = { … } and state.x = … both become state vars', () => {
    const fromObject = parser.parse(`const state = { count: 0, name: "a,b", nested: { x: 1 } };`);
    expect(fromObject.rawStateObject).toContain('count: 0');
    expect(fromObject.stateVars.map((s) => ({ name: s.name, value: s.value }))).toEqual([
      { name: 'count', value: '0' },
      { name: 'name', value: '"a,b"' },
      { name: 'nested', value: '{ x: 1 }' },
    ]);

    const fromAssign = parser.parse(`
      state.todos = [];
      state.input = '';
      function add() { state.todos = [...state.todos, state.input]; }
      state.filtered = () => state.todos;
    `);
    expect(fromAssign.stateVars.map((s) => s.name)).toEqual(['todos', 'input', 'filtered']);
    expect(fromAssign.stateVars[0].value).toBe('[]');
    expect(fromAssign.functions.map((f) => f.name)).toEqual(['add']);
  });

  test('state.x = inside a string is not a state declaration', () => {
    const r = parser.parse(`const msg = "state.count = 1";\nconst n = 2;`);
    expect(r.stateVars).toEqual([]);
    expect(r.declarations.map((d) => d.name)).toEqual(['msg', 'n']);
  });

  test('imports keep default, named, and namespace bindings', () => {
    const r = parser.parse(`
      import Nav from './Nav.pulse';
      import { foo, bar } from './util';
      import * as ns from './ns';
    `);
    expect(r.imports).toEqual([
      { names: ['Nav'], source: './Nav.pulse', code: "import Nav from './Nav.pulse';", isDefault: true },
      { names: ['foo', 'bar'], source: './util', code: "import { foo, bar } from './util';", isDefault: false },
      { names: ['* as ns'], source: './ns', code: "import * as ns from './ns';", isDefault: true },
    ]);
  });

  test('unparsable script falls back to the legacy scanner instead of throwing', () => {
    const r = parser.parse(`const x =`);
    expect(r).toBeDefined();
    expect(Array.isArray(r.declarations)).toBe(true);
  });
});

describe('ScriptParser compile regressions', () => {
  test('backslash-terminated string before createSignal still compiles a live signal', async () => {
    const compiler = new ComponentCompiler(
      createDefaultConfig({}),
      new ScriptParser(),
      new TemplateTransformer(),
    );
    const src = `<script>
  const path = "C:\\\\";
  const [n, setN] = createSignal(1);
</script>
<p class="n">{n}</p>
<p class="path">{path}</p>
`;
    const code = await compiler.compile('slash.pulse', src);
    expect(code).toContain('createSignal(1)');
    expect(code).toContain('get_n');
    expect(code).toMatch(/_b\d+\.data = String\(n\(\)\)/);
    expect(code).toContain('path');
  });
});
