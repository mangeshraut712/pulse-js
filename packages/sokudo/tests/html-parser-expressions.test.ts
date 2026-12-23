/**
 * Template `{…}` scanning used to count every brace, including those inside
 * strings. `{label + "}"}` then compiled to invalid JS (`String(label + ");`).
 */
import { describe, test, expect } from 'bun:test';
import { HTMLParser } from '../src/bundler/compiler/html-parser';
import { ComponentCompiler } from '../src/server/component-compiler';
import { ScriptParser } from '../src/server/script-parser';
import { TemplateTransformer } from '../src/server/template-transformer';
import { createDefaultConfig } from '../src/bundler/types';

const parse = (s: string) => new HTMLParser().parse(s) as any;

describe('HTMLParser expression scanning', () => {
  test('a closing brace inside a string does not end a text expression', () => {
    const p = parse(`<p>{label + "}"}</p>`).children[0];
    expect(p.children).toEqual([{ type: 'expression', content: 'label + "}"' }]);
  });

  test('a closing brace inside an attribute string stays in the expression', () => {
    const div = parse(`<div title={"a}b"}>{x}</div>`).children[0];
    expect(div.attributes.get('title')).toMatchObject({ type: 'expression', code: '"a}b"' });
    expect(div.children).toEqual([{ type: 'expression', content: 'x' }]);
  });

  test('object literals and template interpolations still close on the outer brace', () => {
    const obj = parse(`<div data={ { a: 1 } }></div>`).children[0];
    expect(obj.attributes.get('data')).toMatchObject({ type: 'expression', code: '{ a: 1 }' });

    const cls = parse('<div class={`btn ${x}`}></div>').children[0];
    expect(cls.attributes.get('class')).toMatchObject({ type: 'expression', code: '`btn ${x}`' });
  });

  test('comments inside an expression do not terminate on a brace', () => {
    const p = parse(`<p>{n /* } */ + 1}</p>`).children[0];
    expect(p.children).toEqual([{ type: 'expression', content: 'n /* } */ + 1' }]);
  });

  test('a line comment does not swallow the closing template brace', () => {
    const root = parse(`<p>{n // }</p><span>x</span>`);
    expect(root.children[0].children).toEqual([{ type: 'expression', content: 'n //' }]);
    expect(root.children[1].tag).toBe('span');

    const withNewline = parse(`<p>{n // }</p>\n<span>x</span>`);
    expect(withNewline.children[0].children).toEqual([{ type: 'expression', content: 'n //' }]);
    expect(withNewline.children.some((n: any) => n.tag === 'span')).toBe(true);
  });

  test('a line comment inside a template interpolation does not swallow markup', () => {
    const root = parse('<p>{`x ${n // }`}</p><span>x</span>');
    expect(root.children[0].children).toEqual([{ type: 'expression', content: '`x ${n // }`' }]);
    expect(root.children[1].tag).toBe('span');

    const withNewline = parse('<p>{`x ${n // }`}</p>\n<span>x</span>');
    expect(withNewline.children[0].children).toEqual([{ type: 'expression', content: '`x ${n // }`' }]);
    expect(withNewline.children.some((n: any) => n.tag === 'span')).toBe(true);
  });

  test('line comments end at carriage return, U+2028, and U+2029', () => {
    for (const sep of ['\r', '\u2028', '\u2029']) {
      const root = parse(`<p>{n // comment${sep} + 1}</p><b>after</b>`);
      expect(root.children[0].children).toEqual([
        { type: 'expression', content: `n // comment${sep} + 1` },
      ]);
      expect(root.children[1].tag).toBe('b');
    }
  });

  test('regex literals may contain quotes without consuming later markup', () => {
    const root = parse(`<p>{/"/.test(s)}</p><span>after</span>`);
    expect(root.children[0].children).toEqual([{ type: 'expression', content: '/"/.test(s)' }]);
    expect(root.children[1].tag).toBe('span');
  });

  test('regex literals may contain single quotes, backticks, slashes, and braces', () => {
    const single = parse(`<p>{/'/.test(label)}</p><b>after</b>`);
    expect(single.children[0].children).toEqual([{ type: 'expression', content: "/'/.test(label)" }]);
    expect(single.children[1].tag).toBe('b');

    const tick = parse('<p>{/`/.test(label)}</p><b>after</b>');
    expect(tick.children[0].children).toEqual([{ type: 'expression', content: '/`/.test(label)' }]);
    expect(tick.children[1].tag).toBe('b');

    const slashes = parse(`<p>{/\\/\\//.test(s)}</p><span>after</span>`);
    expect(slashes.children[0].children).toEqual([{ type: 'expression', content: '/\\/\\//.test(s)' }]);
    expect(slashes.children[1].tag).toBe('span');

    const brace = parse(`<p>{/}/.test(s)}</p><span>after</span>`);
    expect(brace.children[0].children).toEqual([{ type: 'expression', content: '/}/.test(s)' }]);
    expect(brace.children[1].tag).toBe('span');

    const replace = parse(`<p>{text.replace(/"/g, "")}</p>`);
    expect(replace.children[0].children).toEqual([
      { type: 'expression', content: 'text.replace(/"/g, "")' },
    ]);
  });

  test('division is not treated as a regex literal', () => {
    const p = parse(`<p>{a / b}</p>`).children[0];
    expect(p.children).toEqual([{ type: 'expression', content: 'a / b' }]);

    const postfix = parse(`<p>{a++ / b}</p>`).children[0];
    expect(postfix.children).toEqual([{ type: 'expression', content: 'a++ / b' }]);
  });

  test('a quote inside a nested line comment does not hide the real closer', () => {
    const root = parse(`<p>{foo({ x: 1 // }\n " })}</p><span>x</span>`);
    expect(root.children[0].children[0].type).toBe('expression');
    expect(root.children.some((n: any) => n.tag === 'span')).toBe(true);
  });

  test('a later markup comment does not hide a swallowed template closer', () => {
    const root = parse(`<p>{n // }</p><span>// }</span>`);
    expect(root.children[0].children).toEqual([{ type: 'expression', content: 'n //' }]);
    expect(root.children[1].tag).toBe('span');
  });

  test('nested closers swallowed by a same-line comment still end the expression', () => {
    const root = parse(`<p>{foo({ x: 1 // })}</p><span>x</span>`);
    expect(root.children[0].children).toEqual([{ type: 'expression', content: 'foo({ x: 1 // })' }]);
    expect(root.children[1].tag).toBe('span');
  });

  test('a later swallowed closer does not consume following markup', () => {
    const root = parse(`<p>{n // }\n + m // }</p><span>x</span>`);
    expect(root.children[0].children[0].type).toBe('expression');
    expect(root.children.some((n: any) => n.tag === 'span')).toBe(true);
  });

  test('a brace inside a multiline line comment does not close the expression', () => {
    const root = parse(`<p>{n // }\n + 1}</p><span>x</span>`);
    expect(root.children[0].children).toEqual([{ type: 'expression', content: 'n // }\n + 1' }]);
    expect(root.children[1].tag).toBe('span');
  });

  test('a regex after a comment still keeps quotes inside the regex', () => {
    const root = parse(`<p>{/*c*/ /"/.test(s) // }</p><span>x</span>`);
    expect(root.children[0].children).toEqual([
      { type: 'expression', content: '/*c*/ /"/.test(s) //' },
    ]);
    expect(root.children[1].tag).toBe('span');
  });
});

describe('HTMLParser expression compile regressions', () => {
  test('a string containing } compiles to valid JS and keeps later markup', async () => {
    const compiler = new ComponentCompiler(
      createDefaultConfig({}),
      new ScriptParser(),
      new TemplateTransformer(),
    );
    const code = await compiler.compile('brace.pulse', `<script>
  const label = 'x';
</script>
<p class="out">{label + "}"}</p>
`);
    expect(code).toContain('String(label + "}")');
    expect(code).not.toContain('String(label + ");');
    expect(() => new Bun.Transpiler({ loader: 'js' }).transformSync(code)).not.toThrow();
  });

  test('a regex containing a quote compiles and keeps later markup', async () => {
    const compiler = new ComponentCompiler(
      createDefaultConfig({}),
      new ScriptParser(),
      new TemplateTransformer(),
    );
    const code = await compiler.compile('regex.pulse', `<script>
  const label = 'x';
</script>
<p class="out">{/'/.test(label)}</p>
<b>after</b>
`);
    expect(code).toContain("/'/.test(label)");
    expect(code).toContain('after');
    expect(() => new Bun.Transpiler({ loader: 'js' }).transformSync(code)).not.toThrow();
  });
});
