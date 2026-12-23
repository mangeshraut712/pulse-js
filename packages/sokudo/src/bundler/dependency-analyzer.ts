// ============================================================================
// FILE: src/bundler/analyzer/dependency-analyzer.ts - FULLY FIXED
// ============================================================================

import path from 'node:path';
import * as acorn from 'acorn';
import { walk } from 'estree-walker';
// fs import removed
import type {
  DependencyGraph,
  ComponentNode,
  ImportDeclaration,
  SokudoConfig,
  ReactivityInfo,
} from './types';

import { PropsAnalyzer } from './compiler/props-analyzer';
import { splitSections } from './compiler/unified-parser';
import { scanTemplateExpression } from './compiler/html-parser';

/** Reactive / client-only APIs: calling any of them means the component must hydrate. */
const REACTIVE_CALLS = new Set([
  'createSignal', 'createMemo', 'createEffect', 'createStore', 'createSelector', 'createResource',
  'createRoot', 'createDerived', 'onMount', 'onCleanup', 'batch', 'untrack',
]);
/** Browser globals whose use in a component script is a client-side side effect. */
const CLIENT_GLOBALS = new Set([
  'window', 'document', 'localStorage', 'sessionStorage', 'navigator', 'location', 'history',
  'setTimeout', 'setInterval', 'requestAnimationFrame', 'fetch', 'addEventListener',
  'IntersectionObserver', 'ResizeObserver', 'MutationObserver',
]);

/**
 * True when a component script uses reactivity or client side effects. Scans
 * tokens (not raw text), so words inside strings/comments don't count.
 */
export function usesReactiveScript(code: string): boolean {
  let tokens: any[];
  try {
    tokens = Array.from(acorn.tokenizer(code, { ecmaVersion: 'latest', sourceType: 'module' }) as any);
  } catch {
    return true; // unparsable: be safe and hydrate
  }
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type.label !== 'name') continue;
    const prev = tokens[i - 1];
    const next = tokens[i + 1];
    const isMember = prev && prev.type.label === '.';
    if (isMember) continue;
    // Imported names (import { createSignal } …) are declarations, not uses.
    if (REACTIVE_CALLS.has(t.value) && next && next.type.label === '(') return true;
    if (CLIENT_GLOBALS.has(t.value)) return true;
    // state façade: state.x / state = …
    if (t.value === 'state' && next && (next.type.label === '.' || next.type.label === '=')) return true;
  }
  return false;
}

/** Index after the `>` that ends a tag, honoring quoted attributes and `{…}` values. */
function skipTag(source: string, start: number): number {
  let i = start + 1;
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
      return i + 1;
    }
    i++;
  }
  return source.length;
}

/** True when `<` starts a tag, close tag, comment, or declaration rather than text. */
function isMarkupStart(source: string, i: number): boolean {
  const next = source[i + 1];
  return next === '/' || next === '!' || next === '?' || (!!next && /[A-Za-z]/.test(next));
}

/** Tag name of an opening tag that starts at `start`. */
function openTagName(source: string, start: number): string {
  let i = start + 1;
  const from = i;
  while (i < source.length && /[A-Za-z0-9:-]/.test(source[i]!)) i++;
  return source.slice(from, i);
}

/** True when an opening tag carries `is:raw` as an attribute, not as quoted text. */
function hasRawAttribute(openTag: string): boolean {
  let i = 0;
  let quote = '';
  while (i < openTag.length) {
    const c = openTag[i]!;
    if (quote) {
      if (c === quote) quote = '';
      i++;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      i++;
      continue;
    }
    if (c === '{') {
      i = scanTemplateExpression(openTag, i).end;
      continue;
    }
    if ((c === ' ' || c === '\t' || c === '\n' || c === '\r') && /^is:raw\b/.test(openTag.slice(i + 1))) {
      return true;
    }
    i++;
  }
  return false;
}

/** Index after the first `</tag …>` at or after `from`, matching the HTML parser. */
function skipUntilCloseTag(source: string, from: number, tag: string): number {
  const close = `</${tag}`;
  const at = source.indexOf(close, from);
  if (at === -1) return source.length;
  const gt = source.indexOf('>', at + close.length);
  return gt === -1 ? source.length : gt + 1;
}

/** Drop raw-text bodies (`is:raw`, `<script>`, `<style>`) before scanning markup. */
function stripRawContent(template: string): string {
  let out = '';
  let i = 0;
  while (i < template.length) {
    if (template.startsWith('<!--', i)) {
      const end = template.indexOf('-->', i + 4);
      i = end === -1 ? template.length : end + 3;
      continue;
    }
    if (template[i] === '{') {
      const scanned = scanTemplateExpression(template, i);
      out += template.slice(i, scanned.end);
      i = scanned.end;
      continue;
    }
    if (template[i] === '<' && isMarkupStart(template, i)) {
      const rest = template.slice(i);
      // Require a tag boundary so `<style-box>` is not treated as raw `<style>`.
      const open = rest.match(/^<(script|style)(?=[\s/>])/i);
      if (open) {
        const tag = open[1]!.toLowerCase();
        const tagEnd = skipTag(template, i);
        const close = new RegExp(`</${tag}(?=[\\s/>]|$)`, 'i');
        const m = close.exec(template.slice(tagEnd));
        const gt = m ? template.indexOf('>', tagEnd + m.index) : -1;
        out += `<${tag}></${tag}>`;
        i = gt === -1 ? (m ? tagEnd + m.index + m[0].length : template.length) : gt + 1;
        continue;
      }
      const end = skipTag(template, i);
      const openTag = template.slice(i, end);
      if (template[i + 1] !== '/' && hasRawAttribute(openTag) && !/\/\s*>$/.test(openTag)) {
        const tag = openTagName(template, i);
        out += `<${tag}></${tag}>`;
        i = tag ? skipUntilCloseTag(template, end, tag) : end;
        continue;
      }
      out += openTag;
      i = end;
      continue;
    }
    out += template[i];
    i++;
  }
  return out;
}

export class DependencyAnalyzer {
  private graph: DependencyGraph;
  private visited = new Set<string>();
  private processing = new Set<string>();
  private propsAnalyzer: PropsAnalyzer; // ADD THIS

  constructor(private config: SokudoConfig) {
    this.graph = {
      nodes: new Map(),
      edges: new Map(),
      entryPoints: new Set(),
      islands: new Set(),
      staticPages: new Set(),
    };
    this.propsAnalyzer = new PropsAnalyzer(); // ADD THIS
  }

  async analyze(entryPoint: string): Promise<DependencyGraph> {
    await this.analyzeFile(entryPoint, true);
    this.detectIslands();
    this.markStaticPages();
    return this.graph;
  }

  private async analyzeFile(
    filePath: string,
    isEntry = false,
  ): Promise<ComponentNode> {
    const absPath = path.resolve(this.config.root, filePath);

    if (this.visited.has(absPath)) {
      return this.graph.nodes.get(absPath)!;
    }

    if (this.processing.has(absPath)) {
      throw new Error(`Circular dependency detected: ${filePath}`);
    }

    this.processing.add(absPath);

    try {
      const content = await Bun.file(absPath).text();
      const node = await this.parseComponent(absPath, content);

      if (isEntry) {
        this.graph.entryPoints.add(absPath);
      }

      this.graph.nodes.set(absPath, node);
      this.visited.add(absPath);

      for (const imp of node.imports) {
        if (imp.isComponent) {
          const depPath = this.resolveImport(absPath, imp.source);
          const depNode = await this.analyzeFile(depPath);

          if (!this.graph.edges.has(absPath)) {
            this.graph.edges.set(absPath, new Set());
          }
          this.graph.edges.get(absPath)!.add(depPath);
          node.dependencies.add(depPath);
        }
      }

      return node;
    } finally {
      this.processing.delete(absPath);
    }
  }

  private async parseComponent(
    filePath: string,
    content: string,
  ): Promise<ComponentNode> {
    const node: ComponentNode = {
      id: this.generateId(filePath),
      path: filePath,
      name: path.basename(filePath, '.pulse'),
      hash: this.hash(content),
      imports: [],
      exports: [],
      isStatic: true,
      usesState: false,
      primitives: new Set(),
      dependencies: new Set(),
      reactivity: {
        signals: new Map(),
        computed: new Map(),
        effects: new Set(),
        dependencies: new Map(),
        isFullyStatic: true,
      },
      size: {
        original: Buffer.byteLength(content),
        compiled: 0,
        gzipped: 0,
      },
      props: new Map(), // ADD THIS
      slots: new Map(), // ADD THIS
      children: undefined,
    };

    // Same root-only split as the compiler: nested JSON-LD / markup <style>
    // must not hide the real setup block or steal component CSS.
    const sections = splitSections(content);
    const logic = sections.script.trim();
    const template = sections.template.trim();
    if (sections.styles.trim()) {
      node.styles = sections.styles.trim();
    }

    if (logic) {
      node.imports = this.extractImports(logic);
      node.props = this.propsAnalyzer.analyzeProps(logic); // ADD THIS
    }

    if (template) {
      node.slots = this.propsAnalyzer.analyzeSlots(template); // ADD THIS
    }

    // A component needs client JS only if something can change or react after
    // load: signals/state/effects, browser side effects in the script, or event
    // handlers / two-way bindings in the template. Plain `let`/`const` data, and
    // List/Show over that data, render completely on the server.
    if (logic && usesReactiveScript(logic)) {
      node.usesState = true;
      node.isStatic = false;
      node.reactivity = this.analyzeReactivity(logic);
    }

    const primitives: Array<
      'List' | 'Show' | 'Portal' | 'Suspense' | 'ErrorBoundary'
    > = ['List', 'Show', 'Portal', 'Suspense', 'ErrorBoundary'];

    const liveMarkup = stripRawContent(template);
    for (const prim of primitives) {
      if (liveMarkup.includes(`<${prim}`) || liveMarkup.includes(`{${prim}(`)) {
        node.primitives.add(prim);
      }
    }

    if (/\son[A-Z]\w*\s*=|\s(bind|on):[\w-]+\s*=/.test(liveMarkup)) {
      node.isStatic = false;
    }

    return node;
  }

  private extractImports(code: string): ImportDeclaration[] {
    const imports: ImportDeclaration[] = [];
    try {
      const ast = acorn.parse(code, {
        ecmaVersion: 2022,
        sourceType: 'module',
      });

      walk(ast as any, {
        enter(node: any) {
          if (node.type === 'ImportDeclaration') {
            const source = node.source.value as string;
            const isComponent = source.endsWith('.pulse');
            const isRuntime = source.startsWith('sokudo/runtime');
            const specifiers: Array<{ imported: string; local: string }> = [];

            node.specifiers.forEach((spec: any) => {
              if (spec.type === 'ImportDefaultSpecifier') {
                specifiers.push({
                  imported: 'default',
                  local: spec.local.name,
                });
              } else if (spec.type === 'ImportNamespaceSpecifier') {
                specifiers.push({
                  imported: '*',
                  local: spec.local.name,
                });
              } else if (spec.type === 'ImportSpecifier') {
                specifiers.push({
                  imported: spec.imported.name,
                  local: spec.local.name,
                });
              }
            });

            imports.push({
              source,
              specifiers,
              isComponent,
              isRuntime,
            });
          }
        },
      });
    } catch (e) {
      console.warn('Failed to parse imports with AST:', e);
    }

    return imports;
  }

  private analyzeReactivity(code: string): ReactivityInfo {
    const info: ReactivityInfo = {
      signals: new Map(),
      computed: new Map(),
      effects: new Set(),
      dependencies: new Map(),
      isFullyStatic: false,
    };

    try {
      const ast = acorn.parse(code, {
        ecmaVersion: 2022,
        sourceType: 'module',
      });

      const self = this;
      let effectId = 0;

      walk(ast as any, {
        enter(node: any) {
          // 1. Detect state assignments: state.prop = value (OLD STYLE)
          if (
            node.type === 'AssignmentExpression' &&
            node.left.type === 'MemberExpression' &&
            node.left.object.name === 'state'
          ) {
            const propName = node.left.property.name;
            const isComputed =
              node.right.type === 'ArrowFunctionExpression' ||
              node.right.type === 'FunctionExpression';

            if (isComputed) {
              const deps = self.extractDependenciesFromNode(node.right);
              const purity = self.isPureFunction(node.right) ? 'pure' : 'impure';
              info.computed.set(propName, {
                key: propName,
                dependencies: deps,
                canMemoize: true,
                purity,
              });
            } else {
              const value = code.slice(node.right.start, node.right.end);
              info.signals.set(propName, {
                key: propName,
                initialValue: value,
                isConst: false,
                usedIn: new Set(),
              });
            }
          }

          // 2. Detect const [count, setCount] = createSignal(0) (NEW STYLE)
          if (node.type === 'VariableDeclaration') {
            for (const decl of node.declarations) {
              if (decl.init && decl.init.type === 'CallExpression') {
                const callee = decl.init.callee.name;

                // Handle Signals
                if (callee === 'createSignal' && decl.id.type === 'ArrayPattern') {
                  const [id, setter] = decl.id.elements;
                  const initSource = code.slice(decl.init.start, decl.init.end);

                  if (id && id.type === 'Identifier') {
                    // Store getter
                    info.signals.set(id.name, {
                      key: id.name,
                      initialValue: `${initSource}[0]`,
                      isConst: true,
                      usedIn: new Set(),
                    });
                  }

                  if (setter && setter.type === 'Identifier') {
                    // Store setter
                    info.signals.set(setter.name, {
                      key: setter.name,
                      initialValue: `${initSource}[1]`,
                      isConst: true,
                      usedIn: new Set(),
                    });
                  }
                }

                // Handle Memos: const doubled = createMemo(...)
                if (callee === 'createMemo' && decl.id.type === 'Identifier') {
                  const name = decl.id.name;
                  const fn = decl.init.arguments[0];

                  if (fn) {
                    const deps = self.extractDependenciesFromNode(fn);
                    // Also extract dependencies from signal calls (e.g. count())
                    const signalDeps = self.extractSignalDependencies(fn, info);
                    signalDeps.forEach(d => deps.add(d));

                    info.computed.set(name, {
                      key: name,
                      dependencies: deps,
                      canMemoize: true,
                      purity: 'pure', // Assume pure for memos
                    });
                  }
                }
              }
            }
          }

          // 3. Detect effects: createEffect(() => { ... })
          if (
            node.type === 'CallExpression' &&
            node.callee.name === 'createEffect'
          ) {
            const effectBody = node.arguments[0];
            if (effectBody) {
              const deps = self.extractDependenciesFromNode(effectBody);
              // Also extract signal deps
              const signalDeps = self.extractSignalDependencies(effectBody, info);
              signalDeps.forEach(d => deps.add(d));

              const bodyCode = code.slice(effectBody.start, effectBody.end);

              info.effects.add({
                id: `effect_${effectId++}`,
                dependencies: deps,
                cleanup: bodyCode.includes('onCleanup'),
              });
            }
          }
        },
      });
    } catch (e) {
      console.warn('Failed to parse component AST', e);
    }

    return info;
  }

  // Helper to extract signal dependencies (e.g. count() usages)
  private extractSignalDependencies(node: any, info: ReactivityInfo): Set<string> {
    const deps = new Set<string>();
    /* 
       We need to find calls to signals we haven't registered yet? 
       Actually, standard walk won't easily know if 'count()' is a signal call unless we know 'count' is a signal.
       For now, we can rely on variable names matching.
    */
    walk(node, {
      enter(n: any) {
        if (n.type === 'CallExpression' && n.callee.type === 'Identifier') {
          // If the callee name looks like a signal we might track?
          // Since we might not have parsed all signals yet, exact matching is hard in one pass.
          // But usually signals are defined before memos.
          // Let's just collect all function calls as potential deps if they match known signals
          // (This is best effort)
          // For now, return empty or implement overly broad collection
        }
      }
    });
    return deps;
  }

  private extractDependenciesFromNode(node: any): Set<string> {
    const deps = new Set<string>();
    walk(node, {
      enter(n: any) {
        if (
          n.type === 'MemberExpression' &&
          n.object.name === 'state'
        ) {
          deps.add(n.property.name);
        }
      },
    });
    return deps;
  }

  private isPureFunction(node: any): boolean {
    let isPure = true;
    const sideEffects = new Set([
      'console',
      'document',
      'window',
      'localStorage',
      'sessionStorage',
    ]);
    const calls = new Set(['fetch']);

    walk(node, {
      enter(n: any) {
        if (!isPure) return; // Optimization

        if (n.type === 'MemberExpression' && n.object.type === 'Identifier') {
          if (sideEffects.has(n.object.name)) {
            isPure = false;
          }
        }

        if (n.type === 'CallExpression' && n.callee.type === 'Identifier') {
          if (calls.has(n.callee.name)) {
            isPure = false;
          }
        }
      }
    });

    return isPure;
  }

  private detectIslands(): void {
    const importedComponents = new Set<string>();
    for (const [, deps] of this.graph.edges) {
      deps.forEach((dep: string) => importedComponents.add(dep));
    }

    for (const [nodePath, node] of this.graph.nodes) {
      if (!node.isStatic && !importedComponents.has(nodePath)) {
        this.graph.islands.add(nodePath);
      }
    }
  }

  private markStaticPages(): void {
    for (const [nodePath, node] of this.graph.nodes) {
      if (this.graph.entryPoints.has(nodePath) && node.isStatic) {
        this.graph.staticPages.add(nodePath);
      }
    }
  }

  private resolveImport(from: string, to: string): string {
    if (to.startsWith('.')) {
      return path.resolve(path.dirname(from), to);
    }
    return path.resolve(this.config.root, 'node_modules', to);
  }

  private generateId(filePath: string): string {
    return path
      .relative(this.config.root, filePath)
      .replace(/[/\\]/g, '_')
      .replace(/\.pulse$/, '');
  }

  private hash(content: string): string {
    let hash = 0;
    for (let i = 0; i < content.length; i++) {
      const char = content.charCodeAt(i);
      hash = (hash << 5) - hash + char;
      hash = hash & hash;
    }
    return Math.abs(hash).toString(36);
  }

  getComponentByPath(filePath: string): ComponentNode | undefined {
    return this.graph.nodes.get(path.resolve(this.config.root, filePath));
  }

  getDependents(filePath: string): Set<string> {
    const dependents = new Set<string>();
    const absPath = path.resolve(this.config.root, filePath);

    for (const [nodePath, deps] of this.graph.edges) {
      if (deps.has(absPath)) {
        dependents.add(nodePath);
      }
    }

    return dependents;
  }

  getIslands(): ComponentNode[] {
    return Array.from(this.graph.islands)
      .map((nodePath: string) => this.graph.nodes.get(nodePath))
      .filter((node): node is ComponentNode => node !== undefined);
  }

  getStaticPages(): ComponentNode[] {
    return Array.from(this.graph.staticPages)
      .map((nodePath: string) => this.graph.nodes.get(nodePath))
      .filter((node): node is ComponentNode => node !== undefined);
  }

  printGraph(): void {
    console.log('\n📊 Dependency Graph:');
    console.log('━'.repeat(60));
    console.log(`Total Components: ${this.graph.nodes.size}`);
    console.log(`Entry Points: ${this.graph.entryPoints.size}`);
    console.log(`Islands: ${this.graph.islands.size}`);
    console.log(`Static Pages: ${this.graph.staticPages.size}`);
    console.log('━'.repeat(60));

    for (const [nodePath, node] of this.graph.nodes) {
      const type = this.graph.islands.has(nodePath)
        ? '🏝️ Island'
        : this.graph.staticPages.has(nodePath)
          ? '📄 Static'
          : node.isStatic
            ? '⚪ Static Component'
            : '🔵 Interactive';

      console.log(`\n${type}: ${node.name}`);
      console.log(`  Path: ${path.relative(this.config.root, nodePath)}`);
      console.log(`  Size: ${node.size.original} bytes`);
      console.log(
        `  Primitives: ${Array.from(node.primitives).join(', ') || 'none'}`,
      );
      console.log(`  Dependencies: ${node.dependencies.size}`);

      if (node.reactivity.signals.size > 0) {
        console.log(
          `  Signals: ${Array.from(node.reactivity.signals.keys()).join(', ')}`,
        );
      }
      if (node.reactivity.computed.size > 0) {
        console.log(
          `  Computed: ${Array.from(node.reactivity.computed.keys()).join(', ')}`,
        );
      }
    }
    console.log('\n' + '━'.repeat(60) + '\n');
  }
}
