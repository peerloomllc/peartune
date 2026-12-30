// Which of this machine's addresses a speaker can reach.
//
// A machine with Docker, a VPN or two network cards has several, and the first one is
// often not the one on the home network.

const dgram = require('dgram')
const os = require('os')

// Networks a speaker is never on, by the name the system gives them.
const VIRTUAL = /^(docker|br-|veth|virbr|vmnet|vboxnet|cni|podman|lxc|lxd|tailscale|zt|wg|tun|tap|utun|ppp|vEthernet|VirtualBox|VMware|Tailscale|ZeroTier|WireGuard|Hyper-V)/i

// 100.64.0.0/10 is what Tailscale and mobile providers hand out, 169.254.0.0/16 is what a
// card gives itself when it found no network.
function offLan (address) {
  const [a, b] = address.split('.').map(Number)
  return (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
}

// Every IPv4 address of this machine: [{ address, name, lan }]. `lan` is our guess that it
// is on the home network.
function addresses (nets = os.networkInterfaces()) {
  const out = []
  for (const [name, rows] of Object.entries(nets)) {
    for (const a of rows || []) {
      if (a.family !== 'IPv4' || a.internal) continue
      out.push({ address: a.address, name, lan: !VIRTUAL.test(name) && !offLan(a.address) })
    }
  }
  return out
}

// The address this machine uses towards the internet, which is the one on the home
// network unless a VPN takes all traffic. Connecting a UDP socket only looks up the
// route, it sends nothing.
function routeAddress () {
  return new Promise((resolve) => {
    const s = dgram.createSocket('udp4')
    const done = (address) => { try { s.close() } catch {} resolve(address) }
    s.once('error', () => done(null))
    s.connect(53, '192.0.2.1', () => done(s.address().address))
  })
}

// `chosen` is what the operator picked in the Speakers tab. It counts only while this
// machine still has it. Null when there is no address at all.
async function lanAddress ({ chosen = '', nets, route = routeAddress } = {}) {
  const all = addresses(nets)
  if (all.some(a => a.address === chosen)) return chosen
  const lan = all.filter(a => a.lan)
  const routed = lan.length > 1 ? await route() : null
  return (lan.find(a => a.address === routed) || lan[0] || all[0])?.address || null
}

module.exports = { addresses, lanAddress }
