// ============================================================================
// FILE: src/bundler/compiler/unified-parser.ts
// Single, robust parser for all Pulse syntax
// ============================================================================

import * as acorn from 'acorn';
// @ts-ignore
import { transform } from 'lightningcss';
import { HTMLParser, scanTemplateExpression } from './html-parser';
import {
  type ComponentAST,
  type ScriptAST,
  type TemplateAST,
  type StylesAST,
  type ScriptParseResult,
  type Import,
  type Export,
  type Signal,
  type FunctionDef,
  type ComponentMetadata,
  type ComponentUsage,
  type Binding
} from '../types/ast';
import { ParseError, ForbiddenPatternError } from './errors';

// ----------------------------------------------------------------------------
// SCANNER (State Machine)
// ----------------------------------------------------------------------------

class Scanner {
  private pos = 0;
  private source: string;

  constructor(source: string) {
    this.source = source;
  }

  isEOF(): boolean {
    return this.pos >= this.source.length;
  }

  peek(): string {
    return this.source[this.pos];
  }

  advance(n = 1): void {
    this.pos += n;
  }

  match(pattern: string): boolean {
    return this.source.startsWith(pattern, this.pos);
  }

  scanUntil(delimiter: string): string | null {
    const start = this.pos;
    let index = this.source.indexOf(delimiter, this.pos);

    if (index === -1) return null;

    this.pos = index + delimiter.length;
    return this.source.slice(start, index);
  }

  scanToEnd(): string {
    const content = this.source.slice(this.pos);
    this.pos = this.source.length;
    return content;
  }

  reset() {
    this.pos = 0;
  }
}

export type Sections = {
  script: string;
  template: string;
  styles: string;
};

const VOID_ELEMENTS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta',
  'param', 'source', 'track', 'wbr',
]);

const SETUP_SCRIPT_TYPE = /^(?:module|(?:application|text)\/(?:java|ecma)script)?$/i;

function isTagNameChar(ch: string | undefined): boolean {
  return !!ch && /[A-Za-z0-9:-]/.test(ch);
}

/** Read a tag name starting at `i` (`i` points at the first name character). */
function readTagName(source: string, i: number): { name: string; next: number } {
  let j = i;
  while (j < source.length && isTagNameChar(source[j])) j++;
  return { name: source.slice(i, j), next: j };
}

/**
 * Find the `>` that ends an opening tag, honoring quoted attribute values and
 * `{…}` expressions (`=>` inside `onClick={() => run()}` is not a terminator).
 * `from` is the index after the tag name.
 */
function findOpenTagEnd(source: string, from: number): { end: number; selfClosing: boolean } | null {
  let i = from;
  let quote = '';
  while (i < source.length) {
    const c = source[i]!;
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '{') {
      i = scanTemplateExpression(source, i).end;
      continue;
    } else if (c === '>') {
      const selfClosing = i > from && source[i - 1] === '/';
      return { end: i + 1, selfClosing };
    }
    i++;
  }
  return null;
}

/**
 * Index after leading file-header comments (`//`, `/* *\/`, `<!-- -->`) and the
 * whitespace around them. Those comments are authoring notes, not markup, so a
 * tag-shaped word inside them must not change element depth.
 */
function skipLeadingHeader(source: string): number {
  let i = 0;
  for (;;) {
    while (i < source.length && /\s/.test(source[i]!)) i++;
    if (source.startsWith('//', i)) {
      const nl = source.indexOf('\n', i);
      i = nl === -1 ? source.length : nl + 1;
      continue;
    }
    if (source.startsWith('/*', i)) {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? source.length : end + 2;
      continue;
    }
    if (source.startsWith('<!--', i)) {
      const end = source.indexOf('-->', i + 4);
      i = end === -1 ? source.length : end + 3;
      continue;
    }
    return i;
  }
}

/** Read one attribute from an opening tag. Quoted values are not scanned as names. */
function readAttr(openTag: string, name: string): string | null {
  const want = name.toLowerCase();
  let i = 0;
  // Skip `<` and the tag name.
  if (openTag[i] === '<') i++;
  while (i < openTag.length && isTagNameChar(openTag[i])) i++;

  while (i < openTag.length) {
    while (i < openTag.length && /\s/.test(openTag[i]!)) i++;
    if (i >= openTag.length || openTag[i] === '>' || (openTag[i] === '/' && openTag[i + 1] === '>')) break;

    const start = i;
    while (i < openTag.length && !/[\s=/>]/.test(openTag[i]!)) i++;
    const attrName = openTag.slice(start, i).toLowerCase();
    while (i < openTag.length && /\s/.test(openTag[i]!)) i++;

    let value = '';
    if (openTag[i] === '=') {
      i++;
      while (i < openTag.length && /\s/.test(openTag[i]!)) i++;
      const quote = openTag[i];
      if (quote === '"' || quote === "'") {
        i++;
        const vStart = i;
        while (i < openTag.length && openTag[i] !== quote) i++;
        value = openTag.slice(vStart, i);
        if (openTag[i] === quote) i++;
      } else {
        const vStart = i;
        while (i < openTag.length && !/[\s>]/.test(openTag[i]!)) i++;
        value = openTag.slice(vStart, i);
      }
    }

    if (attrName === want) return value;
  }
  return null;
}

/** True for a root SFC setup block: no `src`, and a JavaScript MIME type (or none). */
function isSetupScript(openTag: string): boolean {
  if (readAttr(openTag, 'src') !== null) return false;
  const type = (readAttr(openTag, 'type') ?? '').trim();
  return SETUP_SCRIPT_TYPE.test(type);
}

/** End of a raw-text element (`<script>` / `<style>`), case-insensitive. */
function findRawClose(source: string, from: number, tag: string): { innerEnd: number; after: number } {
  // Search the original string. `toLowerCase()` can change length (`İ` → `i̇`)
  // and shift the close-tag index.
  const re = new RegExp(`</${tag}(?=[\\s/>]|$)`, 'gi');
  re.lastIndex = from;
  const match = re.exec(source);
  if (!match) return { innerEnd: source.length, after: source.length };
  const gt = source.indexOf('>', match.index + match[0].length);
  return { innerEnd: match.index, after: gt === -1 ? source.length : gt + 1 };
}

/** Tags whose end tag HTML allows omitting before a following sibling or parent close. */
const OPTIONAL_END_TAGS = new Set([
  'li', 'dt', 'dd', 'p', 'option', 'optgroup', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'rt', 'rp',
]);

/** Block-level tags that imply a preceding `<p>` has ended. */
const P_CLOSERS = new Set([
  'address', 'article', 'aside', 'blockquote', 'div', 'dl', 'fieldset', 'footer', 'form',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hgroup', 'hr', 'main', 'menu', 'nav',
  'ol', 'p', 'pre', 'section', 'table', 'ul',
]);

function impliesEnd(open: string, next: string): boolean {
  if (open === 'li') return next === 'li';
  if (open === 'dt' || open === 'dd') return next === 'dt' || next === 'dd';
  if (open === 'option') return next === 'option' || next === 'optgroup';
  if (open === 'optgroup') return next === 'optgroup';
  if (open === 'p') return P_CLOSERS.has(next);
  if (open === 'tr') return next === 'tr';
  if (open === 'td' || open === 'th') return next === 'td' || next === 'th' || next === 'tr';
  if (open === 'thead' || open === 'tbody' || open === 'tfoot') {
    return next === 'thead' || next === 'tbody' || next === 'tfoot';
  }
  if (open === 'rt' || open === 'rp') return next === 'rt' || next === 'rp';
  return false;
}

function autoCloseBeforeOpen(stack: string[], next: string): void {
  while (stack.length && impliesEnd(stack[stack.length - 1]!, next)) stack.pop();
}

function closeOpenTag(stack: string[], name: string): void {
  for (let i = stack.length - 1; i >= 0; i--) {
    if (stack[i] === name) {
      stack.length = i;
      return;
    }
    // A parent close also ends descendants whose end tags may be omitted.
    if (!OPTIONAL_END_TAGS.has(stack[i]!)) break;
  }
}

/**
 * Split a `.pulse` file into setup script, component CSS, and template.
 * Only root-level `<script>` / `<style>` are SFC blocks. Nested JSON-LD,
 * external scripts, and styles inside markup stay in the template.
 */
export function splitSections(source: string): Sections {
  let script = '';
  let styles = '';
  let template = '';
  let foundScript = false;
  let foundStyle = false;
  const openTags: string[] = [];
  // Skip header comments before tracking depth: `// Render a <main> element`
  // is not an opening tag.
  let i = skipLeadingHeader(source);
  // Bare leading JS (Counter.pulse style) is not markup. A `{` in a string,
  // comment, or regex there must not be scanned as a template expression.
  let seenMarkup = false;

  while (i < source.length) {
    if (source.startsWith('<!--', i)) {
      const end = source.indexOf('-->', i + 4);
      const next = end === -1 ? source.length : end + 3;
      template += source.slice(i, next);
      i = next;
      continue;
    }

    // `{…}` is an expression, not markup. A string such as `"<span>"` must not
    // change element depth, or a later root <script>/<style> stays in the template.
    if (seenMarkup && source[i] === '{') {
      const scanned = scanTemplateExpression(source, i);
      template += source.slice(i, scanned.end);
      i = scanned.end;
      continue;
    }

    if (source[i] !== '<' || i + 1 >= source.length) {
      template += source[i];
      i++;
      continue;
    }

    // Closing tag
    if (source[i + 1] === '/') {
      const { name, next } = readTagName(source, i + 2);
      if (!name) {
        template += source[i];
        i++;
        continue;
      }
      const close = findOpenTagEnd(source, next);
      const after = close ? close.end : source.length;
      template += source.slice(i, after);
      closeOpenTag(openTags, name.toLowerCase());
      seenMarkup = true;
      i = after;
      continue;
    }

    // `<!DOCTYPE …>` / `<? …>`
    if (source[i + 1] === '!' || source[i + 1] === '?') {
      const gt = source.indexOf('>', i + 2);
      const after = gt === -1 ? source.length : gt + 1;
      template += source.slice(i, after);
      i = after;
      continue;
    }

    if (!/[A-Za-z]/.test(source[i + 1]!)) {
      template += source[i];
      i++;
      continue;
    }

    const { name, next } = readTagName(source, i + 1);
    const open = findOpenTagEnd(source, next);
    if (!name || !open) {
      template += source[i];
      i++;
      continue;
    }

    const lower = name.toLowerCase();
    const openTag = source.slice(i, open.end);
    seenMarkup = true;

    if (lower === 'script' || lower === 'style') {
      const close = findRawClose(source, open.end, lower);
      const full = source.slice(i, close.after);
      const inner = source.slice(open.end, close.innerEnd);
      const root = openTags.length === 0;
      if (root && lower === 'script' && !foundScript && isSetupScript(openTag)) {
        script = inner;
        foundScript = true;
      } else if (root && lower === 'style' && !foundStyle) {
        styles = inner;
        foundStyle = true;
      } else {
        template += full;
      }
      i = close.after;
      continue;
    }

    template += openTag;
    i = open.end;
    seenMarkup = true;
    if (!open.selfClosing && !VOID_ELEMENTS.has(lower)) {
      autoCloseBeforeOpen(openTags, lower);
      openTags.push(lower);
    }
  }

  // Template is everything ELSE, minus a leading file-header comment block
  // (`// ...` lines, `/* ... */`, `<!-- ... -->` before the first markup), which
  // is an authoring note, not page text.
  template = stripLeadingComments(template);

  // Bare leading script (Counter.pulse style): JS before first markup tag when no <script>
  if (!script.trim()) {
    const m = template.match(/<[A-Za-z\/!]/);
    if (m && m.index && m.index > 0) {
      const preamble = template.slice(0, m.index).trim();
      if (/\b(const|let|var|function|import|export)\b/.test(preamble)) {
        script = preamble;
        template = template.slice(m.index).trim();
      }
    }
  }

  return { script, template, styles };
}

/** Remove comments (JS line/block or HTML) that precede the first markup of a template. */
export function stripLeadingComments(text: string): string {
  let t = text.trim();
  for (;;) {
    if (t.startsWith('//')) {
      const nl = t.indexOf('\n');
      t = nl === -1 ? '' : t.slice(nl + 1).trimStart();
    } else if (t.startsWith('/*')) {
      const end = t.indexOf('*/');
      t = end === -1 ? '' : t.slice(end + 2).trimStart();
    } else if (t.startsWith('<!--')) {
      const end = t.indexOf('-->');
      t = end === -1 ? '' : t.slice(end + 3).trimStart();
    } else {
      return t;
    }
  }
}

// ----------------------------------------------------------------------------
// UNIFIED PARSER
// ----------------------------------------------------------------------------

export class UnifiedParser {
  private htmlParser = new HTMLParser();

  parse(source: string, filePath: string): ComponentAST {
    // Step 1: Split sections
    const sections = splitSections(source);

    // Step 2: Parse each section
    const script = this.parseScript(sections.script, filePath);
    const template = this.parseTemplate(sections.template, filePath);
    const styles = this.parseStyles(sections.styles, filePath);

    // Metadata
    const metadata: ComponentMetadata = {
      name: this.extractName(filePath),
      location: { file: filePath, source }
    };

    return {
      script,
      template,
      styles,
      metadata
    };
  }

  private extractName(filePath: string): string {
    const parts = filePath.split('/');
    const filename = parts[parts.length - 1];
    return filename.replace('.pulse', '');
  }

  private parseScript(code: string, filePath: string): ScriptAST {
    if (!code || !code.trim()) return { type: 'empty' };

    try {
      const ast = acorn.parse(code, {
        ecmaVersion: 'latest',
        sourceType: 'module',
        locations: true,
        ranges: true
      });

      const imports: Import[] = [];
      const exports: Export[] = [];
      const signals: Signal[] = [];
      const declarations: string[] = [];
      const functions: FunctionDef[] = [];

      (ast as any).body.forEach((node: any) => {
        if (node.type === 'VariableDeclaration') {
          node.declarations.forEach((decl: any) => {
            const isSignal = decl.init && decl.init.type === 'CallExpression' && decl.init.callee.name === 'createSignal';

            if (decl.id.type === 'Identifier') {
              declarations.push(decl.id.name);
              if (isSignal) {
                signals.push({
                  name: decl.id.name,
                  initialValue: { type: 'other', raw: 'unknown' },
                  setter: 'unknown',
                  type: { kind: 'unknown' },
                  usages: []
                });
              }
            } else if (decl.id.type === 'ArrayPattern') {
              decl.id.elements.forEach((el: any) => {
                if (el && el.type === 'Identifier') declarations.push(el.name);
              });

              if (isSignal && decl.id.elements.length > 0) {
                const first = decl.id.elements[0];
                if (first && first.type === 'Identifier') {
                  signals.push({
                    name: first.name,
                    initialValue: { type: 'other', raw: 'unknown' },
                    setter: 'unknown',
                    type: { kind: 'unknown' },
                    usages: []
                  });
                }
              }
            } else if (decl.id.type === 'ObjectPattern') {
              decl.id.properties.forEach((prop: any) => {
                if (prop.value.type === 'Identifier') declarations.push(prop.value.name);
              });
            }
          });
        }

        if (node.type === 'FunctionDeclaration') {
          if (node.id) {
            declarations.push(node.id.name);
            functions.push({ name: node.id.name, params: node.params.map((p: any) => p.name), isAsync: node.async });
          }
        }

        if (node.type === 'ClassDeclaration') {
          if (node.id) declarations.push(node.id.name);
        }

        if (node.type === 'ImportDeclaration') {
          const specifiers = node.specifiers.map((s: any) => ({
            imported: s.imported?.name || 'default',
            local: s.local.name
          }));
          imports.push({ source: node.source.value, specifiers, isTypeOnly: false });
          specifiers.forEach((s: any) => declarations.push(s.local));
        }
      });

      return {
        type: 'valid',
        ast,
        code,
        imports,
        exports,
        signals,
        effects: [],
        computed: [],
        functions,
        declarations
      };
    } catch (error: any) {
      throw new ParseError({
        original: error,
        source: { file: filePath }
      });
    }
  }

  private parseTemplate(code: string, filePath: string): TemplateAST {
    if (!code || !code.trim()) return { type: 'empty' };

    try {
      const ast = this.htmlParser.parse(code);

      const components: ComponentUsage[] = [];
      const bindings: Binding[] = [];

      const visit = (node: any) => {
        if (node.type === 'element') {
          if (node.tag && /^[A-Z]/.test(node.tag)) {
            components.push({ name: node.tag, props: {}, children: [] });
          }
          if (node.children) node.children.forEach(visit);
        }
      };
      if (ast.children) ast.children.forEach(visit);

      return {
        type: 'valid',
        ast,
        code,
        components,
        bindings,
        events: [],
        slots: []
      };
    } catch (error: any) {
      throw new ParseError({
        original: error,
        source: { file: filePath }
      });
    }
  }

  private parseStyles(code: string, filePath: string): StylesAST {
    if (!code || !code.trim()) return { type: 'empty' };

    try {
      transform({
        filename: filePath,
        code: Buffer.from(code),
        minify: false,
        sourceMap: false
      });

      return {
        type: 'valid',
        code,
        scoped: false,
        classes: []
      };
    } catch (error: any) {
      throw new ParseError({
        original: error,
        source: { file: filePath }
      });
    }
  }
}
