// ============================================================================
// FILE: src/bundler/compiler/html-parser.ts - NEW FILE
// Proper HTML parser using state machine
// ============================================================================

import * as acorn from 'acorn';

export interface ParsedNode {
  type: 'element' | 'text' | 'comment' | 'expression';
  tag?: string;
  attributes?: Map<string, string | ParsedExpression>;
  children?: ParsedNode[];
  content?: string;
  raw?: string;
}

export interface ParsedExpression {
  type: 'expression';
  code: string;
  dependencies: Set<string>;
}

/** Elements whose text content is never parsed (HTML raw-text elements). */
const RAW_TEXT_ELEMENTS = new Set(['script', 'style']);

/** Attribute that keeps an element's children literal (like Astro `is:raw` / Vue `v-pre`). */
export const RAW_ATTRIBUTE = 'is:raw';

/** Elements whose whitespace is significant. */
const PRESERVE_WS_ELEMENTS = new Set(['pre', 'textarea']);

/** Inline-level elements: whitespace next to them is rendered, so it is kept (collapsed). */
const INLINE_ELEMENTS = new Set([
  'a', 'abbr', 'b', 'bdi', 'bdo', 'br', 'button', 'cite', 'code', 'data', 'dfn', 'em', 'i',
  'img', 'input', 'kbd', 'label', 'mark', 'q', 's', 'samp', 'select', 'small', 'span',
  'strong', 'sub', 'sup', 'textarea', 'time', 'u', 'var', 'wbr', 'svg',
]);

interface AcornToken {
  type: { label: string };
  start: number;
  end: number;
}

interface AcornTokenizer {
  getToken(): AcornToken;
}

const ACORN_TOKENIZE: acorn.Options = {
  ecmaVersion: 'latest',
  sourceType: 'module',
};

/** Advance past a quoted string, honoring backslash escapes. `start` is the opening quote. */
function skipQuoted(input: string, start: number): number {
  const quote = input[start];
  let i = start + 1;
  while (i < input.length) {
    if (input[i] === '\\') {
      i += 2;
      continue;
    }
    if (input[i] === quote) return i + 1;
    i++;
  }
  return input.length;
}

function isLineTerminator(ch: string | undefined): boolean {
  return ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029';
}

function skipLineCommentToTerminator(input: string, start: number): number {
  let i = start + 2;
  while (i < input.length && !isLineTerminator(input[i])) i++;
  return i;
}

/**
 * Skip a `//` comment. JavaScript line comments end at `\n`, `\r`, U+2028, or
 * U+2029. A `}` in the comment is the template closer when no later closer
 * remains, even if a line terminator appears after that brace.
 */
function skipLineComment(input: string, start: number): number {
  let i = start + 2;
  let brace = -1;
  while (i < input.length && !isLineTerminator(input[i])) {
    if (brace === -1 && input[i] === '}') brace = i;
    i++;
  }
  if (brace !== -1 && scanTemplateFallback(input, brace + 1, false) === null) return brace;
  return i;
}

const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'throw', 'case', 'typeof', 'void', 'delete', 'new', 'in', 'instanceof', 'yield', 'await',
]);

function skipRegex(input: string, start: number): number {
  let i = start + 1;
  let inClass = false;
  while (i < input.length) {
    const c = input[i];
    if (c === '\\') {
      i += 2;
      continue;
    }
    if (c === '[') inClass = true;
    else if (c === ']') inClass = false;
    else if (c === '/' && !inClass) {
      i++;
      while (i < input.length && /[A-Za-z]/.test(input[i]!)) i++;
      return i;
    } else if (isLineTerminator(c)) {
      return i;
    }
    i++;
  }
  return input.length;
}

function skipBlockComment(input: string, start: number): number {
  const end = input.indexOf('*/', start + 2);
  return end === -1 ? input.length : end + 2;
}

/**
 * Tokenize a `{…}` expression with Acorn so regex literals, strings, templates,
 * and comments cannot hide the closing brace. Returns null when the tokenizer
 * cannot finish, so the fallback scanner can run.
 */
function scanTemplateExpressionWithAcorn(
  input: string,
  openIndex: number,
): { code: string; end: number } | null {
  const exprStart = openIndex + 1;
  const source = input.slice(exprStart);
  let braceDepth = 1;
  let interpDepth = 0;

  try {
    const tokenizer = acorn.tokenizer(source, ACORN_TOKENIZE) as AcornTokenizer;

    while (true) {
      const token = tokenizer.getToken();
      if (token.type.label === 'eof') break;
      if (token.type.label === '{') braceDepth++;
      else if (token.type.label === '${') interpDepth++;
      else if (token.type.label === '}') {
        if (braceDepth > 1) braceDepth--;
        else if (interpDepth > 0) interpDepth--;
        else {
          braceDepth--;
          if (braceDepth === 0) {
            return {
              code: source.slice(0, token.start).trim(),
              end: exprStart + token.end,
            };
          }
        }
      }
    }
  } catch {
    return null;
  }

  return null;
}

/**
 * Hand-rolled scan used when Acorn cannot finish: unparsable snippets, and
 * `//` comments that would otherwise consume the template `}`.
 * Returns the index after the closer, or null when none is found.
 * `honorCommentBrace` lets a `}` inside a line comment close the expression.
 */
function scanTemplateFallback(input: string, start: number, honorCommentBrace: boolean): number | null {
  let i = start;
  let depth = 1;
  /** After a value, `/` is division. Comments do not change this. */
  let afterValue = false;
  let afterDot = false;
  while (i < input.length && depth > 0) {
    const c = input[i]!;
    if (c === "'" || c === '"') {
      i = skipQuoted(input, i);
      afterValue = true;
      afterDot = false;
      continue;
    }
    if (c === '`') {
      i = skipTemplate(input, i);
      afterValue = true;
      afterDot = false;
      continue;
    }
    if (c === '/' && input[i + 1] === '/') {
      i = honorCommentBrace ? skipLineComment(input, i) : skipLineCommentToTerminator(input, i);
      continue;
    }
    if (c === '/' && input[i + 1] === '*') {
      i = skipBlockComment(input, i);
      continue;
    }
    if (c === '/' && !afterValue) {
      i = skipRegex(input, i);
      afterValue = true;
      afterDot = false;
      continue;
    }
    if (c === '{') {
      depth++;
      afterValue = false;
      afterDot = false;
    } else if (c === '}') {
      depth--;
      if (depth === 0) return i + 1;
      afterValue = true;
      afterDot = false;
    } else if (/[A-Za-z_$]/.test(c)) {
      let j = i + 1;
      while (j < input.length && /[A-Za-z0-9_$]/.test(input[j]!)) j++;
      const word = input.slice(i, j);
      afterValue = afterDot || !REGEX_PREFIX_KEYWORDS.has(word);
      afterDot = false;
      i = j;
      continue;
    } else if (/[0-9]/.test(c)) {
      let j = i + 1;
      while (j < input.length && /[A-Za-z0-9_.]/.test(input[j]!)) j++;
      afterValue = true;
      afterDot = false;
      i = j;
      continue;
    } else if (c === ')' || c === ']') {
      afterValue = true;
      afterDot = false;
    } else if ((c === '+' || c === '-') && input[i + 1] === c) {
      afterValue = true;
      afterDot = false;
      i += 2;
      continue;
    } else if (c === '.') {
      afterDot = true;
      afterValue = false;
    } else if (!/\s/.test(c)) {
      afterValue = false;
      afterDot = false;
    }
    i++;
  }
  return null;
}

function scanTemplateExpressionFallback(input: string, openIndex: number): { code: string; end: number } {
  const end = scanTemplateFallback(input, openIndex + 1, true);
  if (end === null) {
    return { code: input.slice(openIndex + 1).trim(), end: input.length };
  }
  return { code: input.slice(openIndex + 1, end - 1).trim(), end };
}

/**
 * Read a `{…}` template expression. Braces inside strings, template literals,
 * regex literals, and comments do not close the expression, so `{label + "}"}`
 * and `{/"/.test(s)}` stay one node. `openIndex` points at the opening `{`.
 * `end` is the index after the closing `}`.
 */
function scanTemplateExpression(input: string, openIndex: number): { code: string; end: number } {
  return scanTemplateExpressionWithAcorn(input, openIndex)
    ?? scanTemplateExpressionFallback(input, openIndex);
}

function skipTemplate(input: string, start: number): number {
  let i = start + 1;
  while (i < input.length) {
    if (input[i] === '\\') {
      i += 2;
      continue;
    }
    if (input[i] === '`') return i + 1;
    if (input[i] === '$' && input[i + 1] === '{') {
      i = scanTemplateExpression(input, i + 1).end;
      continue;
    }
    i++;
  }
  return input.length;
}

function isInlineNode(node: ParsedNode | undefined): boolean {
  if (!node) return false;
  if (node.type === 'text' || node.type === 'expression') return true;
  if (node.type === 'element' && node.tag) return INLINE_ELEMENTS.has(node.tag);
  return false;
}

/**
 * HTML-like whitespace handling for a child list (outside <pre>/<textarea>):
 * runs of whitespace collapse to one space; whitespace at the start/end of the
 * parent or between two block-level nodes is dropped; whitespace next to inline
 * content (text, {expr}, <strong>, …) is kept as a single space so words don't
 * run together ("<strong>a</strong> b" stays "a b").
 * Comments are dropped: they are authoring notes, not output.
 */
function normalizeChildren(children: ParsedNode[]): ParsedNode[] {
  const nodes = children.filter((c) => c.type !== 'comment');
  const out: ParsedNode[] = [];
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    if (node.type !== 'text' || node.raw !== undefined) {
      out.push(node);
      continue;
    }
    const prev = out[out.length - 1];
    const next = nodes[i + 1];
    let text = (node.content || '').replace(/\s+/g, ' ');
    if (text === ' ') {
      // whitespace-only: keep one space only between two nodes, one of them inline
      if (prev && next && (isInlineNode(prev) || isInlineNode(next))) out.push({ type: 'text', content: ' ' });
      continue;
    }
    if (text.startsWith(' ') && !(prev && isInlineNode(prev))) text = text.slice(1);
    if (text.endsWith(' ') && !(next && isInlineNode(next))) text = text.slice(0, -1);
    if (text) out.push({ type: 'text', content: text });
  }
  return out;
}

export class HTMLParser {
  private pos = 0;
  private input = '';
  /** > 0 while parsing inside <pre>/<textarea>: whitespace is kept verbatim. */
  private preserveWs = 0;

  parse(html: string): ParsedNode {
    this.input = html.trim();
    this.pos = 0;

    const root: ParsedNode = {
      type: 'element',
      tag: 'root',
      children: [],
    };

    let loopSafety = 0;
    while (this.pos < this.input.length) {
      if (loopSafety++ > 100000) {
        console.error('[HTMLParser] Infinite Loop Detected at pos:', this.pos, this.peek(20));
        break;
      }
      const node = this.parseNode();
      if (node) {
        root.children!.push(node);
      } else {
        // Should not happen unless EOF logic in parseNode failure?
        // If parseNode returns null but not EOF, we must break or advance manually.
        if (this.pos < this.input.length) {
          console.warn('[HTMLParser] parseNode returned null but not EOF. Force advancing.');
          this.consume(1);
        }
      }
    }

    root.children = normalizeChildren(root.children!);
    return root;
  }

  private parseNode(): ParsedNode | null {
    if (this.pos >= this.input.length) {
      return null;
    }

    // Check for comment
    if (this.peek(4) === '<!--') {
      return this.parseComment();
    }

    // Check for expression
    if (this.peek(1) === '{') {
      return this.parseExpression();
    }

    // Check for element
    if (this.peek(1) === '<') {
      const el = this.parseElement();
      if (el) return el;

      // Fallback: Not a valid element. Treat '<' as text token.
      // We can allow parseText to start with '<' by passing a flag or manual consumption.
      return this.parseText(true);
    }

    // Must be text
    return this.parseText();
  }

  private parseElement(): ParsedNode | null {
    if (this.peek(1) !== '<') return null;

    // Check for closing tag beforehand to avoid consuming '<' for invalid elements
    if (this.peek(2) === '</') return null;

    this.consume(1); // consume '<'

    // Check for closing tag (double check, though peek(2) above handles most)
    if (this.peek(1) === '/') {
      return null;
    }

    // Parse tag name
    const tagName = this.parseTagName();
    if (!tagName) return null;

    // Parse attributes
    const attributes = this.parseAttributes();

    // Check for self-closing
    this.skipWhitespace();
    if (this.peek(2) === '/>') {
      this.consume(2);
      return {
        type: 'element',
        tag: tagName,
        attributes,
        children: [],
      };
    }

    // Consume '>'
    if (this.peek(1) === '>') {
      this.consume(1);
    }

    // Raw-text content: <script>/<style>, or any element marked `is:raw`
    // (children kept literal: no {expressions}, no tags, whitespace verbatim).
    const lowerTag = tagName.toLowerCase();
    if (RAW_TEXT_ELEMENTS.has(lowerTag) || attributes.has(RAW_ATTRIBUTE)) {
      attributes.delete(RAW_ATTRIBUTE);
      const closeTag = `</${tagName}`;
      const contentStart = this.pos;
      let contentEnd = this.input.indexOf(closeTag, this.pos);
      if (contentEnd === -1) contentEnd = this.input.length;

      const rawContent = this.input.slice(contentStart, contentEnd);
      this.pos = contentEnd;

      // Consume `</tagName ... >`
      if (this.pos < this.input.length) {
        const afterTag = this.input.indexOf('>', this.pos);
        this.pos = afterTag !== -1 ? afterTag + 1 : this.input.length;
      }

      return {
        type: 'element',
        tag: tagName,
        attributes,
        children: rawContent ? [{ type: 'text', content: rawContent, raw: rawContent }] : [],
      };
    }

    // Parse children for standard elements
    const children: ParsedNode[] = [];

    // Handle void elements (no children)
    const voidElements = new Set(['img', 'br', 'hr', 'input', 'meta', 'link']);
    if (voidElements.has(tagName.toLowerCase())) {
      return {
        type: 'element',
        tag: tagName,
        attributes,
        children: [],
      };
    }

    // Parse until closing tag
    const preserve = PRESERVE_WS_ELEMENTS.has(lowerTag);
    if (preserve) this.preserveWs++;
    while (this.pos < this.input.length) {
      if (this.peek(2 + tagName.length) === `</${tagName}`) {
        // Found closing tag
        // Check exact match to avoid `</div>` matching `</d`?
        // Should consume `</tagName` then `>`.

        // Find end of closing tag `>`
        const closeTagStart = this.pos;
        const closeTagEnd = this.input.indexOf('>', closeTagStart);
        if (closeTagEnd !== -1) {
          this.pos = closeTagEnd + 1;
        } else {
          this.pos = this.input.length;
        }
        break;
      }

      const child = this.parseNode();
      if (child) {
        children.push(child);
      } else {
        // If we can't parse a node and didn't find closing tag, break to avoid infinite loop
        break;
      }
    }

    if (preserve) this.preserveWs--;

    return {
      type: 'element',
      tag: tagName,
      attributes,
      children: this.preserveWs > 0 || preserve ? children.filter((c) => c.type !== 'comment') : normalizeChildren(children),
    };
  }

  private parseTagName(): string {
    let name = '';
    while (this.pos < this.input.length) {
      const char = this.input[this.pos];
      if (/[a-zA-Z0-9\-:]/.test(char!)) {
        name += char;
        this.pos++;
      } else {
        break;
      }
    }
    return name;
  }

  private parseAttributes(): Map<string, string | ParsedExpression> {
    const attributes = new Map<string, string | ParsedExpression>();

    while (this.pos < this.input.length) {
      this.skipWhitespace();

      if (this.peek(1) === '>' || this.peek(2) === '/>') {
        break;
      }

      const name = this.parseAttributeName();
      if (!name) break;

      this.skipWhitespace();

      if (this.peek(1) === '=') {
        this.consume(1);
        this.skipWhitespace();

        const value = this.parseAttributeValue();
        attributes.set(name, value);
      } else {
        // Boolean attribute
        attributes.set(name, '');
      }
    }

    return attributes;
  }

  private parseAttributeName(): string {
    let name = '';
    while (this.pos < this.input.length) {
      const char = this.input[this.pos];
      if (/[a-zA-Z0-9\-:@]/.test(char!)) {
        name += char;
        this.pos++;
      } else {
        break;
      }
    }
    return name;
  }

  private parseAttributeValue(): string | ParsedExpression {
    const quote = this.peek(1);

    if (quote === '"' || quote === "'") {
      this.consume(1);
      let value = '';

      while (this.pos < this.input.length) {
        if (this.peek(1) === quote) {
          this.consume(1);
          break;
        }
        value += this.input[this.pos];
        this.pos++;
      }

      return value;
    }

    // Handle expression attributes: attr={value}
    if (this.peek(1) === '{') {
      return this.parseInlineExpression();
    }

    // Unquoted value
    let value = '';
    while (this.pos < this.input.length) {
      const char = this.peek(1);
      if (char === ' ' || char === '>' || char === '/') {
        break;
      }
      value += this.input[this.pos];
      this.pos++;
    }

    return value;
  }

  private parseText(allowStartChar = false): ParsedNode {
    let content = '';

    while (this.pos < this.input.length) {
      if (!allowStartChar && (this.peek(1) === '<' || this.peek(1) === '{')) {
        break;
      }
      allowStartChar = false; // Only apply for first char
      content += this.input[this.pos];
      this.pos++;
    }

    // NO TRIM (FIX applied previously)
    return {
      type: 'text',
      content: content,
    };
  }

  private parseExpression(): ParsedNode {
    if (this.peek(1) !== '{') {
      return { type: 'text', content: '' };
    }

    const scanned = scanTemplateExpression(this.input, this.pos);
    this.pos = scanned.end;
    return {
      type: 'expression',
      content: scanned.code,
    };
  }

  private parseInlineExpression(): ParsedExpression {
    if (this.peek(1) !== '{') {
      return { type: 'expression', code: '', dependencies: new Set() };
    }

    const scanned = scanTemplateExpression(this.input, this.pos);
    this.pos = scanned.end;
    const code = scanned.code;

    // Extract dependencies (simple regex)
    const dependencies = new Set<string>();
    const depMatch = code.matchAll(/\b(state\.\w+|get_\w+)\b/g);
    for (const match of depMatch) {
      dependencies.add(match[1]);
    }

    return {
      type: 'expression',
      code,
      dependencies,
    };
  }

  private parseComment(): ParsedNode {
    this.consume(4); // <!--
    let content = '';
    while (this.pos < this.input.length) {
      if (this.peek(3) === '-->') {
        this.consume(3);
        break;
      }
      content += this.input[this.pos];
      this.pos++;
    }
    return {
      type: 'comment',
      content: content.trim(),
    };
  }

  private peek(n: number): string {
    return this.input.slice(this.pos, this.pos + n);
  }

  private consume(n: number): void {
    this.pos += n;
  }

  private skipWhitespace(): void {
    while (this.pos < this.input.length && /\s/.test(this.input[this.pos])) {
      this.pos++;
    }
  }
}
