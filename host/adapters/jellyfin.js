// Jellyfin / Emby source adapter.
//
// The third source, and the second SERVER one. Like Navidrome it already did the
// hard part - scanning, tags, artwork, album/artist grouping and transcoding - so
// this file is mostly mapping: Jellyfin's shapes into ours.
//
// It covers EMBY as well as Jellyfin. Jellyfin forked Emby ~2018, so the endpoints
// are the same; only the auth header naming drifted, and _authHeaders() sends both
// flavors so one code path serves both (see there). The server names itself via
// ProductName ("Jellyfin" vs "Emby Server"), so no separate source kind is needed.
//
// It satisfies the SAME interface as FolderAdapter and SubsonicAdapter, and the
// phone cannot tell which is behind the media API. That is the property that makes
// a new source a day of work instead of a milestone, and it is worth defending.
//
// AUTH: username + password, exchanged ONCE for an access token that does not
// expire until it is revoked. No cloud, no refresh loop, no third party - which is
// exactly the sentence that could not be written about Plex (DECISIONS 2026-07-14).
//
// The token is held in memory only. The PASSWORD is what we persist (source.json,
// 0600), because a token we cached and could not refresh would strand the library
// on the first restart after the operator logged us out somewhere else.

const crypto = require('crypto')
const { Readable } = require('stream')
const { trackId } = require('../../protocol/ids')
const { hasFfmpeg, spawnTranscode } = require('../transcode')
const { FULL_SORTS } = require('./sort')
const { parsePlain, fromTimedLines } = require('../lyrics')
const { makeGain } = require('../../protocol/gain')

const CLIENT = 'PearTune'
const VERSION = '0.1.0'
const FETCH_TIMEOUT_MS = 15000

async function fetchConnect (url, init = {}, ms = FETCH_TIMEOUT_MS) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), ms)
  try {
    return await fetch(url, { ...init, signal: ctl.signal })
  } finally {
    clearTimeout(timer)
  }
}

function safeSeg (v) {
  const s = String(v ?? '')
  if (!s || s === '.' || s === '..' || s.includes('/') || s.includes('\\')) return null
  return encodeURIComponent(s)
}

// Jellyfin's clock is 100-nanosecond ticks (a .NET TimeSpan), so a three-minute
// song is 1,800,000,000 of them. Divide by 10,000 for milliseconds.
const TICKS_PER_MS = 10000

// Lower-case extension without the dot, or null. Posix semantics on purpose: a Jellyfin on
// Windows reports `C:\\Music\\x.wma`, which has no '/' at all, so the whole string is the
// basename and the extension still comes off the end.
function extOf (p) {
  if (!p) return null
  const base = String(p).split('/').pop().split('\\').pop()
  const dot = base.lastIndexOf('.')
  return dot > 0 && dot < base.length - 1 ? base.slice(dot + 1).toLowerCase() : null
}

// The fields Jellyfin will not send unless asked. `MediaSources` is the load-bearing
// one: it carries the file SIZE, and the phone's loopback shim needs a content-length
// before it will let ExoPlayer seek. Without it the player can only play forward.
const TRACK_FIELDS = 'MediaSources,ParentId,ProductionYear,Path,DateCreated,Genres'
const ALBUM_FIELDS = 'ProductionYear,ChildCount,ParentId,DateCreated'

// Canonical sort key -> Jellyfin SortBy. The default (no sort) track order stays what
// it always was - by album-artist, album, then disc/track - so browsing is unchanged
// until the user picks a sort. Every key tie-breaks toward SortName so a year- or
// duration-sorted list is still stable and alphabetical within equal values.
const DEFAULT_TRACK_SORT = 'AlbumArtist,Album,ParentIndexNumber,IndexNumber,SortName'
const TRACK_SORT_BY = {
  title: 'SortName',
  artist: DEFAULT_TRACK_SORT,
  album: 'Album,ParentIndexNumber,IndexNumber,SortName',
  year: 'ProductionYear,PremiereDate,SortName',
  duration: 'Runtime,SortName'
}
const ALBUM_SORT_BY = {
  name: 'SortName',
  artist: 'AlbumArtist,SortName',
  year: 'ProductionYear,PremiereDate,SortName',
  added: 'DateCreated,SortName' // when the album was added to the Jellyfin library
}
const sortOrder = (order) => (order === 'desc' ? 'Descending' : 'Ascending')

class JellyfinAdapter {
  constructor ({ url, username, password, libraryId, log = () => {} }) {
    this.base = String(url || '').replace(/\/+$/, '')
    this.username = username
    this.password = password
    this.libraryId = libraryId
    this.kind = 'jellyfin'
    this.log = log

    this.token = null
    this.userId = null
    this.scannedAt = null
    this._counts = null

    // A STABLE device id. Jellyfin lists every device that has ever authenticated
    // in its dashboard, and a fresh uuid per connection would fill that list with
    // hundreds of ghost PearTunes. Derived from the library, so it survives a
    // restart and stays unique between two hosts pointed at one Jellyfin.
    this.deviceId = 'peartune-' + crypto.createHash('sha256')
      .update(String(libraryId || 'peartune'))
      .digest('hex')
      .slice(0, 16)

    // Our trackId -> Jellyfin's item id. Populated as we list and search; a track we
    // have never seen is looked up on demand (see _itemId).
    this.itemIds = new Map()
    this._authing = null
  }

  // ONE adapter, TWO servers. Jellyfin forked Emby, so the endpoints match almost
  // exactly - the difference is where the auth goes:
  //   - Jellyfin reads the client identity AND the token from `Authorization:
  //     MediaBrowser Client=..., Token="..."`.
  //   - Emby reads the identity from `X-Emby-Authorization` and the token from a
  //     separate `X-Emby-Token` header.
  // Rather than sniff the server and branch, we send BOTH on every request. Each
  // server reads the header it knows and ignores the other, so the same code path
  // serves Jellyfin and Emby. (The label still comes from ProductName - "Jellyfin"
  // vs "Emby Server" - see scan().)
  _identity () {
    return [
      `Client="${CLIENT}"`,
      'Device="PearTune host"',
      `DeviceId="${this.deviceId}"`,
      `Version="${VERSION}"`
    ]
  }

  _authHeaders () {
    const parts = this._identity()
    const h = {
      // Jellyfin: identity + token together. Token joins once we have one.
      authorization: 'MediaBrowser ' + (this.token ? [...parts, `Token="${this.token}"`] : parts).join(', '),
      // Emby: identity only here; the token rides in X-Emby-Token below.
      'x-emby-authorization': 'MediaBrowser ' + parts.join(', ')
    }
    if (this.token) h['x-emby-token'] = this.token
    return h
  }

  // One login, shared. A cold host answering a screen's worth of art requests would
  // otherwise fire twenty simultaneous logins at the Jellyfin and get twenty
  // sessions back.
  async _auth () {
    if (this.token) return this.token
    if (this._authing) return this._authing

    this._authing = (async () => {
      const res = await fetch(`${this.base}/Users/AuthenticateByName`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...this._authHeaders()
        },
        body: JSON.stringify({ Username: this.username, Pw: this.password }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
      })

      if (res.status === 401) throw new Error('jellyfin: wrong username or password')
      if (!res.ok) throw new Error(`jellyfin: login failed (HTTP ${res.status})`)

      const body = await res.json()
      if (!body.AccessToken || !body.User?.Id) throw new Error('jellyfin: login returned no token')

      this.token = body.AccessToken
      this.userId = body.User.Id
      this.log('jellyfin:authenticated', { user: body.User.Name })
      return this.token
    })().finally(() => { this._authing = null })

    return this._authing
  }

  _url (route, params = {}) {
    const qs = Object.entries(params)
      .filter(([, v]) => v !== undefined && v !== null && v !== '')
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join('&')
    return `${this.base}${route}${qs ? '?' + qs : ''}`
  }

  async _call (route, params) {
    await this._auth()
    const res = await fetch(this._url(route, params), {
      headers: { ...this._authHeaders(), accept: 'application/json' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    })

    // The token was revoked (the operator logged this device out in Jellyfin's own
    // dashboard). We hold the password, so we can simply log in again - ONCE. A
    // retry loop here would hammer a server that is telling us to go away.
    if (res.status === 401) {
      this.token = null
      await this._auth()
      const again = await fetch(this._url(route, params), {
        headers: { ...this._authHeaders(), accept: 'application/json' },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
      })
      if (!again.ok) throw new Error(`jellyfin ${route}: HTTP ${again.status}`)
      return again.json()
    }

    if (!res.ok) throw new Error(`jellyfin ${route}: HTTP ${res.status}`)
    return res.json()
  }

  // --- mapping --------------------------------------------------------------

  _track (item) {
    const id = trackId(this.libraryId, this.kind, item.Id)
    this.itemIds.set(id, item.Id)

    const media = item.MediaSources?.[0] || {}
    // The file's own path. Requested in TRACK_FIELDS since the adapter was written and never
    // mapped - it is where the real extension lives (below), and it lets the shim's fallbacks
    // (suffix from the path, a real mime) work for a Jellyfin track the way they do for a
    // folder one.
    const filePath = item.Path || media.Path || null

    return {
      id,
      title: item.Name || 'Unknown',
      artist: item.Artists?.[0] || item.AlbumArtist || null,
      album: item.Album || null,
      genre: item.Genres?.[0] || null, // Keep playing picks by it
      track: item.IndexNumber ?? null,
      disc: item.ParentIndexNumber ?? null,
      year: item.ProductionYear ?? null,
      durationMs: item.RunTimeTicks ? Math.round(item.RunTimeTicks / TICKS_PER_MS) : null,
      size: media.Size ?? 0,
      // When this track was added to the library (DateCreated, requested in TRACK_FIELDS), so the
      // merged blend can date-sort songs across hosts. The album projection has read the same
      // field since the adapter was written; tracks did not.
      addedAt: item.DateCreated ? (Date.parse(item.DateCreated) || null) : null,
      // The ALBUM carries the art, as it does everywhere else. A track with no album
      // (a stray single) falls back to its own image, which Jellyfin will happily
      // serve from the embedded tag.
      coverId: item.AlbumId || (item.ImageTags?.Primary ? item.Id : null),
      path: filePath,
      // THE EXTENSION, NOT THE CONTAINER. The quality policy's unplayable list keys on the
      // file suffix (a .wma must transcode whatever the setting says, Android cannot decode
      // it), and until 2026-08-29 this reported Jellyfin's CONTAINER name - `asf` for a WMA -
      // which that list has never contained. So a Jellyfin .wma was direct-played as raw ASF
      // and sat silent, while the same file through a Folder source (which reports `wma`)
      // played. Tim, 2026-08-29. Container stays as the fallback for an item with no path.
      suffix: extOf(filePath) || media.Container || item.Container || null,
      // Volume levelling (proposal 2026-09-21). Jellyfin computes NormalizationGain
      // itself - a dB figure per track, and per album on the LUFS field newer servers
      // send. An older server has neither and the track goes out with no gain at all.
      ...(gainOf(item) ? { gain: gainOf(item) } : {})
    }
  }

  _album (item) {
    return {
      id: item.Id,
      name: item.Name || 'Unknown Album',
      artist: item.AlbumArtist || item.AlbumArtists?.[0]?.Name || null,
      year: item.ProductionYear ?? null,
      songCount: item.ChildCount ?? null,
      // DateCreated = when the album was added to the library (needs the field in ALBUM_FIELDS), a
      // real timestamp the merged shelf can date-sort against other hosts.
      addedAt: item.DateCreated ? (Date.parse(item.DateCreated) || null) : null,
      coverId: item.Id
    }
  }

  _artist (item) {
    return {
      id: item.Id,
      name: item.Name || 'Unknown Artist',
      // Jellyfin does not carry an album count on an artist row without a second
      // query per artist, and the app only shows the label when it is > 0. A number
      // we would have to fetch a hundred times to render once is not worth it.
      albumCount: null,
      coverId: item.ImageTags?.Primary ? item.Id : null
    }
  }

  _genre (item) {
    return {
      id: item.Id,
      name: item.Name || 'Unknown Genre',
      // Same as artists: no album count without a per-genre query. Most genres carry
      // no image, so the grid falls back to a placeholder.
      albumCount: null,
      coverId: item.ImageTags?.Primary ? item.Id : null
    }
  }

  // --- the interface --------------------------------------------------------

  async ping () {
    await this._auth()
    return true
  }

  async scan () {
    // Jellyfin already scanned. We confirm we can talk to it and cache the count -
    // failing loudly HERE, at boot or at Save, rather than on a user's first tap.
    await this._auth()

    // The server NAMES ITSELF via System/Info/Public (no auth needed). Jellyfin returns
    // ProductName "Jellyfin Server". Emby - measured against a real 4.9 box - returns NO
    // ProductName at all (its ServerName is an operator-set string, often a container
    // id, not the product). So for THIS kind, which is only ever Jellyfin or Emby, a
    // reachable server with no ProductName is Emby. That is the only signal we get.
    const info = await fetch(`${this.base}/System/Info/Public`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
      .then(r => r.ok ? r.json() : null)
      .catch(() => null)
    this._serverName = this._nameFromInfo(info)

    const body = await this._call('/Items', {
      userId: this.userId,
      IncludeItemTypes: 'Audio',
      Recursive: true,
      Limit: 0 // we want the count, not the library
    })
    this._counts = body.TotalRecordCount ?? 0

    // Album + artist totals for the dashboard, via the same Limit:0/TotalRecordCount
    // trick (no library fetched). Best-effort - a hiccup here leaves the total null
    // (shown as 0) rather than failing the scan.
    const albums = await this._call('/Items', {
      userId: this.userId, IncludeItemTypes: 'MusicAlbum', Recursive: true, Limit: 0
    }).catch(() => null)
    this._albums = albums?.TotalRecordCount ?? null
    const artists = await this._call('/Artists/AlbumArtists', {
      userId: this.userId, Recursive: true, Limit: 0
    }).catch(() => null)
    this._artists = artists?.TotalRecordCount ?? null

    this.scannedAt = Date.now()
    return this._counts
  }

  // Jellyfin advertises ProductName ("Jellyfin Server"); Emby does not. A reachable
  // MediaBrowser server (this kind is only ever one of the two) with no ProductName is
  // therefore Emby. Null only when we could not reach it at all - then stats() falls
  // back to the kind's primary label.
  _nameFromInfo (info) {
    if (!info) return null
    return info.ProductName || 'Emby'
  }

  async probe () {
    return { tracks: await this.scan() }
  }

  async stats () {
    return {
      source: this.kind,
      sourceName: this._serverName || 'Jellyfin',
      root: this.base,
      tracks: this._counts ?? 0,
      albums: this._albums ?? 0,
      artists: this._artists ?? 0,
      // Jellyfin sorts server-side (SortBy + SortOrder) across every field we expose.
      sorts: FULL_SORTS,
      scannedAt: this.scannedAt
    }
  }

  async list ({ type = 'albums', limit = 100, cursor = 0, sort, order } = {}) {
    if (!this.userId) await this._auth()
    const offset = Number(cursor) || 0
    const more = (items, total) => (offset + items.length < total ? offset + items.length : null)

    if (type === 'artists') {
      // AlbumArtists, not Artists: the second includes every featured performer, so
      // an artist grid built on it is mostly people who appear on one track of
      // somebody else's record. Navidrome has the same disease and we sort around
      // it there; here we can just ask the right question.
      const body = await this._call('/Artists/AlbumArtists', {
        userId: this.userId,
        Recursive: true,
        SortBy: 'SortName',
        SortOrder: sortOrder(order)
      })
      return { type, items: (body.Items || []).map(i => this._artist(i)), nextCursor: null }
    }

    if (type === 'genres') {
      // MusicGenres, the music-scoped genre list. One shot, alphabetical, like artists.
      const body = await this._call('/MusicGenres', {
        userId: this.userId,
        Recursive: true,
        SortBy: 'SortName',
        SortOrder: sortOrder(order)
      })
      return { type, items: (body.Items || []).map(i => this._genre(i)), nextCursor: null }
    }

    if (type === 'albums') {
      const body = await this._call('/Items', {
        userId: this.userId,
        IncludeItemTypes: 'MusicAlbum',
        Recursive: true,
        SortBy: ALBUM_SORT_BY[sort] || 'SortName',
        SortOrder: sortOrder(order),
        Fields: ALBUM_FIELDS,
        StartIndex: offset,
        Limit: limit
      })
      const items = (body.Items || []).map(i => this._album(i))
      return { type, items, nextCursor: more(items, body.TotalRecordCount ?? 0) }
    }

    if (type === 'tracks') {
      const body = await this._call('/Items', {
        userId: this.userId,
        IncludeItemTypes: 'Audio',
        Recursive: true,
        SortBy: TRACK_SORT_BY[sort] || DEFAULT_TRACK_SORT,
        SortOrder: sortOrder(order),
        Fields: TRACK_FIELDS,
        StartIndex: offset,
        Limit: limit
      })
      const items = (body.Items || []).map(i => this._track(i))
      return { type, items, nextCursor: more(items, body.TotalRecordCount ?? 0) }
    }

    if (type === 'playlists') {
      const body = await this._call('/Items', {
        userId: this.userId,
        IncludeItemTypes: 'Playlist',
        Recursive: true,
        SortBy: 'SortName'
      })
      return {
        type,
        items: (body.Items || []).map(p => ({ id: p.Id, name: p.Name, songCount: p.ChildCount ?? null })),
        nextCursor: null
      }
    }

    return { type, items: [], nextCursor: null }
  }

  // NULL for an unknown id, never a throw - the adapter contract the folder adapter
  // set, and what the app renders as "not in this library any more". The primary item
  // fetches below already answer null, but the companion /Items calls can 400/404 on a
  // stale id and take the whole get down. Stale ids are a NORMAL event: every id a
  // phone holds goes stale when the operator swaps the music source (2026-08-17).
  async get (params) {
    try {
      return await this._get(params)
    } catch (e) {
      if (/HTTP (400|404)\b/.test(String(e?.message))) return null
      throw e
    }
  }

  async _get ({ id, type = 'track' } = {}) {
    if (!this.userId) await this._auth()
    if (type === 'album') {
      const seg = safeSeg(id)
      if (!seg) return null
      const [album, songs] = await Promise.all([
        this._call(`/Users/${this.userId}/Items/${seg}`).catch(() => null),
        this._call('/Items', {
          userId: this.userId,
          ParentId: id,
          IncludeItemTypes: 'Audio',
          SortBy: 'ParentIndexNumber,IndexNumber,SortName',
          SortOrder: 'Ascending',
          Fields: TRACK_FIELDS
        })
      ])
      if (!album) return null
      return { ...this._album(album), tracks: (songs.Items || []).map(i => this._track(i)) }
    }

    if (type === 'artist') {
      const seg = safeSeg(id)
      if (!seg) return null
      const [artist, albums] = await Promise.all([
        this._call(`/Users/${this.userId}/Items/${seg}`).catch(() => null),
        this._call('/Items', {
          userId: this.userId,
          IncludeItemTypes: 'MusicAlbum',
          Recursive: true,
          // ALBUM artist, so the artist page is the records they MADE, not every
          // record they appear on. AlbumArtistIds is the difference.
          AlbumArtistIds: id,
          SortBy: 'ProductionYear,SortName',
          SortOrder: 'Ascending',
          Fields: ALBUM_FIELDS
        })
      ])
      if (!artist) return null

      const out = {
        ...this._artist(artist),
        albums: (albums.Items || []).map(a => this._album(a)),
        tracks: []
      }

      // An artist with no albums of their own still has songs - the same
      // featured-on case that bites us on Navidrome. Fall back to their tracks so
      // the page is not a dead end and "Add to queue" has something to add.
      if (!out.albums.length) {
        const songs = await this._call('/Items', {
          userId: this.userId,
          IncludeItemTypes: 'Audio',
          Recursive: true,
          ArtistIds: id,
          SortBy: 'Album,ParentIndexNumber,IndexNumber',
          Fields: TRACK_FIELDS,
          Limit: 200
        }).catch(() => null)
        out.tracks = (songs?.Items || []).map(i => this._track(i))
      }

      return out
    }

    if (type === 'genre') {
      const seg = safeSeg(id)
      if (!seg) return null
      // A genre IS its albums (GenreIds filters by the genre item's id). If the genre
      // only tags loose tracks (no album carries it), fall back to those songs so the
      // page is not a dead end - the same shape as the artist fallback above.
      const [genre, albums] = await Promise.all([
        this._call(`/Users/${this.userId}/Items/${seg}`).catch(() => null),
        this._call('/Items', {
          userId: this.userId,
          IncludeItemTypes: 'MusicAlbum',
          Recursive: true,
          GenreIds: id,
          SortBy: 'AlbumArtist,SortName',
          SortOrder: 'Ascending',
          Fields: ALBUM_FIELDS
        })
      ])
      const out = {
        ...(genre ? this._genre(genre) : { id, name: id, coverId: null }),
        albums: (albums?.Items || []).map(a => this._album(a)),
        tracks: []
      }
      if (!out.albums.length) {
        const songs = await this._call('/Items', {
          userId: this.userId,
          IncludeItemTypes: 'Audio',
          Recursive: true,
          GenreIds: id,
          SortBy: 'Album,ParentIndexNumber,IndexNumber',
          Fields: TRACK_FIELDS,
          Limit: 200
        }).catch(() => null)
        out.tracks = (songs?.Items || []).map(i => this._track(i))
      }
      return out
    }

    // A server-owned playlist, resolved to its ordered tracks. Read-only, shown
    // alongside our host-stored playlists (DECISIONS: we do not write back). The
    // /Playlists/{id}/Items endpoint returns entries in playlist order, which is the
    // whole point of using it over a plain /Items?ParentId query.
    if (type === 'playlist') {
      const seg = safeSeg(id)
      if (!seg) return null
      const [pl, songs] = await Promise.all([
        this._call(`/Users/${this.userId}/Items/${seg}`).catch(() => null),
        this._call(`/Playlists/${seg}/Items`, { userId: this.userId, Fields: TRACK_FIELDS }).catch(() => null)
      ])
      if (!pl && !songs) return null
      return {
        id,
        name: pl?.Name || 'Playlist',
        coverId: pl?.ImageTags?.Primary ? id : null,
        tracks: (songs?.Items || []).map(i => this._track(i))
      }
    }

    const itemId = await this._itemId(id)
    if (!itemId) return null
    const item = await this._call(`/Users/${this.userId}/Items/${itemId}`, { Fields: TRACK_FIELDS })
    return item ? this._track(item) : null
  }

  // Our trackId is a hash, so it cannot be inverted. After a host restart the map is
  // empty and the shim will still ask for a track by our id (a paused queue on a
  // phone outlives the host). Walk the songs once to rebuild it.
  //
  // Same shape as the Navidrome adapter's _songId, and the same tradeoff: this is
  // slow exactly once, and never again for that track.
  async _itemId (ourId) {
    const known = this.itemIds.get(ourId)
    if (known) return known
    if (!this.userId) await this._auth()

    let offset = 0
    for (;;) {
      const body = await this._call('/Items', {
        userId: this.userId,
        IncludeItemTypes: 'Audio',
        Recursive: true,
        SortBy: 'SortName',
        StartIndex: offset,
        Limit: 500
      })
      const items = body.Items || []
      if (!items.length) return null

      for (const item of items) {
        const mapped = trackId(this.libraryId, this.kind, item.Id)
        this.itemIds.set(mapped, item.Id)
        if (mapped === ourId) return item.Id
      }

      offset += items.length
      if (offset >= (body.TotalRecordCount ?? 0)) return null
    }
  }

  async search ({ q = '', limit = 50 } = {}) {
    if (!q) return { artists: [], albums: [], tracks: [] }
    if (!this.userId) await this._auth()

    // ONE call for all three kinds. /Search/Hints is the other option and it is
    // worse for us: it answers a flattened "hint" shape with no MediaSources, so
    // every track it returned would need a second fetch to become playable.
    const body = await this._call('/Items', {
      userId: this.userId,
      searchTerm: q,
      IncludeItemTypes: 'MusicArtist,MusicAlbum,Audio',
      Recursive: true,
      Fields: TRACK_FIELDS,
      Limit: limit * 3
    })

    const items = body.Items || []
    return {
      artists: items.filter(i => i.Type === 'MusicArtist').slice(0, limit).map(i => this._artist(i)),
      albums: items.filter(i => i.Type === 'MusicAlbum').slice(0, limit).map(i => this._album(i)),
      tracks: items.filter(i => i.Type === 'Audio').slice(0, limit).map(i => this._track(i))
    }
  }

  async art ({ coverId, size } = {}) {
    const seg = safeSeg(coverId)
    if (!seg) return null
    await this._auth()

    // maxWidth, not fillWidth: fill CROPS to the box, and cropping somebody's album
    // art to fit a square tile is a thing to do to a photo, not to a record sleeve.
    const url = this._url(`/Items/${seg}/Images/Primary`, {
      maxWidth: size || undefined,
      quality: 90
    })

    const res = await fetchConnect(url, { headers: this._authHeaders() })
    // 404 is the normal answer for an album with no artwork. Not an error - the app
    // draws its own placeholder.
    if (!res.ok) return null
    return res.body
  }

  // Range support: for DIRECT PLAY we pass the HTTP Range straight through, so
  // seeking works exactly as it does with the folder adapter.
  //
  // For a TRANSCODED stream there are no stable byte offsets to seek to - the bytes
  // do not exist until Jellyfin makes them - so a range request while transcoding is
  // best-effort. Same known v1 limitation as Navidrome.
  // Lyrics (proposal 2026-09-21). Jellyfin serves them per item; `Start` is in TICKS,
  // the same 100ns unit as every other duration it sends. A 404 here is the ordinary
  // answer for a song with no words, so it is not an error.
  async lyrics ({ trackId: id } = {}) {
    const itemId = await this._itemId(id)
    if (!itemId) return null

    const body = await this._call(`/Audio/${itemId}/Lyrics`).catch(() => null)
    const rows = Array.isArray(body?.Lyrics) ? body.Lyrics : []
    if (!rows.length) return null

    // Jellyfin drops Start entirely for an unsynced file rather than sending nulls.
    const timed = rows.some(l => l.Start != null)
    if (!timed) return parsePlain(rows.map(l => l.Text ?? '').join('\n'))
    return fromTimedLines(rows.map(l => ({ t: Number(l.Start) / TICKS_PER_MS, text: l.Text ?? '' })))
  }

  async stream ({ trackId: id, offset = 0, length, format, bitrate, timeOffsetMs } = {}) {
    const itemId = await this._itemId(id)
    if (!itemId) return null
    if (!this.token || !this.userId) await this._auth()

    const transcoding = !!(format || bitrate)

    // EVERY transcode the host can do locally, it does locally, same as the Subsonic
    // adapter: fetch the original (static=true), decode here. Mid-song starts have to
    // (proposal 2026-08-16 slice 4); start-of-song joined 2026-08-17 because each
    // /universal call spawns a fresh Jellyfin ffmpeg job that runs to COMPLETION even
    // when the listener is long gone (13 jobs in a minute for 3 tracks, observed),
    // while spawnTranscode kills ffmpeg the moment the reader closes. No ffmpeg ->
    // upstream transcode from the start, as before.
    if (transcoding && await hasFfmpeg()) {
      const raw = await fetchConnect(this._url(`/Audio/${itemId}/stream`, { static: true }), { headers: this._authHeaders() })
      if (raw && raw.ok && raw.body) {
        const out = spawnTranscode(Readable.fromWeb(raw.body), { format, bitrate, timeOffsetMs })
        if (out) return out
      }
      // fall through: upstream transcode from the start beats silence
    }

    const url = transcoding
      ? this._url(`/Audio/${itemId}/universal`, {
          userId: this.userId,
          deviceId: this.deviceId,
          audioCodec: format || 'mp3',
          maxStreamingBitrate: bitrate ? Number(bitrate) * 1000 : undefined,
          container: format || 'mp3',
          transcodingContainer: format || 'mp3',
          transcodingProtocol: 'http'
        })
      // static=true is the whole ballgame: without it Jellyfin decides for itself
      // whether to transcode, and the default path stops being exact original bytes.
      : this._url(`/Audio/${itemId}/stream`, { static: true })

    const headers = this._authHeaders()
    if (offset > 0 || length) {
      const end = length ? offset + Number(length) - 1 : ''
      headers.range = `bytes=${offset}-${end}`
    }

    const res = await fetchConnect(url, { headers })
    if (!res.ok && res.status !== 206) return null
    return res.body
  }
}

// Jellyfin's own loudness figures. NormalizationGain is already the dB to apply;
// AlbumNormalizationGain arrived alongside it for album mode. Neither carries a peak,
// so the +6 dB clamp in host/gain.js is the only clipping protection here.
function gainOf (item) {
  if (!item) return null
  return makeGain({
    trackDb: item.NormalizationGain,
    albumDb: item.AlbumNormalizationGain
  })
}

module.exports = { JellyfinAdapter }
