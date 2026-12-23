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
});
