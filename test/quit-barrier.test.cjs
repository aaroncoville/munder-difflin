'use strict';
// At quit the app waits for several bounded stops (the analytics flush, the hive's git, the scheduler, a decisions
// pass) before it exits. It waited with Promise.all, so the first member to reject (or to throw before it returned
// a promise) ended the wait at once and the app exited while the others were still writing. The barrier now waits
// for every member to settle, whatever any one of them does, and then finishes once.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');
const { quitBarrier } = loadTs('src/main/quitBarrier.ts');

const after = (ms, fn) => new Promise((r) => setTimeout(() => { fn(); r(); }, ms));

test('one member that rejects does not shorten the others\' wait', async () => {
  const done = [];
  let finished = 0;
  await quitBarrier([
    () => Promise.reject(new Error('store close failed')),
    () => after(80, () => done.push('decisions pass written')),
  ], () => { finished++; done.push('exit'); });
  assert.deepEqual(done, ['decisions pass written', 'exit']);
  assert.equal(finished, 1);
});

test('one member that throws before it returns a promise does not shorten the others\' wait either', async () => {
  const done = [];
  await quitBarrier([
    () => { throw new Error('stop threw'); },
    () => after(50, () => done.push('git stopped')),
  ], () => done.push('exit'));
  assert.deepEqual(done, ['git stopped', 'exit']);
});

test('the app\'s quit waits through the barrier', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/main/index.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const quit = src.slice(src.indexOf("app.on('will-quit'"));
  const body = quit.slice(0, quit.indexOf('\n});') + 4);
  assert.match(body, /quitBarrier\(\[/);
  assert.doesNotMatch(body, /Promise\.all\(/);
});
