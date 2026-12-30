'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')

const { addresses, lanAddress } = require('../host/lan-address')

const v4 = (address, internal = false) => ({ address, family: 'IPv4', internal })
const noRoute = async () => null

test('Docker, VPN and self-assigned addresses are not taken for the home network', () => {
  const nets = {
    lo: [v4('127.0.0.1', true)],
    docker0: [v4('172.17.0.1')],
    'br-1a2b3c': [v4('172.18.0.1')],
    tailscale0: [v4('100.101.1.1')],
    Unknown: [v4('100.101.1.2')],
    'vEthernet (WSL)': [v4('172.30.0.1')],
    eth1: [v4('169.254.3.4')],
    eth0: [{ address: 'fe80::1', family: 'IPv6', internal: false }, v4('192.168.1.20')]
  }
  assert.deepEqual(addresses(nets).filter(a => a.lan).map(a => a.address), ['192.168.1.20'])
  assert.equal(addresses(nets).length, 7, 'every address can still be chosen by hand')
})

test('the home address wins although Docker is listed first', async () => {
  const nets = { docker0: [v4('172.17.0.1')], eth0: [v4('192.168.1.20')] }
  assert.equal(await lanAddress({ nets, route: noRoute }), '192.168.1.20')
})

test('with two network cards, the one that carries the traffic is used', async () => {
  const nets = { eth0: [v4('10.0.0.5')], eth1: [v4('192.168.1.20')] }
  assert.equal(await lanAddress({ nets, route: async () => '192.168.1.20' }), '192.168.1.20')
  assert.equal(await lanAddress({ nets, route: async () => '100.101.1.1' }), '10.0.0.5', 'a VPN that takes all traffic is no answer')
})

test('the chosen address wins while this machine still has it', async () => {
  const nets = { eth0: [v4('10.0.0.5')], docker0: [v4('172.17.0.1')] }
  assert.equal(await lanAddress({ chosen: '172.17.0.1', nets, route: noRoute }), '172.17.0.1')
  assert.equal(await lanAddress({ chosen: '192.168.9.9', nets, route: noRoute }), '10.0.0.5')
})

test('a machine with only a virtual address gets that one, and none at all gets null', async () => {
  assert.equal(await lanAddress({ nets: { docker0: [v4('172.17.0.1')] }, route: noRoute }), '172.17.0.1')
  assert.equal(await lanAddress({ nets: { lo: [v4('127.0.0.1', true)] }, route: noRoute }), null)
})
