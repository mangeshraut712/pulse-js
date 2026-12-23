/**
 * SFC section split: only root-level setup <script> / component <style> are
 * extracted. Nested JSON-LD, external scripts, and markup <style> stay in the
 * template so a page can ship structured data without losing its setup block.
 */
import { describe, test, expect } from 'bun:test';
import { UnifiedParser, splitSections } from '../src/bundler/compiler/unified-parser';
import { ComponentCompiler } from '../src/server/component-compiler';
import { ScriptParser } from '../src/server/script-parser';
import { TemplateTransformer } from '../src/server/template-transformer';
import { createDefaultConfig } from '../src/bundler/types';
import { buildFixture } from './helpers/fixture';

const parser = new UnifiedParser();

describe('splitSections: root setup vs template raw text', () => {
  test('nested JSON-LD stays in the template when there is no setup block', () => {
    const source = `<main>
  <script type="application/ld+json">{"@context": "https://schema.org", "name": "x"}</script>
  <p>hi</p>
</main>`;
    const sections = splitSections(source);
    expect(sections.script.trim()).toBe('');
    expect(sections.template).toContain('application/ld+json');
    expect(sections.template).toContain('<p>hi</p>');
    const ast: any = parser.parse(source, 'index.pulse');
    expect(ast.script.type).toBe('empty');
    expect(ast.template.code).toContain('application/ld+json');
  });

  test('JSON-LD before the setup script does not steal component logic', () => {
    const source = `<script type="application/ld+json">{"name":"x"}</script>
<script>
  const name = 'hello';
</script>
<p>{name}</p>`;
    const sections = splitSections(source);
    expect(sections.script).toContain("const name = 'hello'");
    expect(sections.script).not.toContain('application/ld+json');
    expect(sections.template).toContain('application/ld+json');
    expect(sections.template).toContain('<p>{name}</p>');
  });

  test('an external script before setup stays in the template', () => {
    const source = `<script src="/analytics.js"></script>
<script>
  const name = 'hello';
</script>
<p>{name}</p>`;
    const sections = splitSections(source);
    expect(sections.script).toContain("const name = 'hello'");
    expect(sections.template).toContain('<script src="/analytics.js"></script>');
  });

  test('nested <style> stays in markup; the root component stylesheet is extracted', () => {
    const source = `<main><style>p { color: blue; }</style><p>hi</p></main>
<style>body { color: green; }</style>`;
    const sections = splitSections(source);
    expect(sections.styles).toContain('body { color: green; }');
    expect(sections.styles).not.toContain('color: blue');
    expect(sections.template).toContain('<style>p { color: blue; }</style>');
    expect(sections.template).not.toContain('color: green');
  });

  test('a self-closing tag with an arrow handler does not hide a later setup script', () => {
    const source = `<Widget onClick={() => run()} />
<script>
  const name = 'hello';
</script>
<p>{name}</p>`;
    const sections = splitSections(source);
    expect(sections.script).toContain("const name = 'hello'");
    expect(sections.template).toContain('<Widget onClick={() => run()} />');
    expect(sections.template).not.toContain('<script>');
  });

  test('markup-like strings inside `{…}` do not change element depth', () => {
    const source = `<p>{"<span>"}</p>
<script>
  const name = 1;
</script>
<style>p { color: red; }</style>`;
    const sections = splitSections(source);
    expect(sections.script).toContain('const name = 1');
    expect(sections.styles).toContain('color: red');
    expect(sections.template).toContain('<p>{"<span>"}</p>');
    expect(sections.template).not.toContain('<script>');
    expect(sections.template).not.toContain('<style>');
  });

  test('a leading JS comment that mentions a tag does not hide the setup block', () => {
    const line = `// Render a <main> element
<script>
  const name = 1;
</script>
<p>{name}</p>`;
    const block = `/* wraps <section> */
<style>p { color: green; }</style>
<p>hi</p>`;
    const lineSections = splitSections(line);
    expect(lineSections.script).toContain('const name = 1');
    expect(lineSections.template).toContain('<p>{name}</p>');
    expect(lineSections.template).not.toContain('<script>');
    const blockSections = splitSections(block);
    expect(blockSections.styles).toContain('color: green');
    expect(blockSections.template).toContain('<p>hi</p>');
    expect(blockSections.template).not.toContain('<style>');
  });

  test('a preceding İ does not shift the setup script close tag', () => {
    const source = `<p>İ</p>
<script>
  const name = 1;
</script>
<p>{name}</p>`;
    const sections = splitSections(source);
    expect(sections.script).toContain('const name = 1');
    expect(sections.script).not.toContain('</script>');
    expect(sections.template).toContain('<p>{name}</p>');
  });

  test('omitted </li> and </p> end tags do not hide a later root style or script', () => {
    const list = `<ul>
  <li>a
  <li>b
</ul>
<style>p { color: red; }</style>`;
    const para = `<div>
  <p>hello
</div>
<script>
  const name = 1;
</script>`;
    const listSections = splitSections(list);
    expect(listSections.styles).toContain('color: red');
    expect(listSections.template).not.toContain('<style>');
    const paraSections = splitSections(para);
    expect(paraSections.script).toContain('const name = 1');
    expect(paraSections.template).not.toContain('<script>');
  });

  test('a brace inside bare leading script does not hide a later setup block', () => {
    const source = `const s = "{";
<script>
  const name = 1;
</script>
<p>{name}</p>`;
    const sections = splitSections(source);
    expect(sections.script).toContain('const name = 1');
    expect(sections.template).toContain('<p>{name}</p>');
    expect(sections.template).not.toContain('<script>');
  });

  test('a <style> string inside the setup script is not treated as component CSS', () => {
    const source = `<script>
  const snippet = '<style>.not-a-style { color: red }</style>';
</script>
<p>hi</p>
<style>p { color: green; }</style>`;
    const sections = splitSections(source);
    expect(sections.script).toContain('.not-a-style');
    expect(sections.styles).toContain('color: green');
    expect(sections.styles).not.toContain('not-a-style');
  });
});

describe('compiler: JSON-LD pages still compile and render', () => {
  test('nested JSON-LD compiles instead of being parsed as the setup script', async () => {
    const compiler = new ComponentCompiler(
      createDefaultConfig({}),
      new ScriptParser(),
      new TemplateTransformer(),
    );
    const code = await compiler.compile('index.pulse', `<main>
  <script type="application/ld+json">{"@context": "https://schema.org", "name": "x"}</script>
  <p>hi</p>
</main>`);
    expect(code).toContain('application/ld+json');
    expect(code).toContain('hi');
  });

  test('setup after JSON-LD still compiles a live binding', async () => {
    const compiler = new ComponentCompiler(
      createDefaultConfig({}),
      new ScriptParser(),
      new TemplateTransformer(),
    );
    const code = await compiler.compile('index.pulse', `<script type="application/ld+json">{"name":"x"}</script>
<script>
  const [n, setN] = createSignal(1);
</script>
<p class="n">{n}</p>`);
    expect(code).toContain('createSignal(1)');
    expect(code).toMatch(/_b\d+\.data = String\(n\(\)\)/);
  });

  test('built page keeps JSON-LD and interpolates setup state', async () => {
    const data = '<script type="application/ld+json">{"@context": "https://schema.org", "name": "x"}</script>';
    const fx = await buildFixture({
      'src/pages/index.pulse': `<script type="application/ld+json">{"@context": "https://schema.org", "name": "x"}</script>
<script>
  const name = 'hello';
</script>
<main>
  ${data}
  <p>{name}</p>
</main>`,
    });
    try {
      expect(fx.app()).toContain('application/ld+json');
      expect(fx.app()).toContain('<p>hello</p>');
    } finally {
      fx.cleanup();
    }
  });

  test('a {"<script>"} expression does not hide a later click handler from the analyzer', async () => {
    const fx = await buildFixture({
      'src/pages/index.pulse': `<p>{"<script>"}</p>
<button onClick={() => go()}>Go</button>
<script type="application/ld+json">{"name":"x"}</script>`,
    });
    try {
      expect(fx.html()).toContain('<script type="module"');
    } finally {
      fx.cleanup();
    }
  });

  test('a hyphenated <style-box> tag does not hide a later click handler', async () => {
    const fx = await buildFixture({
      'src/pages/index.pulse': `<style-box></style-box>
<button onClick={() => go()}>Go</button>`,
    });
    try {
      expect(fx.html()).toContain('<script type="module"');
    } finally {
      fx.cleanup();
    }
  });

  test('an unmatched brace in a quoted attribute does not leak JSON-LD text', async () => {
    const fx = await buildFixture({
      'src/pages/index.pulse': `<p title="{">hi</p>
<script type="application/ld+json">{"note":" onClick="}</script>`,
    });
    try {
      expect(fx.html()).not.toContain('<script type="module"');
    } finally {
      fx.cleanup();
    }
  });

  test('a literal < in text does not leak a later JSON-LD onClick=', async () => {
    const fx = await buildFixture({
      'src/pages/index.pulse': `<p>count <10<script type="application/ld+json">{"note":" onClick="}</script></p>`,
    });
    try {
      expect(fx.html()).not.toContain('<script type="module"');
    } finally {
      fx.cleanup();
    }
  });

  test('an is:raw body with <!-- does not hide a later click handler', async () => {
    const fx = await buildFixture({
      'src/pages/index.pulse': `<div title=">" is:raw><!-- note</div>
<button onClick={() => go()}>Go</button>`,
    });
    try {
      expect(fx.html()).toContain('<script type="module"');
    } finally {
      fx.cleanup();
    }
  });

  test('a comment that contains <script> does not leak JSON-LD onClick=', async () => {
    const fx = await buildFixture({
      'src/pages/index.pulse': `<p>ok</p><!-- <script type="application/ld+json">{"note":" onClick="}</script> -->`,
    });
    try {
      expect(fx.html()).not.toContain('<script type="module"');
    } finally {
      fx.cleanup();
    }
  });

  test('an apostrophe in text does not leak a later JSON-LD onClick=', async () => {
    const fx = await buildFixture({
      'src/pages/index.pulse': `<p>It's fine</p>
<script type="application/ld+json">{"note":" onClick="}</script>`,
    });
    try {
      expect(fx.html()).not.toContain('<script type="module"');
    } finally {
      fx.cleanup();
    }
  });

  test('JSON-LD text with onClick= does not make a static page interactive', async () => {
    const fx = await buildFixture({
      'src/pages/index.pulse': `<main>
  <script type="application/ld+json">{"name":"x","note":" onClick="}</script>
  <p>hi</p>
</main>`,
    });
    try {
      expect(fx.app()).toContain('application/ld+json');
      expect(fx.html()).not.toContain('<script type="module"');
    } finally {
      fx.cleanup();
    }
  });

  test('JSON-LD before a signal setup still hydrates as an interactive page', async () => {
    const fx = await buildFixture({
      'src/pages/index.pulse': `<script type="application/ld+json">{"name":"x"}</script>
<script>
  const [n, setN] = createSignal(1);
</script>
<button onClick={() => setN(n() + 1)}>{n()}</button>`,
    });
    try {
      expect(fx.app()).toContain('application/ld+json');
      expect(fx.html()).toContain('<script type="module"');
      const hydrated = await fx.hydrate();
      expect(hydrated.errors).toEqual([]);
      expect(document.querySelector('button')?.textContent).toBe('1');
      document.querySelector('button')?.click();
      expect(document.querySelector('button')?.textContent).toBe('2');
    } finally {
      fx.cleanup();
    }
  });
});
