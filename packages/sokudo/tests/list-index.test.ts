/**
 * Regression: keyed List reuse must refresh the row `index` after prepend,
 * remove, and reorder. Bindings and delegated handlers used to keep the
 * index from the first mount.
 */
import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { createSignal, createEffect } from '../src/runtime/core';
import { mountPrimitives, delegate } from '../src/runtime/dom';
import { List } from '../src/runtime/primitives/list';
import { Show } from '../src/runtime/primitives/show';

describe('List row index after keyed moves', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    delegate(['click']);
  });

  afterEach(() => {
    container.remove();
  });

  function mountIndexList(items: () => { id: number }[]) {
    const clicks: string[] = [];
    const table = {
      t: 't',
      x: [
        () => items(),
        (item: { id: number }) => item.id,
        (_item: { id: number }, index: number) => index,
        (_e: Event, item: { id: number }, index: number) => {
          clicks.push(`${item.id}@${index}`);
        },
      ],
    };
    (container as any).__px = table;
    container.innerHTML = `
      <pulse-list each="t:0" key="1" data-bindings='[{"type":"text","path":[0,0],"x":2}]'>
        <template data-pulse-template><button class="row" data-on-click="t:3"> </button></template>
      </pulse-list>
    `;
    mountPrimitives(container, table, { List, Show, createEffect });
    return {
      clicks,
      labels: () => Array.from(container.querySelectorAll('.row')).map((n) => n.textContent),
      ids: () => Array.from(container.querySelectorAll('.row')).map((n) => (n as HTMLElement).dataset.pKey),
      clickAll: () => {
        for (const btn of Array.from(container.querySelectorAll('.row')) as HTMLButtonElement[]) btn.click();
      },
    };
  }

  test('rotate, prepend, and remove-first refresh displayed index and handler index', () => {
    const [items, setItems] = createSignal([{ id: 1 }, { id: 2 }, { id: 3 }]);
    const ui = mountIndexList(() => items());

    expect(ui.labels()).toEqual(['0', '1', '2']);
    expect(ui.ids()).toEqual(['1', '2', '3']);

    setItems([items()[2], items()[0], items()[1]]); // 3, 1, 2
    expect(ui.ids()).toEqual(['3', '1', '2']);
    expect(ui.labels()).toEqual(['0', '1', '2']);
    ui.clickAll();
    expect(ui.clicks).toEqual(['3@0', '1@1', '2@2']);

    ui.clicks.length = 0;
    setItems([{ id: 0 }, ...items()]);
    expect(ui.ids()).toEqual(['0', '3', '1', '2']);
    expect(ui.labels()).toEqual(['0', '1', '2', '3']);
    ui.clickAll();
    expect(ui.clicks).toEqual(['0@0', '3@1', '1@2', '2@3']);

    ui.clicks.length = 0;
    setItems(items().slice(1));
    expect(ui.ids()).toEqual(['3', '1', '2']);
    expect(ui.labels()).toEqual(['0', '1', '2']);
    ui.clickAll();
    expect(ui.clicks).toEqual(['3@0', '1@1', '2@2']);
  });

  test('index inside a Show branch in a List row updates after reorder', () => {
    const [items, setItems] = createSignal([{ id: 1 }, { id: 2 }]);
    const table = {
      t: 't',
      x: [
        () => items(),
        (item: { id: number }) => item.id,
        () => true,
        (_item: { id: number }, index: number) => index,
      ],
    };
    (container as any).__px = table;
    container.innerHTML = `
      <pulse-list each="t:0" key="1" data-bindings='[]'>
        <template data-pulse-template>
          <div class="row">
            <pulse-show when="t:2" data-bindings='[{"type":"text","path":[0,0],"x":3}]'>
              <template data-pulse-template><span class="idx"> </span></template>
            </pulse-show>
          </div>
        </template>
      </pulse-list>
    `;
    mountPrimitives(container, table, { List, Show, createEffect });
    expect(Array.from(container.querySelectorAll('.idx')).map((n) => n.textContent)).toEqual(['0', '1']);

    setItems([items()[1], items()[0]]);
    expect(Array.from(container.querySelectorAll('.row')).map((n) => (n as HTMLElement).dataset.pKey)).toEqual(['2', '1']);
    expect(Array.from(container.querySelectorAll('.idx')).map((n) => n.textContent)).toEqual(['0', '1']);
  });
});
