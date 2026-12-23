/**
 * Template rewrite used to skip every identifier starting with "set", so a
 * signal named `settings` / `setup` was left as the accessor function.
 * `{settings}` then rendered the function source and never tracked updates.
 */
import { describe, test, expect, afterEach } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { TemplateTransformer } from '../src/server/template-transformer';
import { HTMLParser } from '../src/bundler/compiler/html-parser';
import { ComponentCompiler } from '../src/server/component-compiler';
import { ScriptParser } from '../src/server/script-parser';
import { createDefaultConfig } from '../src/bundler/types';

const transformer = new TemplateTransformer();
const parser = new HTMLParser();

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

async function mount(source: string): Promise<HTMLElement> {
  const code = await compiler().compile('SettingsCase.pulse', source);
  const runtime = pathToFileURL(path.resolve(import.meta.dir, '../src/runtime/core.ts')).href;
  const dom = pathToFileURL(path.resolve(import.meta.dir, '../src/runtime/dom.ts')).href;
  const show = pathToFileURL(path.resolve(import.meta.dir, '../src/runtime/primitives/show.ts')).href;
  const rewritten = code
    .replaceAll("from 'sokudo/runtime'", `from '${runtime}'`)
    .replaceAll("from 'sokudo/runtime/dom'", `from '${dom}'`)
    .replaceAll("from 'sokudo/runtime/show'", `from '${show}'`);
  const dir = mkdtempSync(path.join(tmpdir(), 'sokudo-settings-'));
  const file = path.join(dir, 'case.mjs');
  writeFileSync(file, rewritten);
  const mod = await import(pathToFileURL(file).href);
  const el = mod.default() as HTMLElement;
  document.body.appendChild(el);
  return el;
}

describe('set-prefixed signal names in templates', () => {
  test('unwraps {settings} and {setup} the same way as {count}', () => {
    const settings = transformer.transform(parser.parse('<p>{settings}</p>'), [
      { name: 'settings', value: '"dark"' },
    ]);
    expect(settings.bindings[0]?.expression).toBe('settings()');

    const setup = transformer.transform(parser.parse('<p>{setup}</p>'), [
      { name: 'setup', value: 'false' },
    ]);
    expect(setup.bindings[0]?.expression).toBe('setup()');

    const count = transformer.transform(parser.parse('<p>{count}</p>'), [
      { name: 'count', value: '0' },
    ]);
    expect(count.bindings[0]?.expression).toBe('count()');
  });

  test('does not double-call an explicit settings() read', () => {
    const result = transformer.transform(parser.parse('<p>{settings()}</p>'), [
      { name: 'settings', value: '"dark"' },
    ]);
    expect(result.bindings[0]?.expression).toBe('settings()');
  });

  test('unwraps settings in member access, attributes, and Show when', () => {
    const member = transformer.transform(parser.parse('<p>{settings.theme}</p>'), [
      { name: 'settings', value: '{ theme: "dark" }' },
    ]);
    expect(member.bindings[0]?.expression).toBe('settings().theme');

    const attr = transformer.transform(parser.parse('<p title={settings}></p>'), [
      { name: 'settings', value: '"dark"' },
    ]);
    expect(attr.bindings.find((b) => b.name === 'title')?.expression).toBe('settings()');

    const show = transformer.transform(parser.parse('<Show when={setup}><span>on</span></Show>'), [
      { name: 'setup', value: 'false' },
    ]);
    expect(show.exprs[0]).toBe('() => (setup())');
  });

  test('leaves setter calls in handlers unchanged', () => {
    const result = transformer.transform(
      parser.parse('<button onClick={() => setSettings("light")}></button>'),
      [{ name: 'settings', value: '"dark"' }],
    );
    expect(result.exprs[0]).toContain('setSettings("light")');
    expect(result.exprs[0]).not.toContain('setSettings()');
  });

  test('does not rewrite handler parameters or nested locals named settings', () => {
    const param = transformer.transform(
      parser.parse('<button onClick={(settings) => save(settings)}></button>'),
      [{ name: 'settings', value: 'null' }],
    );
    expect(param.exprs[0]).toContain('(settings) => save(settings)');
    expect(param.exprs[0]).not.toContain('settings()');

    const nested = transformer.transform(
      parser.parse('<button onClick={() => items.map(settings => settings.id)}></button>'),
      [{ name: 'settings', value: '[]' }, { name: 'items', value: '[]' }],
    );
    expect(nested.exprs[0]).toContain('items().map(settings => settings.id)');
  });

  test('does not rewrite a later lexical local referenced from an earlier closure', () => {
    const closure = transformer.transform(
      parser.parse('<button onClick={() => { const f = () => settings; let settings = 1; return f(); }}></button>'),
      [{ name: 'settings', value: 'null' }],
    );
    expect(closure.exprs[0]).toContain('() => settings');
    expect(closure.exprs[0]).not.toContain('settings()');

    const decl = transformer.transform(
      parser.parse('<button onClick={() => { function f() { return settings; } const settings = 2; return f(); }}></button>'),
      [{ name: 'settings', value: 'null' }],
    );
    expect(decl.exprs[0]).toContain('return settings;');
    expect(decl.exprs[0]).not.toContain('settings()');
  });

  test('unwraps a signal read in a parameter default even when the body redeclares the name', () => {
    const result = transformer.transform(
      parser.parse('<button onClick={(x = settings) => { let settings = 1; return x; }}></button>'),
      [{ name: 'settings', value: '"dark"' }],
    );
    expect(result.exprs[0]).toContain('(x = settings())');
    expect(result.exprs[0]).toContain('let settings = 1');
  });

  test('keeps a List alias that matches a set-prefixed signal name', () => {
    const result = transformer.transform(
      parser.parse('<List each={items} as="settings"><span>{settings.label}</span></List>'),
      [{ name: 'items', value: '[]' }, { name: 'settings', value: 'null' }],
    );
    expect(result.exprs).toContain('(settings) => (settings.label)');
    expect(result.exprs.some((e) => e.includes('settings().label'))).toBe(false);
  });

  test('mounted settings.theme renders the value and updates after a write', async () => {
    const el = await mount(`<script>
const [settings, setSettings] = createSignal({ theme: 'dark' });
const [setup, setSetup] = createSignal(false);
function go() { setSettings({ theme: 'light' }); setSetup(true); }
</script>
<div>
  <p class="theme">{settings.theme}</p>
  <p class="called">{settings().theme}</p>
  <i class="tip" title={settings.theme}></i>
  <Show when={setup}><span class="ready">ready</span></Show>
  <button class="go" onClick={go}>go</button>
</div>`);

    expect(el.querySelector('.theme')?.textContent).toBe('dark');
    expect(el.querySelector('.called')?.textContent).toBe('dark');
    expect(el.querySelector('.tip')?.getAttribute('title')).toBe('dark');
    expect(el.querySelector('.ready')).toBeNull();

    (el.querySelector('.go') as HTMLButtonElement).click();

    expect(el.querySelector('.theme')?.textContent).toBe('light');
    expect(el.querySelector('.called')?.textContent).toBe('light');
    expect(el.querySelector('.tip')?.getAttribute('title')).toBe('light');
    expect(el.querySelector('.ready')?.textContent).toBe('ready');
  });
});
