'use strict';

// A question posted to Slack for the operator is answered in its thread by the decisions service. The app's own
// Slack listener must leave replies in that thread alone, or one reply would also become a request to the hive.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const loadTs = require('./load-ts.cjs');

const { SlackWebhookServer } = loadTs('src/main/slack.ts');
const SECRET = 'test-signing-secret';

/** Hands one signed event to the listener's request handler, as Slack would deliver it. */
function deliver(server, event) {
  const body = JSON.stringify({ type: 'event_callback', authorizations: [{ user_id: 'UBOT' }], event });
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = `v0=${createHmac('sha256', SECRET).update(`v0:${ts}:${body}`).digest('hex')}`;
  let status = 0;
  server.handleBody({ headers: { 'x-slack-signature': sig, 'x-slack-request-timestamp': ts } }, { writeHead: (s) => { status = s; }, end: () => {} }, body);
  return status;
}

test('a mention in a decision thread is not handed on; the same mention in another thread is', () => {
  const got = [];
  const asked = [];
  const server = new SlackWebhookServer({
    port: 0, signingSecret: SECRET, onMessage: (m) => { got.push(m.thread_ts); },
    skipThread: (channel, threadTs) => { asked.push([channel, threadTs]); return threadTs === '100.1'; },
  });
  assert.equal(deliver(server, { type: 'app_mention', channel: 'C1', ts: '100.2', thread_ts: '100.1', text: '<@UBOT> 2', user: 'U1' }), 200);
  assert.equal(deliver(server, { type: 'app_mention', channel: 'C1', ts: '200.2', thread_ts: '200.1', text: '<@UBOT> 2', user: 'U1' }), 200);
  assert.deepEqual(got, ['200.1']);
  assert.deepEqual(asked, [['C1', '100.1'], ['C1', '200.1']]);
});

test('a skip check that throws skips nothing', () => {
  const got = [];
  const server = new SlackWebhookServer({ port: 0, signingSecret: SECRET, onMessage: (m) => { got.push(m.ts); }, skipThread: () => { throw new Error('ledger gone'); } });
  deliver(server, { type: 'app_mention', channel: 'C1', ts: '300.1', text: '<@UBOT> hi', user: 'U1' });
  assert.deepEqual(got, ['300.1']);
});
