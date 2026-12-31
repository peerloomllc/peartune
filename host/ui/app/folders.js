// Is folder `a` the same as `b`, or somewhere inside it? Windows writes \ and / alike and
// does not tell capitals apart.
const plain = (p) => (/^[a-z]:|\\/i.test(p) ? p.replace(/\\/g, '/').toLowerCase() : p).replace(/\/+$/, '')
export const inside = (a, b) => plain(a) === plain(b) || plain(a).startsWith(plain(b) + '/')
