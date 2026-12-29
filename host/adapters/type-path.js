// What a phone gets as a track's `path`: the file ending and nothing else.
//
// Folder names stay on the server (SECURITY.md). Phones up to 1.1.16 read the file type
// from the end of `path`, so it is still sent, as `track.flac`. Newer phones use `suffix`.
function typePath (suffix) {
  return suffix ? `track.${suffix}` : null
}

module.exports = { typePath }
