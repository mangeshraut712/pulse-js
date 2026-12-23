/**
 * The compiler used to emit every createSignal before consts, helpers, and
 * memos. Initializers that read those earlier bindings then hit the TDZ.
 */
import { describe, test, expect, afterEach } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ScriptParser } from '../src/server/script-parser';
import { ComponentCompiler } from '../src/server/component-compiler';
import { TemplateTransformer } from '../src/server/template-transformer';
import { createDefaultConfig } from '../src/bundler/types';

const parser = new ScriptParser();

afterEach(() => {
  document.body.innerHTML = '';
});

function compiler() {
  return new ComponentCompiler(
    createDefaultConfig({}),
    new ScriptParser(),
    new TemplateTransformer(),
  );
}

function indexOfOrThrow(code: string, snippet: string): number {
  const i = code.indexOf(snippet);
  expect(i).toBeGreaterThan(-1);
  return i;
}

async function mount(source: string): Promise<HTMLElement> {
  const code = await compiler().compile('InitCase.pulse', source);
  const runtime = pathToFileURL(path.resolve(import.meta.dir, '../src/runtime/core.ts')).href;
  const dom = pathToFileURL(path.resolve(import.meta.dir, '../src/runtime/dom.ts')).href;
  const rewritten = code
    .replaceAll("from 'sokudo/runtime'", `from '${runtime}'`)
    .replaceAll("from 'sokudo/runtime/dom'", `from '${dom}'`);
  const dir = mkdtempSync(path.join(tmpdir(), 'sokudo-init-'));
  const file = path.join(dir, 'case.mjs');
  writeFileSync(file, rewritten);
  const mod = await import(pathToFileURL(file).href);
  const el = mod.default() as HTMLElement;
  document.body.appendChild(el);
  return el;
}

describe('ScriptParser records source order', () => {
  test('Acorn path records increasing starts across mixed bindings', () => {
    const src = `
      const start = 5;
      const make = () => start;
      const doubled = createMemo(() => make() * 2);
      const [count, setCount] = createSignal(doubled());
      function later() { return count(); }
    `;
    const r = parser.parse(src);
    const starts = [
      r.declarations.find((d) => d.name === 'start')!.start,
      r.functions.find((f) => f.name === 'make')!.start,
      r.computedVars.find((c) => c.name === 'doubled')!.start,
      r.stateVars.find((s) => s.name === 'count')!.start,
      r.functions.find((f) => f.name === 'later')!.start,
    ];
    for (let i = 1; i < starts.length; i++) {
      expect(starts[i]).toBeGreaterThan(starts[i - 1]);
    }
  });

  test('state object properties keep source offsets after an earlier const', () => {
    const src = `const initial = 11;\nconst state = { n: initial, m: 2 };`;
    const r = parser.parse(src);
    const initial = r.declarations.find((d) => d.name === 'initial')!;
    const n = r.stateVars.find((s) => s.name === 'n')!;
    const m = r.stateVars.find((s) => s.name === 'm')!;
    expect(n.start).toBeGreaterThan(initial.start);
    expect(m.start).toBeGreaterThan(n.start);
  });

  test('legacy fallback still records starts for TypeScript-only syntax', () => {
    const r = parser.parse(`const start = 5;\nconst [n, setN] = createSignal(start);\nconst typed: number = 1;`);
    const start = r.declarations.find((d) => d.name === 'start');
    const n = r.stateVars.find((s) => s.name === 'n');
    expect(start).toBeDefined();
    expect(n).toBeDefined();
    expect(n!.start).toBeGreaterThan(start!.start);
  });
});

describe('compiler emits bindings in source order', () => {
  test('a const used by a signal initializer is declared first', async () => {
    const code = await compiler().compile('order-const.pulse', `<script>
  const start = 5;
  const [count, setCount] = createSignal(start);
</script>
<p>{count}</p>
`);
    expect(indexOfOrThrow(code, 'const start = 5')).toBeLessThan(
      indexOfOrThrow(code, 'createSignal(start)'),
    );
  });

  test('an arrow helper used by a signal initializer is declared first', async () => {
    const code = await compiler().compile('order-arrow.pulse', `<script>
  const make = () => 7;
  const [count, setCount] = createSignal(make());
</script>
<p>{count}</p>
`);
    expect(indexOfOrThrow(code, 'const make = () => 7')).toBeLessThan(
      indexOfOrThrow(code, 'createSignal(make())'),
    );
  });

  test('a memo used by a signal initializer is declared first', async () => {
    const code = await compiler().compile('order-memo.pulse', `<script>
  const doubled = createMemo(() => 4);
  const [count, setCount] = createSignal(doubled());
</script>
<p>{count}</p>
`);
    expect(indexOfOrThrow(code, 'const doubled = createMemo(() => 4)')).toBeLessThan(
      indexOfOrThrow(code, 'createSignal(doubled())'),
    );
  });

  test('a later signal can read an earlier signal alias', async () => {
    const code = await compiler().compile('order-alias.pulse', `<script>
  const [a, setA] = createSignal(3);
  const [b, setB] = createSignal(a());
</script>
<p>{b}</p>
`);
    const alias = indexOfOrThrow(code, 'const a = get_a');
    const second = indexOfOrThrow(code, 'createSignal(a())');
    expect(alias).toBeLessThan(second);
  });

  test('classic signal then memo then handler still compiles in that order', async () => {
    const code = await compiler().compile('order-classic.pulse', `<script>
  const [count, setCount] = createSignal(0);
  const doubled = createMemo(() => count() * 2);
  const inc = () => setCount(c => c + 1);
</script>
<button onClick={inc}>{doubled}</button>
`);
    const signal = indexOfOrThrow(code, 'createSignal(0)');
    const memo = indexOfOrThrow(code, 'createMemo(');
    const handler = indexOfOrThrow(code, 'const inc =');
    expect(signal).toBeLessThan(memo);
    expect(memo).toBeLessThan(handler);
  });
});

describe('compiled components initialize from earlier bindings', () => {
  test('const initializer mounts with the computed start value', async () => {
    const el = await mount(`<script>
  const start = 5;
  const [count, setCount] = createSignal(start);
</script>
<p>{count}</p>
`);
    expect(el.textContent).toContain('5');
  });

  test('arrow helper initializer mounts', async () => {
    const el = await mount(`<script>
  const make = () => 7;
  const [count, setCount] = createSignal(make());
</script>
<p>{count}</p>
`);
    expect(el.textContent).toContain('7');
  });

  test('function declaration initializer mounts', async () => {
    const el = await mount(`<script>
  function make() { return 9; }
  const [count, setCount] = createSignal(make());
</script>
<p>{count}</p>
`);
    expect(el.textContent).toContain('9');
  });

  test('memo initializer mounts', async () => {
    const el = await mount(`<script>
  const doubled = createMemo(() => 4);
  const [count, setCount] = createSignal(doubled());
</script>
<p>{count}</p>
`);
    expect(el.textContent).toContain('4');
  });

  test('second signal reads the first signal', async () => {
    const el = await mount(`<script>
  const [a, setA] = createSignal(3);
  const [b, setB] = createSignal(a());
</script>
<p>{b}</p>
`);
    expect(el.textContent).toContain('3');
  });

  test('state object property reads an earlier const', async () => {
    const el = await mount(`<script>
  const initial = 11;
  const state = { n: initial };
</script>
<p>{state.n}</p>
`);
    expect(el.textContent).toContain('11');
  });

  test('exported bindings keep initializer order', async () => {
    const el = await mount(`<script>
  export const start = 8;
  export const [count, setCount] = createSignal(start);
</script>
<p>{count}</p>
`);
    expect(el.textContent).toContain('8');
  });

  test('multiple declarators before a signal stay in order', async () => {
    const el = await mount(`<script>
  const start = 2, extra = 3;
  const [count, setCount] = createSignal(start + extra);
</script>
<p>{count}</p>
`);
    expect(el.textContent).toContain('5');
  });

  test('handler declared before a signal still updates it', async () => {
    const el = await mount(`<script>
  const inc = () => setCount(c => c + 1);
  const [count, setCount] = createSignal(1);
</script>
<button onClick={inc}>{count}</button>
`);
    expect(el.textContent).toContain('1');
    el.querySelector('button')!.click();
    expect(el.textContent).toContain('2');
    el.remove();
  });

  test('memo after a signal still tracks updates', async () => {
    const el = await mount(`<script>
  const [count, setCount] = createSignal(2);
  const doubled = createMemo(() => count() * 2);
</script>
<button onClick={() => setCount(c => c + 1)}>{doubled}</button>
`);
    expect(el.textContent).toContain('4');
    el.querySelector('button')!.click();
    expect(el.textContent).toContain('6');
    el.remove();
  });
});
