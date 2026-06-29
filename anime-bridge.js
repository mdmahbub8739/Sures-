/* ========================================================================== *
 * OmniFlix · Anime Bridge                                                    *
 * --------------------------------------------------------------------------- *
 *  Solves AniList's broken season formatting by using AniZip (Kitsu-derived) *
 *  mappings to resolve an AniList ID into:                                   *
 *    • The canonical TMDB show/movie + the correct TMDB season number       *
 *    • Per-episode mapping (AniList ep -> TMDB s/e -> AbsoluteEp)           *
 *                                                                            *
 *  Once resolved, the watch page can:                                        *
 *    • Render TMDB's REAL seasons (with stills, names, air dates)           *
 *    • Stream the same episode through ANY TMDB-based provider (Aurora,     *
 *      Nebula, ScreenScape, etc.) — anime stops being a second-class type.  *
 *    • Keep MegaPlay (AniList-id native) as a fast primary source.          *
 *                                                                            *
 *  Public API (window.AnimeBridge):                                          *
 *    resolve(anilistId)         -> Promise<{ anizip, tmdb, episodeMap }>    *
 *      anizip.mappings.{themoviedb_id,thetvdb_id,mal_id,kitsu_id,...}       *
 *      tmdb = { id, type:'tv'|'movie', season }   |   null                  *
 *      episodeMap[aniEp] = { tmdbSeason, tmdbEpisode, absoluteEp, title,    *
 *                            image, airDate, overview }                     *
 *                                                                            *
 *    mapEpisode(anilistId, aniEp) -> Promise<{ tmdbSeason, tmdbEpisode }    *
 *                                            |  null>                       *
 *                                                                            *
 *    tmdbSeasonInfo(tmdbId, season) -> Promise<{ name, episode_count,       *
 *                                                episodes:[…] }  |  null>   *
 *                                                                            *
 *  Caching: in-memory + sessionStorage; 12h TTL.                             *
 * ========================================================================== */
(function (global) {
  'use strict';

  var ANIZIP_BASE = 'https://api.ani.zip/mappings';
  var TMDB_BASE   = 'https://api.themoviedb.org/3';
  var TMDB_KEY    = '21c94d1181ff795c2eef4fb690d24ab6';
  var CACHE_KEY   = 'omniflix_anime_bridge_v1';
  var TTL_MS      = 12 * 60 * 60 * 1000; // 12 hours

  // ── cache ───────────────────────────────────────────────────────────────
  var memCache = Object.create(null);
  try {
    var raw = sessionStorage.getItem(CACHE_KEY);
    if (raw) {
      var parsed = JSON.parse(raw);
      Object.keys(parsed).forEach(function (k) {
        if (parsed[k] && (Date.now() - (parsed[k]._t || 0)) < TTL_MS) memCache[k] = parsed[k];
      });
    }
  } catch (_) {}

  function persist() {
    try { sessionStorage.setItem(CACHE_KEY, JSON.stringify(memCache)); } catch (_) {}
  }
  function cacheGet(key) {
    var v = memCache[key];
    if (v && (Date.now() - (v._t || 0)) < TTL_MS) return v.v;
    return null;
  }
  function cacheSet(key, value) {
    memCache[key] = { _t: Date.now(), v: value };
    persist();
  }

  // ── fetch helpers ───────────────────────────────────────────────────────
  function jget(url) {
    return fetch(url, { headers: { Accept: 'application/json' } })
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status + ' for ' + url);
        return r.json();
      });
  }

  // Single-flight: dedupe parallel requests for the same key.
  var inflight = Object.create(null);
  function once(key, fn) {
    if (inflight[key]) return inflight[key];
    inflight[key] = Promise.resolve().then(fn).finally(function () { delete inflight[key]; });
    return inflight[key];
  }

  // ── AniZip mapping ──────────────────────────────────────────────────────
  function fetchAniZip(anilistId) {
    var key = 'az:' + anilistId;
    var cached = cacheGet(key);
    if (cached) return Promise.resolve(cached);
    return once(key, function () {
      return jget(ANIZIP_BASE + '?anilist_id=' + encodeURIComponent(anilistId))
        .then(function (data) {
          cacheSet(key, data || {});
          return data || {};
        })
        .catch(function () { cacheSet(key, {}); return {}; });
    });
  }

  // ── TMDB lookups (caches whole season payload, episodes included) ───────
  function fetchTmdbShow(tmdbId) {
    var key = 'tmdb:show:' + tmdbId;
    var cached = cacheGet(key);
    if (cached) return Promise.resolve(cached);
    return once(key, function () {
      return jget(TMDB_BASE + '/tv/' + tmdbId + '?api_key=' + TMDB_KEY)
        .then(function (d) { cacheSet(key, d); return d; })
        .catch(function () { return null; });
    });
  }

  function fetchTmdbMovie(tmdbId) {
    var key = 'tmdb:movie:' + tmdbId;
    var cached = cacheGet(key);
    if (cached) return Promise.resolve(cached);
    return once(key, function () {
      return jget(TMDB_BASE + '/movie/' + tmdbId + '?api_key=' + TMDB_KEY)
        .then(function (d) { cacheSet(key, d); return d; })
        .catch(function () { return null; });
    });
  }

  function tmdbSeasonInfo(tmdbId, season) {
    var key = 'tmdb:season:' + tmdbId + ':' + season;
    var cached = cacheGet(key);
    if (cached) return Promise.resolve(cached);
    return once(key, function () {
      return jget(TMDB_BASE + '/tv/' + tmdbId + '/season/' + season + '?api_key=' + TMDB_KEY)
        .then(function (d) { cacheSet(key, d); return d; })
        .catch(function () { return null; });
    });
  }

  // ── core resolve ────────────────────────────────────────────────────────
  // AniZip schema (relevant slice):
  //   { mappings: { themoviedb_id, thetvdb_id, mal_id, kitsu_id, anidb_id,
  //                 type:'TV'|'MOVIE'|'OVA'|... },
  //     episodes: { "1": { tvdbSeason, tvdbEpisode, seasonNumber,
  //                        episodeNumber, absoluteEpisodeNumber,
  //                        title:{en, …}, image, airDate, overview }, … },
  //     episodeCount, specialCount, … }
  //
  // We trust AniZip's `seasonNumber` / `episodeNumber` (which match TMDB)
  // before falling back to tvdbSeason/tvdbEpisode or absolute numbers.

  function pickTmdb(anizip) {
    var m = (anizip && anizip.mappings) || {};
    var tmdbId = m.themoviedb_id;
    if (!tmdbId) return null;
    var rawType = String(m.type || '').toUpperCase();
    var type = (rawType === 'MOVIE') ? 'movie' : 'tv';
    return { id: tmdbId, type: type, season: null };
  }

  function buildEpisodeMap(anizip, fallbackSeason) {
    var out = Object.create(null);
    var eps = anizip && anizip.episodes;
    if (!eps || typeof eps !== 'object') return out;
    Object.keys(eps).forEach(function (k) {
      var e = eps[k] || {};
      var aniEp = parseInt(k, 10);
      if (!Number.isFinite(aniEp) || aniEp <= 0) return;
      var s = e.seasonNumber != null ? e.seasonNumber
            : (e.tvdbSeason != null ? e.tvdbSeason : fallbackSeason);
      var ep = e.episodeNumber != null ? e.episodeNumber
            : (e.tvdbEpisode != null ? e.tvdbEpisode : aniEp);
      out[aniEp] = {
        tmdbSeason:   s,
        tmdbEpisode:  ep,
        absoluteEp:   e.absoluteEpisodeNumber != null ? e.absoluteEpisodeNumber : aniEp,
        title:        (e.title && (e.title.en || e.title['x-jat'] || e.title.ja)) || '',
        image:        e.image || '',
        airDate:      e.airDate || e.airdate || '',
        overview:     e.overview || e.summary || ''
      };
    });
    return out;
  }

  // Infer the dominant TMDB season from AniZip episode entries (mode).
  function inferSeason(episodeMap) {
    var counts = Object.create(null);
    Object.keys(episodeMap).forEach(function (k) {
      var s = episodeMap[k].tmdbSeason;
      if (s == null) return;
      counts[s] = (counts[s] || 0) + 1;
    });
    var best = null, bestN = -1;
    Object.keys(counts).forEach(function (s) {
      if (counts[s] > bestN) { bestN = counts[s]; best = parseInt(s, 10); }
    });
    return best;
  }

  function resolve(anilistId) {
    var id = parseInt(anilistId, 10);
    if (!Number.isFinite(id) || id <= 0) return Promise.resolve(null);

    var key = 'resolve:' + id;
    var cached = cacheGet(key);
    if (cached) return Promise.resolve(cached);

    return once(key, function () {
      return fetchAniZip(id).then(function (anizip) {
        var tmdb = pickTmdb(anizip);
        var episodeMap = buildEpisodeMap(anizip, tmdb && tmdb.season);
        if (tmdb) {
          var inferred = inferSeason(episodeMap);
          if (inferred != null) tmdb.season = inferred;
          else if (tmdb.type === 'movie') tmdb.season = null;
          else tmdb.season = 1;
        }
        var bundle = { anizip: anizip || {}, tmdb: tmdb, episodeMap: episodeMap };
        cacheSet(key, bundle);
        return bundle;
      });
    });
  }

  function mapEpisode(anilistId, aniEp) {
    return resolve(anilistId).then(function (b) {
      if (!b || !b.tmdb) return null;
      var hit = b.episodeMap[aniEp];
      if (hit && hit.tmdbSeason != null && hit.tmdbEpisode != null) {
        return { tmdbId: b.tmdb.id, tmdbType: b.tmdb.type,
                 tmdbSeason: hit.tmdbSeason, tmdbEpisode: hit.tmdbEpisode };
      }
      // Fallback: assume linear mapping at inferred season.
      return { tmdbId: b.tmdb.id, tmdbType: b.tmdb.type,
               tmdbSeason: b.tmdb.season || 1, tmdbEpisode: aniEp };
    });
  }

  // ── expose ──────────────────────────────────────────────────────────────
  global.AnimeBridge = {
    resolve: resolve,
    mapEpisode: mapEpisode,
    tmdbSeasonInfo: tmdbSeasonInfo,
    fetchTmdbShow: fetchTmdbShow,
    fetchTmdbMovie: fetchTmdbMovie
  };
})(typeof window !== 'undefined' ? window : globalThis);
