(function () {
'use strict';
var UA = 'BitChord-ArchiveFLAC/2.0';
var VERSIONS = ['live', 'remix', 'acoustic', 'demo', 'instrumental', 'karaoke', 'cover'];
var probeCache = {};

async function request(url, headers) {
  var h = { 'User-Agent': UA };
  for (var k in headers || {}) h[k] = headers[k];
  var opts = { headers: h };
  if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) opts.signal = AbortSignal.timeout(8000);
  var res = await fetch(url, opts);
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res;
}
async function getJson(url) { return (await request(url)).json(); }

function first(v) { return String((Array.isArray(v) ? v[0] : v) || ''); }

function norm(s) {
  s = String(s || '').toLowerCase();
  try { s = s.normalize('NFD').replace(/[\u0300-\u036f]/g, ''); } catch (_) {}
  return s.replace(/&/g, ' and ')
    .replace(/[\(\[]?\b(feat|ft)\b\.?[^\)\]]*[\)\]]?/g, ' ')
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
}
function words(s) { var n = norm(s); return n ? n.split(' ') : []; }
function baseTitle(s) {
  return norm(String(s).replace(/[\(\[][^\)\]]*(remaster|version|mix|live|demo|acoustic)[^\)\]]*[\)\]]/gi, ' '));
}

function versionsOf(title, album, identifier, collection) {
  var found = {};
  var t = String(title), a = album + ' ' + identifier;
  if (/[\(\[][^\)\]]*\blive\b|\s-\s*live\b|\blive (at|in|from)\b/i.test(t) ||
      /\blive\b|concert|(19|20)\d\d[-.]\d\d[-.]\d\d/i.test(a) ||
      /etree/i.test(String(collection))) found.live = true;
  VERSIONS.slice(1).forEach(function (v) {
    if (new RegExp('[\\(\\[\\-][^\\)\\]]*\\b' + v + '\\b', 'i').test(t)) found[v] = true;
  });
  return found;
}

// Every title word must be in the query, and every query word must be in title or artist.
function matches(query, title, artist, versions) {
  var q = words(query);
  var wanted = VERSIONS.filter(function (v) { return q.indexOf(v) >= 0; });
  for (var i = 0; i < VERSIONS.length; i++) {
    var v = VERSIONS[i];
    if (versions[v] && wanted.indexOf(v) < 0) return false;
    if (!versions[v] && wanted.indexOf(v) >= 0 && words(title).indexOf(v) < 0) return false;
  }
  var t = baseTitle(title).split(' ').filter(Boolean);
  if (!t.length || !t.every(function (w) { return q.indexOf(w) >= 0; })) return false;
  var known = words(title).concat(words(artist), wanted);
  return q.every(function (w) { return known.indexOf(w) >= 0; });
}

function seconds(v) {
  return Math.round(String(v || '0').split(':').reduce(function (n, p) { return n * 60 + (parseFloat(p) || 0); }, 0));
}
function fileUrl(identifier, name) {
  return 'https://archive.org/download/' + encodeURIComponent(identifier) + '/' +
    String(name).split('/').map(encodeURIComponent).join('/');
}

// Reads bit depth and sample rate from the FLAC STREAMINFO header.
async function probe(url) {
  if (probeCache[url]) return probeCache[url];
  try {
    var res = await request(url, { Range: 'bytes=0-41' });
    if (res.status !== 206) return null;
    var b = new Uint8Array(await res.arrayBuffer());
    if (b.length < 22 || b[0] !== 0x66 || b[1] !== 0x4c || b[2] !== 0x61 || b[3] !== 0x43 || (b[4] & 127) !== 0) return null;
    var info = {
      sampleRate: (b[18] << 12) | (b[19] << 4) | (b[20] >> 4),
      bitDepth: (((b[20] & 1) << 4) | (b[21] >> 4)) + 1
    };
    if (!info.sampleRate) return null;
    probeCache[url] = info;
    return info;
  } catch (_) { return null; }
}
function quality(info) {
  return info && info.bitDepth >= 24 ? 'HI_RES' : 'LOSSLESS';
}

async function albumCandidates(text, doc) {
  try {
    var data = await getJson('https://archive.org/metadata/' + encodeURIComponent(doc.identifier));
    var meta = data.metadata || {};
    var album = first(meta.title || doc.title);
    return (data.files || []).filter(function (f) {
      return /\.flac$/i.test(f.name || '') && String(f.private) !== 'true';
    }).map(function (f) {
      var fallback = f.name.split('/').pop().replace(/\.flac$/i, '').replace(/_/g, ' ').replace(/^\s*\d{1,3}[\s.\-]+/, '');
      var title = first(f.title) || fallback;
      var artist = first(f.artist || f.creator || meta.creator || doc.creator);
      if (!matches(text, title, artist, versionsOf(title, album, doc.identifier, meta.collection))) return null;
      return {
        url: fileUrl(doc.identifier, f.name),
        track: {
          id: 'ia_' + encodeURIComponent(doc.identifier) + '___' + encodeURIComponent(f.name),
          title: title, artist: artist, album: album,
          albumCover: 'https://archive.org/services/img/' + encodeURIComponent(doc.identifier),
          duration: seconds(f.length), format: 'flac'
        }
      };
    }).filter(Boolean);
  } catch (_) { return []; }
}

async function searchTracks(text, limit, context) {
  try {
    var max = Math.max(1, Math.min(30, limit || 15));
    var terms = words(text).filter(function (w) { return VERSIONS.indexOf(w) < 0; });
    if (!terms.length) return { tracks: [], total: 0 };
    var q = 'mediatype:(audio) AND format:(Flac OR "24bit Flac") AND (' + terms.join(' OR ') + ')';
    var res = await getJson('https://archive.org/advancedsearch.php?q=' + encodeURIComponent(q) +
      '&fl[]=identifier&fl[]=title&fl[]=creator&rows=10&output=json');
    var docs = (res.response && res.response.docs) || [];
    var found = [].concat.apply([], await Promise.all(docs.map(function (d) { return albumCandidates(text, d); })));

    for (var i = 0; i < found.length; i += 4) {
      await Promise.all(found.slice(i, i + 4).map(async function (c) {
        var info = await probe(c.url);
        c.track.audioQuality = quality(info);
        if (info) { c.track.bitDepth = info.bitDepth; c.track.sampleRate = info.sampleRate; }
      }));
    }

    function key(t) { return norm(t.artist) + '|' + baseTitle(t.title); }
    var tracks = found.map(function (c) { return c.track; });
    tracks = tracks.filter(function (t) {
      if (t.bitDepth !== 16) return true;
      return !tracks.some(function (o) {
        return o.bitDepth >= 24 && o.sampleRate >= 96000 && key(o) === key(t) &&
          (!o.duration || !t.duration || Math.abs(o.duration - t.duration) <= 3);
      });
    });
    tracks.sort(function (a, b) {
      return (b.bitDepth || 0) - (a.bitDepth || 0) || (b.sampleRate || 0) - (a.sampleRate || 0);
    });
    tracks = tracks.slice(0, max);
    return { tracks: tracks, total: tracks.length };
  } catch (_) { return { tracks: [], total: 0 }; }
}

async function getTrackStreamUrl(id, quality_, context) {
  try {
    var parts = String(id).replace(/^ia_/, '').split('___');
    if (parts.length !== 2) return { streamUrl: null };
    var url = fileUrl(decodeURIComponent(parts[0]), decodeURIComponent(parts[1]));
    var info = await probe(url);
    var track = { id: String(id), audioQuality: quality(info), mimeType: 'audio/flac', audioModes: ['STEREO'] };
    if (info) { track.bitDepth = info.bitDepth; track.sampleRate = info.sampleRate; }
    return { streamUrl: url, track: track };
  } catch (_) { return { streamUrl: null }; }
}

module.exports = { searchTracks: searchTracks, getTrackStreamUrl: getTrackStreamUrl };
})();
