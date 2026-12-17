import assert from 'node:assert/strict';
import { Socket as Datagram } from 'node:dgram';
import { Server, Socket } from 'node:net';
import { after, afterEach, before, mock } from 'node:test';

export function guardNetwork() {
  const attempts = [];
  const fetches = [];
  const blocked = (operation) => {
    attempts.push(operation);
    throw new Error(`Network forbidden in unit tests: ${operation}`);
  };
  before(() => {
    mock.method(Socket.prototype, 'connect', () => blocked('socket.connect'));
    mock.method(Server.prototype, 'listen', () => blocked('server.listen'));
    for (const method of ['bind', 'connect', 'send']) {
      mock.method(Datagram.prototype, method, () => blocked(`dgram.${method}`));
    }
    mock.method(globalThis, 'fetch', async (url, options) => {
      if (!fetches.length || fetches[0][0] !== url) blocked('unexpected fetch');
      const [, respond] = fetches.shift();
      return respond(options);
    });
  });
  afterEach(() => {
    // A handler must not hide an unexpected attempt by catching the guard's error.
    assert.deepEqual({ blocked: attempts.splice(0), unusedFetchStubs: fetches.splice(0).map(([url]) => url) }, {
      blocked: [], unusedFetchStubs: [],
    });
  });
  after(() => mock.restoreAll());
  return (...steps) => fetches.push(...steps);
}
