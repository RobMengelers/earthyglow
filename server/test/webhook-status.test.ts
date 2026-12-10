import assert from 'node:assert/strict'
import test from 'node:test'
import { nextOrderStatus } from '../src/routes/webhooks.js'

test('a refunded order stays refunded when Mollie still reports the payment as paid', () => {
  assert.equal(nextOrderStatus('refunded', { status: 'paid' }), 'refunded')
  assert.equal(nextOrderStatus('refunded', { status: 'paid', fullyRefunded: true }), 'refunded')
})

test('a paid order refunded in full at Mollie becomes refunded', () => {
  assert.equal(nextOrderStatus('paid', { status: 'paid', fullyRefunded: true }), 'refunded')
})

test('a partly refunded payment keeps the order paid', () => {
  assert.equal(nextOrderStatus('paid', { status: 'paid', fullyRefunded: false }), 'paid')
})

test('ordinary payment updates still follow Mollie', () => {
  assert.equal(nextOrderStatus('pending', { status: 'paid' }), 'paid')
  assert.equal(nextOrderStatus('pending', { status: 'expired' }), 'expired')
  assert.equal(nextOrderStatus('pending', { status: 'open' }), 'pending')
  assert.equal(nextOrderStatus('pending', { status: 'something-new' }), 'pending')
})
