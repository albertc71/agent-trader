import test from 'node:test';
import assert from 'node:assert/strict';
import { assertGatewayEndpoint } from './endpoint.ts';
import { createGatewayConnection } from './connection.ts';
import type { IbApiLike } from './stoqey-gateway.ts';

// Source: the AGT-260 brief: loopback only; paper ports 4002 and 7497; live ports 4001 and 7496 only for an armed live engine.
const LOOPBACK = ['127.0.0.1', 'localhost', '::1'];

test('a paper engine reaches only the paper ports on this computer', () => {
  for (const host of LOOPBACK) for (const port of [4002, 7497]) assert.doesNotThrow(() => assertGatewayEndpoint(host, port, { mode: 'paper' }));
  for (const port of [4001, 7496, 4003, 0, 80]) assert.throws(() => assertGatewayEndpoint('127.0.0.1', port, { mode: 'paper' }), /not a paper port/);
});

test('live ports open only to an armed live engine', () => {
  for (const port of [4001, 7496]) {
    assert.doesNotThrow(() => assertGatewayEndpoint('127.0.0.1', port, { mode: 'live', armed: true }));
    assert.throws(() => assertGatewayEndpoint('127.0.0.1', port, { mode: 'live', armed: false }), /armed live engine/);
  }
  for (const port of [4002, 7497]) assert.throws(() => assertGatewayEndpoint('127.0.0.1', port, { mode: 'live', armed: true }), /not a live port/);
});

test('no other host is reached, however it is written', () => {
  for (const host of ['192.168.1.5', '127.0.0.2', '0.0.0.0', 'example.com', '10.0.0.1', '::ffff:127.0.0.1', '']) {
    assert.throws(() => assertGatewayEndpoint(host, 4002, { mode: 'paper' }), /on this computer/);
    assert.throws(() => assertGatewayEndpoint(host, 4001, { mode: 'live', armed: true }), /on this computer/);
  }
});

class NeverBuilt implements IbApiLike {
  static built = 0;
  constructor() { NeverBuilt.built += 1; }
  on() { return this; }
  connect() {} disconnect() {}
  reqManagedAccts() {} reqAccountSummary() {} cancelAccountSummary() {} reqAccountUpdates() {} reqPositions() {} cancelPositions() {} reqAllOpenOrders() {} reqCompletedOrders() {} reqExecutions() {} reqContractDetails() {} reqMarketRule() {} reqMktData() {} cancelMktData() {} reqHistoricalData() {} cancelHistoricalData() {} placeOrder() {} cancelOrder() {}
}
const base = { clientId: 3, account: 'DU1234567' };

test('the connection factory refuses a bad endpoint before an SDK object exists', () => {
  const before = NeverBuilt.built;
  assert.throws(() => createGatewayConnection(NeverBuilt, { ...base, port: 4001, mode: { mode: 'paper' } }), /not a paper port/);
  assert.throws(() => createGatewayConnection(NeverBuilt, { ...base, host: '10.0.0.9', port: 4002, mode: { mode: 'paper' } }), /on this computer/);
  assert.throws(() => createGatewayConnection(NeverBuilt, { ...base, port: 4001, mode: { mode: 'live', armed: false } }), /armed live engine/);
  assert.equal(NeverBuilt.built, before);
});

test('the stand-in port seam never opens an IBKR port and never serves a live engine', () => {
  for (const port of [4001, 4002, 7496, 7497, 0, 70000, 1.5]) assert.throws(() => createGatewayConnection(NeverBuilt, { ...base, port, mode: { mode: 'paper' }, standInPort: true }), /stand-in port must not/);
  assert.throws(() => createGatewayConnection(NeverBuilt, { ...base, port: 51234, mode: { mode: 'live', armed: true }, standInPort: true }), /paper engine only/);
  assert.throws(() => createGatewayConnection(NeverBuilt, { ...base, host: '10.0.0.9', port: 51234, mode: { mode: 'paper' }, standInPort: true }), /on this computer/);
  assert.doesNotThrow(() => createGatewayConnection(NeverBuilt, { ...base, port: 51234, mode: { mode: 'paper' }, standInPort: true }));
});

test('an armed live engine is refused for now: the live engine is a later part', () => {
  assert.throws(() => createGatewayConnection(NeverBuilt, { ...base, port: 4001, mode: { mode: 'live', armed: true } }), /live engine is not built yet/);
});
