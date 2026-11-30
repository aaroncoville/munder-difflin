'use strict';

// The ASK ME board shows a card's LAST open ask. Two entries can carry the same question and time (or none), so
// the board names the one it shows by its place in the card's list in tasks.json, counted before any entry the
// board cannot show is left out.

const test = require('node:test');
const assert = require('node:assert/strict');
// MUST come before loadTs of any component — it seeds require.cache for react.
const { mount, flatten } = require('./render-hooks.cjs');
const loadTs = require('./load-ts.cjs');

const { AskMeTab } = loadTs('src/renderer/src/components/AskMeTab.tsx');
const { useStore } = loadTs('src/renderer/src/store/store.ts');

const settle = () => new Promise((resolve) => setImmediate(resolve));
const find = (tree, predicate) => flatten(tree).map((e) => e.node).find(predicate);

async function board(humanQA) {
  const calls = [];
  global.window = {
    cth: {
      hiveTasks: async () => ({ tasks: [{ id: 'A-1', title: 'card', status: 'blocked', humanQA }] }),
      hiveSettleAsk: async (id, ref, action) => { calls.push({ id, ref, action }); return { ok: true }; },
      hiveSend: async () => ({ ok: true }),
    },
  };
  const view = mount(AskMeTab, {});
  await settle();
  view.render();
  return { view, calls, stop: () => { for (const c of view.cleanups) c?.(); useStore.getState().setAnswerDraft('A-1', ''); } };
}

for (const [name, askedAt] of [['dated', '2026-11-30T10:00:00.000Z'], ['undated', undefined]]) {
  test(`two identical ${name} open asks: the answer names the last one by its place on disk`, async (t) => {
    const same = { q: 'Ship it?', ...(askedAt ? { askedAt } : {}) };
    const { view, calls, stop } = await board([{ q: 7 }, { ...same, slack: { channel: 'C', ts: '1.1' } }, { ...same, slack: { channel: 'C', ts: '1.2' } }]);
    t.after(stop);
    find(view.tree, (n) => n.type === 'textarea').props.onChange({ target: { value: 'yes' } });
    view.render();
    find(view.tree, (n) => n.props && n.props.children === 'respond & unblock').props.onClick();
    await settle();
    assert.deepEqual(calls.map((c) => c.ref), [{ index: 2, q: 'Ship it?', askedAt }]);
  });
}

test('a dismissal names the ask by its place on disk too', async (t) => {
  const { view, calls, stop } = await board([{ q: 'Old?', a: 'done' }, { q: 'Ship it?' }]);
  t.after(stop);
  find(view.tree, (n) => n.props && n.props['aria-label'] === 'dismiss this ask').props.onClick();
  await settle();
  assert.deepEqual(calls.map((c) => [c.ref.index, c.action]), [[1, { dismiss: true }]]);
});
