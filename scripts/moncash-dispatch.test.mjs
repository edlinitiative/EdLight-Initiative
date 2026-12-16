// Run with `npm test` (node --test; Node 23+ strips the TypeScript types).
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { appForOrderId, RETURN_URLS, ALERT_URLS } from '../lib/moncash-dispatch.ts'

test('numeric and unknown orderIds stay with Tikèm', () => {
  assert.equal(appForOrderId('412070002671'), 'tikem')
  assert.equal(appForOrderId(null), 'tikem')
  assert.equal(appForOrderId(''), 'tikem')
})

test('dashed and prefixed orderIds go to code', () => {
  assert.equal(appForOrderId('abcd1234-efgh5678-1699999999999'), 'code')
  assert.equal(appForOrderId('sub-abc123'), 'code')
  assert.equal(appForOrderId('nat-abc123'), 'code')
})

test('caona- orderIds go to Caona, and only those', () => {
  assert.equal(appForOrderId('caona-8f3a21'), 'caona')
  assert.equal(appForOrderId('CAONA-8f3a21'), 'caona')
  assert.equal(appForOrderId('xcaona-8f3a21'), 'code')
  assert.equal(appForOrderId('caona8f3a21'), 'code')
})

test('Caona returns land on its wallet page and keep the marker param', () => {
  const dest = new URL(RETURN_URLS.caona)
  assert.equal(dest.origin, 'https://www.caona.online')
  assert.equal(dest.pathname, '/portefeuille')
  // The payment-success route copies MonCash params onto the URL with
  // searchParams.set, which must not drop Caona's own marker.
  dest.searchParams.set('transactionId', 't1')
  dest.searchParams.set('orderId', 'caona-1')
  assert.equal(dest.searchParams.get('moncash'), 'retour')
})

test('Caona gets no alert forward by default', () => {
  assert.equal(ALERT_URLS.caona, '')
})

test('an unresolved return with a code origin cookie goes to code', async () => {
  const { targetFor } = await import('../lib/moncash-dispatch.ts')
  assert.equal(targetFor(null, 'code:/submit/sql-intermediate'), 'code')
  assert.equal(targetFor(null, undefined), 'tikem')
  assert.equal(targetFor(null, 'code://evil.example'), 'tikem')
  assert.equal(targetFor('412070002671', 'code:/pathways'), 'tikem')
  assert.equal(targetFor('caona-1', 'code:/pathways'), 'caona')
})
