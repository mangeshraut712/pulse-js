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
    expect(r.stateVars.map((s) => ({ name: s.name, setterName: s.setterName, value: s.value, initialValue: s.initialValue }))).toEqual([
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

  test('legacy fallback records aliased import locals, not exported names', () => {
    const r = parser.parse(`
      import { createEffect as effect } from 'sokudo/runtime';
      const x: number = 1;
    `);
    expect(r.imports[0]?.names).toEqual(['effect']);
  });

  test('export const / export function unwrap to signals and handlers', () => {
    const r = parser.parse(`
      export const [n, setN] = createSignal(1);
      export function inc() { setN(n() + 1); }
      export const label = 'hi';
    `);
    expect(r.stateVars.map((s) => ({ name: s.name, setterName: s.setterName, value: s.value }))).toEqual([
      { name: 'n', setterName: 'setN', value: '1' },
    ]);
    expect(r.functions.map((f) => f.name)).toEqual(['inc']);
    expect(r.functions[0].code.startsWith('function inc')).toBe(true);
    expect(r.declarations.map((d) => d.name)).toEqual(['label']);
  });

  test('mixed default and named imports keep both bindings', () => {
    const r = parser.parse(`import helper, { format } from './util';`);
    expect(r.imports).toEqual([
      {
        names: ['helper', 'format'],
        source: './util',
        code: "import helper, { format } from './util';",
        isDefault: false,
      },
    ]);
  });

  test('non-object const state is skipped so the façade is not declared twice', () => {
    const r = parser.parse(`const state = window.foo;\nconst [n, setN] = createSignal(0);`);
    expect(r.declarations.map((d) => d.name)).toEqual([]);
    expect(r.stateVars.map((s) => s.name)).toEqual(['n']);
    expect(r.rawStateObject).toBeNull();
  });

  test('state object shorthand and accessors are ignored', () => {
    const r = parser.parse(`
      const count = 1;
      const state = {
        count,
        n: 2,
        get doubled() { return 2; },
        set doubled(v) {},
      };
    `);
    expect(r.stateVars.map((s) => ({ name: s.name, value: s.value }))).toEqual([
      { name: 'n', value: '2' },
    ]);
    expect(r.declarations.map((d) => d.name)).toEqual(['count']);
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

  test('exported createSignal still compiles a live signal', async () => {
    const compiler = new ComponentCompiler(
      createDefaultConfig({}),
      new ScriptParser(),
      new TemplateTransformer(),
    );
    const code = await compiler.compile('exported.pulse', `<script>
  export const [n, setN] = createSignal(1);
</script>
<p class="n">{n}</p>
`);
    expect(code).toContain('createSignal(1)');
    expect(code).toContain('get_n');
    expect(code).toMatch(/_b\d+\.data = String\(n\(\)\)/);
  });

  test('mixed import still registers a named component after a lowercase default', async () => {
    const compiler = new ComponentCompiler(
      createDefaultConfig({}),
      new ScriptParser(),
      new TemplateTransformer(),
    );
    const parsed = new ScriptParser().parse(`import helper, { Badge } from './Badge.pulse';`);
    expect(parsed.imports[0].names).toEqual(['helper', 'Badge']);
    const code = await compiler.compile('mixed-comp.pulse', `<script>
  import helper, { Badge } from './Badge.pulse';
</script>
<Badge />
`);
    expect(code).toContain("import helper, { Badge } from './Badge.pulse';");
    expect(code).toMatch(/components:\s*\{[\s\S]*Badge:\s*Badge/);
  });

  test('aliased component imports register the local binding', async () => {
    const compiler = new ComponentCompiler(
      createDefaultConfig({}),
      new ScriptParser(),
      new TemplateTransformer(),
    );
    const parsed = new ScriptParser().parse(`import { Nav as Header } from './Nav.pulse';`);
    expect(parsed.imports[0].names).toEqual(['Header']);
    const code = await compiler.compile('alias.pulse', `<script>
  import { Nav as Header } from './Nav.pulse';
</script>
<Header />
`);
    expect(code).toContain("import { Nav as Header } from './Nav.pulse';");
    expect(code).toMatch(/components:\s*\{[\s\S]*Header:\s*Header/);
    expect(code).not.toMatch(/Nav:\s*Nav/);
  });

  test('an import alias of createSignal is not imported twice', async () => {
    const compiler = new ComponentCompiler(
      createDefaultConfig({}),
      new ScriptParser(),
      new TemplateTransformer(),
    );
    const code = await compiler.compile('collide.pulse', `<script>
  import { signal as createSignal } from './util';
  const [n, setN] = createSignal(0);
</script>
<p>{n}</p>
`);
    expect(code).toContain("import { signal as createSignal } from './util';");
    expect(code).not.toMatch(/import \{[^}]*\bcreateSignal\b[^}]*\} from 'sokudo\/runtime'/);
  });

  test('mixed imports are re-emitted with the default binding', async () => {
    const compiler = new ComponentCompiler(
      createDefaultConfig({}),
      new ScriptParser(),
      new TemplateTransformer(),
    );
    const code = await compiler.compile('mixed.pulse', `<script>
  import helper, { format } from './util';
  const [n, setN] = createSignal(0);
</script>
<p>{n}{format(helper)}</p>
`);
    expect(code).toContain("import helper, { format } from './util';");
    expect(code).not.toMatch(/import \{ format \} from '\.\/util'/);
  });

  test('non-object state binding does not redeclare the compiled façade', async () => {
    const compiler = new ComponentCompiler(
      createDefaultConfig({}),
      new ScriptParser(),
      new TemplateTransformer(),
    );
    const code = await compiler.compile('state-skip.pulse', `<script>
  const state = { count: 0 };
  const [n, setN] = createSignal(1);
</script>
<p>{n}{state.count}</p>
`);
    expect(code.match(/const state = \{/g)?.length).toBe(1);

    const skipped = await compiler.compile('state-nonobject.pulse', `<script>
  const state = { n: 0 };
  const other = 1;
</script>
<p>{other}</p>
`);
    // A later non-object `state` must not appear as a second declaration.
    const rebound = await compiler.compile('state-rebind.pulse', `<script>
  const snapshot = 1;
  const state = snapshot;
  const [n, setN] = createSignal(snapshot);
</script>
<p>{n}</p>
`);
    expect(skipped).toContain('const other = 1');
    expect(rebound.match(/\bconst state\b/g)?.length).toBe(1);
    expect(rebound).not.toContain('const state = snapshot');
  });
});
