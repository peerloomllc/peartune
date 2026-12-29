// How many streams the host serves at once.
//
// A phone needs two or three (the song, the next one, a download). At its limit the
// device's oldest stream ends, because that is the one a phone has most likely stopped
// reading. At the total limit a new stream is refused, so nobody loses the song they
// are listening to.

const { Readable } = require('stream')

const PER_DEVICE = 6
const TOTAL = 40

class StreamLimit {
  constructor ({ perDevice = PER_DEVICE, total = TOTAL, log = () => {} } = {}) {
    this.perDevice = perDevice
    this.total = total
    this.log = log
    this.open = 0
    this._devices = new Map() // deviceKey -> Set of slots, oldest first
  }

  // `start` opens the source. Resolves its stream (null when there is none), or false
  // when the host is full. The slot is taken before the source opens, so many requests
  // at once cannot get past the limit.
  async run (deviceKey, start) {
    const mine = this._devices.get(deviceKey) || new Set()
    if (mine.size >= this.perDevice) {
      const oldest = mine.values().next().value
      this._release(deviceKey, oldest)
      oldest.ended = true
      oldest.stream?.destroy()
      this.log('stream:device-limit', { limit: this.perDevice })
    } else if (this.open >= this.total) {
      this.log('stream:total-limit', { limit: this.total })
      return false
    }

    const slot = { stream: null, ended: false }
    mine.add(slot)
    this._devices.set(deviceKey, mine)
    this.open++

    let stream = null
    try {
      stream = await start()
    } finally {
      if (!stream) this._release(deviceKey, slot)
    }
    if (!stream) return null

    // The Subsonic, Jellyfin and Audiobookshelf adapters hand back fetch()'s web stream,
    // which has no close event and no destroy().
    slot.stream = typeof stream.pipe === 'function' ? stream : Readable.fromWeb(stream)
    slot.stream.once('close', () => this._release(deviceKey, slot))
    if (slot.ended) slot.stream.destroy()
    return slot.stream
  }

  _release (deviceKey, slot) {
    const mine = this._devices.get(deviceKey)
    if (!mine || !mine.delete(slot)) return
    this.open--
    if (!mine.size) this._devices.delete(deviceKey)
  }
}

module.exports = { StreamLimit, PER_DEVICE, TOTAL }
