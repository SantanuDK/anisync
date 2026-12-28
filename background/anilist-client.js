// AniSync - AniList (second list, kept in step with MyAnimeList)
//
// MyAnimeList stays the main list: titles are matched there, and every change MAL accepted
// is then repeated on AniList, which knows each title by the same MAL ID (idMal). Nothing
// here may ever fail a MAL sync: problems are kept as "pending" and tried again later.
//
// Only manga MAL doesn't have (many Chinese / Korean ones) are found by title here
// (findMissingManga) and saved on AniList alone. Their ID is written "al" + AniList's ID.
// A manga both sites have, but AniList without its MAL ID, is found by name once (_findUnlinked).

const ANILIST_CONFIG = {
  // Number from anilist.co/settings/developer. The app's Redirect URL must be REDIRECT_URL:
  // AniList allows only one per app, and its own pin page works in every browser.
  CLIENT_ID: String(PRIVATE_CONFIG.anilistClientId || ''),
  AUTH_URL: 'https://anilist.co/api/v2/oauth/authorize',
  REDIRECT_URL: 'https://anilist.co/api/v2/oauth/pin',
  API_URL: 'https://graphql.anilist.co'
};

const ANILIST_AUTH_KEY = 'anilist_auth';       // { token, expiresAt, expired, user: { id, name, picture } }
const ANILIST_LOGIN_KEY = 'anilist_login';     // { tabId, at } while a login tab is open
const ANILIST_PENDING_KEY = 'anilist_pending'; // { 'anime:5': { job, at } }: changes AniList still has to get
const ANILIST_SYNCED_KEY = 'anilist_synced';   // { 'anime:5': { n, at } }: auto-synced up to N a moment ago
// The same episode again within this time: AniList isn't asked. Not longer, the user may have
// removed the title on anilist.co meanwhile
const ANILIST_SYNCED_TTL_MS = 60 * 1000;
const ANILIST_LINKS_KEY = 'anilist_links';     // { MAL manga ID: AniList ID }: AniList doesn't know the MAL ID
const ANILIST_RETRY_ALARM = 'ANILIST_RETRY';
const ANILIST_RETRY_MINUTES = 5;
const ANILIST_LOGIN_WINDOW_MS = 10 * 60 * 1000;
const ANILIST_PENDING_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;
const ANILIST_TIMEOUT_MS = 15 * 1000;
const ANILIST_SEARCH_PREFIX = 'anilist_search_'; // + title: { found: [...], cachedAt }
const ANILIST_SEARCH_TTL_MS = 24 * 60 * 60 * 1000;
const ANILIST_SEARCH_MIN_SCORE = 0.9; // stricter than MAL's: only MAL's gaps are filled here

// MAL list status -> AniList list status
const ANILIST_STATUS = {
  watching: 'CURRENT', reading: 'CURRENT', completed: 'COMPLETED', on_hold: 'PAUSED',
  dropped: 'DROPPED', plan_to_watch: 'PLANNING', plan_to_read: 'PLANNING'
};

// ...and back (AniList has one name for watching / reading, rewatching included)
function malStatusOf(kind, status) {
  const manga = kind === 'manga';
  return { COMPLETED: 'completed', PAUSED: 'on_hold', DROPPED: 'dropped', PLANNING: manga ? 'plan_to_read' : 'plan_to_watch' }[status] ||
    (manga ? 'reading' : 'watching');
}

const ANILIST_ENTRY_FIELDS = `id status progress repeat startedAt { year month day } completedAt { year month day }`;
// Everything needed to put a removed entry back exactly as it was (Undo)
const ANILIST_FULL_ENTRY_FIELDS = `id status score(format: POINT_100) progress progressVolumes repeat priority private notes
  hiddenFromStatusLists customLists(asArray: true) startedAt { year month day } completedAt { year month day }`;

const ANILIST_SAVE = `mutation ($mediaId: Int, $status: MediaListStatus, $progress: Int, $repeat: Int, $scoreRaw: Int,
  $progressVolumes: Int, $priority: Int, $private: Boolean, $notes: String, $hiddenFromStatusLists: Boolean,
  $customLists: [String], $startedAt: FuzzyDateInput, $completedAt: FuzzyDateInput) {
  SaveMediaListEntry(mediaId: $mediaId, status: $status, progress: $progress, repeat: $repeat, scoreRaw: $scoreRaw,
    progressVolumes: $progressVolumes, priority: $priority, private: $private, notes: $notes,
    hiddenFromStatusLists: $hiddenFromStatusLists, customLists: $customLists, startedAt: $startedAt,
    completedAt: $completedAt) { ${ANILIST_ENTRY_FIELDS} }
}`;

const ANILIST_SEARCH = `query ($search: String) { Page(perPage: 15) { media(search: $search, type: MANGA) {
  id idMal format chapters startDate { year } title { romaji english native } synonyms coverImage { medium } } } }`;

const ANILIST_LIST = `query ($userId: Int, $type: MediaType) {
  MediaListCollection(userId: $userId, type: $type, forceSingleCompletedList: true) { lists { entries {
    status progress score(format: POINT_10) updatedAt
    media { id idMal episodes chapters title { romaji english native } coverImage { medium } } } } } }`;
const ANILIST_LIST_TTL_MS = 60 * 1000;

// retry: worth trying again later (no connection, AniList busy or down, login expired)
class AniListError extends Error {
  constructor(message, { retry = false, notFound = false } = {}) {
    super(message);
    this.retry = retry;
    this.notFound = notFound;
  }
}

class AniListClient {
  constructor() {
    this._queue = Promise.resolve();
    this._blockedUntil = 0;
    this._handledTokens = new Set();
    this._lists = {}; // { 'anime' | 'manga': { userId, at, entries } }, for My List
  }

  get configured() {
    return /^\d+$/.test(ANILIST_CONFIG.CLIENT_ID);
  }

  async _get(key) {
    return (await chrome.storage.local.get(key))[key] || null;
  }

  // ---------- Login ----------

  // Opens AniList in a normal tab; completeLoginFromTab() finishes when that tab reaches
  // the pin page, whose address carries the access token.
  async login() {
    if (!this.configured) {
      throw new Error('No AniList Client ID set: add anilistClientId to background/private-config.js.');
    }
    const url = `${ANILIST_CONFIG.AUTH_URL}?client_id=${ANILIST_CONFIG.CLIENT_ID}&response_type=token`;
    const tab = await chrome.tabs.create({ url });
    await chrome.storage.local.set({ [ANILIST_LOGIN_KEY]: { tabId: tab?.id ?? null, at: Date.now() } });
  }

  async _loginInProgress() {
    const login = await this._get(ANILIST_LOGIN_KEY);
    return login && Date.now() - login.at < ANILIST_LOGIN_WINDOW_MS ? login : null;
  }

  // Only the tab AniSync opened itself counts: a link from elsewhere to the pin page
  // must not be able to connect somebody else's account.
  async completeLoginFromTab(tabId, url) {
    const login = await this._loginInProgress();
    if (!login || login.tabId !== tabId) return null;
    const token = this._tokenFrom(url);
    if (!token || this._handledTokens.has(token)) return null; // tabs.onUpdated can fire twice
    this._handledTokens.add(token);
    return this.connect(token);
  }

  // Accepts the token itself or the pin page's whole address
  _tokenFrom(text) {
    const s = String(text || '').trim();
    const token = (s.match(/[#&?]access_token=([^&\s]+)/) || [])[1] || s;
    return /^[\w-]+\.[\w-]+\.[\w-]+$/.test(token) ? token : null;
  }

  async connect(text) {
    const token = this._tokenFrom(text);
    if (!token) throw new Error('That is not an AniList code. Copy the whole code from the AniList page.');
    const { Viewer } = await this._request('{ Viewer { id name avatar { medium } } }', {}, token);
    if (!Viewer?.id) throw new Error('AniList did not accept this login. Please try again.');

    // Changes still waiting belong to the account that was connected before
    const before = await this._get(ANILIST_AUTH_KEY);
    if (before?.user?.id !== Viewer.id) await this._forgetWork();

    const user = { id: Viewer.id, name: Viewer.name, picture: Viewer.avatar?.medium || null };
    await chrome.storage.local.set({ [ANILIST_AUTH_KEY]: { token, expiresAt: this._expiryOf(token), user } });
    await chrome.storage.local.remove(ANILIST_LOGIN_KEY);
    this.retryPending();
    return user;
  }

  // AniList tokens last a year and can't be renewed: the user connects again then
  _expiryOf(token) {
    try {
      const payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
      if (payload.exp > 0) return payload.exp * 1000;
    } catch (_) {}
    return Date.now() + 365 * 24 * 60 * 60 * 1000;
  }

  async disconnect() {
    await chrome.storage.local.remove([ANILIST_AUTH_KEY, ANILIST_LOGIN_KEY]);
    await this._forgetWork();
  }

  async _forgetWork() {
    await chrome.storage.local.remove(ANILIST_PENDING_KEY);
    await recentStore.remove(ANILIST_SYNCED_KEY);
  }

  async _expireLogin() {
    const auth = await this._get(ANILIST_AUTH_KEY);
    if (auth) await chrome.storage.local.set({ [ANILIST_AUTH_KEY]: { user: auth.user, expired: true } });
  }

  async _token() {
    const auth = await this._get(ANILIST_AUTH_KEY);
    if (auth?.token && Date.now() < auth.expiresAt) return auth.token;
    if (auth?.token) await this._expireLogin();
    throw new AniListError('Your AniList login has expired. Connect AniList again.', { retry: true });
  }

  // For the popup's AniList card
  async getStatus() {
    const auth = await this._get(ANILIST_AUTH_KEY);
    const expired = !!auth && (!!auth.expired || !(Date.now() < auth.expiresAt));
    return {
      configured: this.configured,
      connected: !!auth && !expired,
      expired,
      user: auth?.user || null,
      loginPending: !!(await this._loginInProgress()),
      waiting: Object.keys(await this._get(ANILIST_PENDING_KEY) || {}).length
    };
  }

  // ---------- API ----------

  async _request(query, variables, token) {
    if (Date.now() < this._blockedUntil) throw new AniListError('AniList is busy right now', { retry: true });

    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), ANILIST_TIMEOUT_MS);
    let res;
    let body = null;
    try {
      res = await fetch(ANILIST_CONFIG.API_URL, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({ query, variables }),
        signal: abort.signal
      });
      body = await res.json().catch(() => null);
    } catch (_) {
      throw new AniListError('Could not reach AniList', { retry: true });
    } finally {
      clearTimeout(timer);
    }

    // AniList blocks apps that keep asking after a 429
    if (res.status === 429) {
      const seconds = parseInt(res.headers?.get?.('Retry-After'), 10) || 60;
      this._blockedUntil = Date.now() + seconds * 1000;
      throw new AniListError('AniList is busy right now', { retry: true });
    }
    const message = body?.errors?.[0]?.message || '';
    if (res.status === 401 || /invalid token|unauthorized/i.test(message)) {
      await this._expireLogin();
      throw new AniListError('AniList no longer accepts this login. Connect AniList again.', { retry: true });
    }
    if (res.status === 404) throw new AniListError('AniList does not have this title', { notFound: true });
    if (!res.ok || body?.errors?.length || !body?.data) {
      throw new AniListError(`AniList error ${res.status}${message ? `: ${message}` : ''}`, { retry: res.status >= 500 || !body });
    }
    return body.data;
  }

  // Manga on AniList that MyAnimeList doesn't have, by title. null = none, or not sure which.
  // mainOnly: the title must be the manga's own name, not one of its other names.
  // Throws when AniList can't be asked (that isn't the same as "not there").
  async findMissingManga(title, chapter, { mainOnly = false } = {}) {
    const auth = await this._get(ANILIST_AUTH_KEY);
    if (!title || !auth?.token || auth.expired) return null;

    const key = ANILIST_SEARCH_PREFIX + title.toLowerCase().trim();
    let hit = await this._get(key);
    if (!hit || Date.now() - hit.cachedAt > ANILIST_SEARCH_TTL_MS) {
      const { Page } = await this._request(ANILIST_SEARCH, { search: title }, await this._token());
      const found = (Page?.media || []).filter(m => m && !m.idMal && m.format !== 'NOVEL').map(m => ({
        id: m.id,
        title: m.title?.english || m.title?.romaji || m.title?.native || title,
        names: [m.title?.english, m.title?.romaji, m.title?.native].filter(Boolean),
        otherNames: (m.synonyms || []).filter(Boolean),
        chapters: m.chapters || 0,
        year: m.startDate?.year || null,
        image: m.coverImage?.medium || null
      }));
      hit = { found, cachedAt: Date.now() };
      await chrome.storage.local.set({ [key]: hit });
    }

    const best = (names) => Math.max(0, ...names.map(n => malClient._similarity(title, n)));
    const fits = hit.found
      .filter(m => !(m.chapters > 0 && chapter > m.chapters))
      .map(m => ({ ...m, main: best(m.names), any: Math.max(best(m.names), best(m.otherNames)) }))
      .filter(m => (mainOnly ? m.main : m.any) >= ANILIST_SEARCH_MIN_SCORE)
      .sort((a, b) => b.main - a.main || b.any - a.any);
    if (!fits.length || (fits[1] && fits[1].main === fits[0].main && fits[1].any === fits[0].any)) return null;
    return { id: fits[0].id, title: fits[0].title, chapters: fits[0].chapters, year: fits[0].year || null, image: fits[0].image };
  }

  // AniList doesn't know this MAL ID: the same manga may be there without it. Only an entry
  // with the same main name whose year and chapter count don't say otherwise. null = none.
  async _findUnlinked(malId, chapter) {
    const info = await malClient.getMangaInfo(malId).catch(() => {
      throw new AniListError('Could not look this manga up on MyAnimeList', { retry: true });
    });
    if (/novel/.test(info.mediaType)) return null;
    for (const name of new Set((info.names || []).slice(0, 2))) {
      const m = await this.findMissingManga(name, chapter, { mainOnly: true });
      if (!m) continue;
      if (info.year && m.year && Math.abs(info.year - m.year) > 1) continue;
      if (info.numChapters > 0 && m.chapters > 0 && Math.abs(info.numChapters - m.chapters) > Math.max(2, info.numChapters * 0.1)) continue;
      return m.id;
    }
    return null;
  }

  async _setLink(malId, id) {
    const links = await this._get(ANILIST_LINKS_KEY) || {};
    if (id) links[malId] = id;
    else delete links[malId];
    await chrome.storage.local.set({ [ANILIST_LINKS_KEY]: links });
  }

  // malId: a MAL ID, or "al123" for a title only AniList has.
  // find: may look for a manga by name (never for a removal, which can't be guesswork)
  async _read(kind, malId, { full = false, find = false, n = 0 } = {}) {
    if (kind !== 'manga' || !(malId > 0)) return this._readById(kind, malId, full);
    const link = (await this._get(ANILIST_LINKS_KEY) || {})[malId];
    try {
      return await this._readById(kind, link ? `al${link}` : malId, full);
    } catch (err) {
      if (!err.notFound) throw err;
      if (link) { // that AniList entry is gone
        await this._setLink(malId, null);
        return this._read(kind, malId, { full, find, n });
      }
      const id = find ? await this._findUnlinked(malId, n) : null;
      if (!id) throw err;
      const found = await this._readById(kind, `al${id}`, full);
      await this._setLink(malId, id);
      return found;
    }
  }

  async _readById(kind, malId, full) {
    const own = /^al(\d+)$/.exec(String(malId));
    const by = own ? 'id' : 'idMal';
    const { Media } = await this._request(
      `query ($${by}: Int, $type: MediaType) { Media(${by}: $${by}, type: $type) {
        id episodes chapters mediaListEntry { ${full ? ANILIST_FULL_ENTRY_FIELDS : ANILIST_ENTRY_FIELDS} } } }`,
      { [by]: Number(own ? own[1] : malId), type: kind === 'manga' ? 'MANGA' : 'ANIME' }, await this._token());
    return {
      mediaId: Media.id,
      total: (kind === 'manga' ? Media.chapters : Media.episodes) || 0,
      entry: Media.mediaListEntry || null
    };
  }

  // The user's whole AniList list of one kind (one request covers every status)
  async getList(kind) {
    const token = await this._token();
    const userId = (await this._get(ANILIST_AUTH_KEY))?.user?.id;
    const hit = this._lists[kind];
    if (hit && hit.userId === userId && Date.now() - hit.at < ANILIST_LIST_TTL_MS) return hit.entries;

    const lists = this._lists;
    const { MediaListCollection } = await this._request(ANILIST_LIST, { userId, type: kind === 'manga' ? 'MANGA' : 'ANIME' }, token);
    const malIdOf = {}; // manga AniList has without their MAL ID
    if (kind === 'manga') for (const [malId, id] of Object.entries(await this._get(ANILIST_LINKS_KEY) || {})) malIdOf[id] = Number(malId);
    const byId = new Map(); // a title in a custom list comes more than once
    for (const { status, progress, score, updatedAt, media } of (MediaListCollection?.lists || []).flatMap(l => l?.entries || [])) {
      if (!media?.id) continue;
      byId.set(media.id, {
        id: media.id,
        malId: media.idMal || malIdOf[media.id] || null,
        title: media.title?.english || media.title?.romaji || media.title?.native || `#${media.id}`,
        mainTitle: media.title?.romaji || '',
        picture: media.coverImage?.medium || null,
        status: malStatusOf(kind, status),
        repeating: status === 'REPEATING',
        progress: progress || 0,
        total: (kind === 'manga' ? media.chapters : media.episodes) || 0,
        score: score || 0,
        updatedAt: (updatedAt || 0) * 1000
      });
    }
    const entries = [...byId.values()];
    // (a change made meanwhile replaced this._lists: don't keep an answer from before it)
    lists[kind] = { userId, at: Date.now(), entries };
    return entries;
  }

  // One title that only AniList has ("al123"), in the words of the popup
  async readOwn(kind, id) {
    const { total, entry } = await this._read(kind, id);
    return { total, progress: entry?.progress || 0, status: entry ? malStatusOf(kind, entry.status) : null, repeating: entry?.status === 'REPEATING' };
  }

  async _save(mediaId, fields) {
    this._lists = {};
    return this._request(ANILIST_SAVE, { mediaId, ...fields }, await this._token());
  }

  // ---------- Changes ----------
  //
  // A job describes a change MAL has already accepted. n = MAL's count after it, status =
  // MAL's status after it, total = MAL's episode / chapter total.
  //   progress  auto-sync: only ever moves AniList forward. startedOn / finishedOn ("2026-12-27"):
  //             dates to fill in where AniList has none
  //   count     popup −/+: exactly this count
  //   status    popup status menu
  //   remove / restore   popup Remove from list / Undo
  //   repeat    rewatching / rereading (phase: 'started' | 'progress' | 'finished')
  // Every job reads AniList's own entry first, so running one twice does no harm.

  // Repeats a change on AniList. Never throws. null = AniList isn't connected;
  // { ok: true, ... } = done; { ok: false, waiting, error } = kept for later, or refused.
  // ask: a chapter was really saved just now, so AniList must be asked even if it was a moment ago
  async mirror(kind, malId, { ask = false, ...job }) {
    if (!(malId > 0 || /^al\d+$/.test(malId)) || !(await this._get(ANILIST_AUTH_KEY))) return null;
    const key = `${kind}:${malId}`;
    const auto = job.type === 'progress';
    return this._enqueue(async () => {
      const pending = await this._get(ANILIST_PENDING_KEY) || {};
      const old = pending[key]?.job;
      const synced = (await recentStore.get(ANILIST_SYNCED_KEY))[ANILIST_SYNCED_KEY] || {};
      const last = synced[key];
      if (auto && !ask && !old && last?.n >= job.n && Date.now() - last.at < ANILIST_SYNCED_TTL_MS) return { ok: true, already: true };

      // The newer change replaces a waiting one; a count set by hand must still win over
      // "only forward", so that is remembered
      const next = old && (old.type === 'count' || old.exact) && (auto || job.type === 'status') ? { ...job, exact: true } : { ...job };
      // Same for dates: episode 2 replaces a waiting episode 1, but the start stays that day
      if (['progress', 'count', 'status'].includes(job.type)) {
        for (const k of ['startedOn', 'finishedOn']) if (!next[k] && old?.[k]) next[k] = old[k];
      }
      // Written down first: the browser may stop the background at any moment
      pending[key] = { job: next, at: Date.now() };
      await chrome.storage.local.set({ [ANILIST_PENDING_KEY]: pending });
      chrome.alarms.create(ANILIST_RETRY_ALARM, { delayInMinutes: ANILIST_RETRY_MINUTES });

      const result = await this._attempt(kind, malId, key, next);
      if (auto && result.ok) synced[key] = { n: job.n, at: Date.now() };
      else delete synced[key];
      await recentStore.set({ [ANILIST_SYNCED_KEY]: synced });
      return result;
    }).catch((err) => ({ ok: false, waiting: false, error: err.message }));
  }

  // One change at a time: two for the same title must not overtake each other
  _enqueue(work) {
    const run = this._queue.then(work);
    this._queue = run.catch(() => {});
    return run;
  }

  async _attempt(kind, malId, key, job) {
    try {
      const done = await this._apply(kind, malId, job);
      await this._dropPending(key);
      return { ok: true, ...done };
    } catch (err) {
      console.warn(`[AniSync] AniList update failed (${key}):`, err.message);
      if (!err.retry) await this._dropPending(key);
      return { ok: false, waiting: !!err.retry, error: err.message };
    }
  }

  async _dropPending(key) {
    const pending = await this._get(ANILIST_PENDING_KEY) || {};
    delete pending[key];
    if (Object.keys(pending).length) await chrome.storage.local.set({ [ANILIST_PENDING_KEY]: pending });
    else await chrome.storage.local.remove(ANILIST_PENDING_KEY);
  }

  // Try the waiting changes again (alarm, browser start, after connecting)
  retryPending() {
    return this._enqueue(async () => {
      const auth = await this._get(ANILIST_AUTH_KEY);
      if (!auth || auth.expired) return;
      for (const [key, { job, at }] of Object.entries(await this._get(ANILIST_PENDING_KEY) || {})) {
        if (Date.now() - at > ANILIST_PENDING_MAX_AGE_MS) {
          await this._dropPending(key);
          continue;
        }
        const [kind, malId] = key.split(':');
        const result = await this._attempt(kind, malId, key, job);
        if (result.waiting) {
          chrome.alarms.create(ANILIST_RETRY_ALARM, { delayInMinutes: ANILIST_RETRY_MINUTES });
          return; // AniList is still unreachable: don't keep knocking
        }
      }
    }).catch((err) => console.warn('[AniSync] AniList retry failed:', err.message));
  }

  async _apply(kind, malId, job) {
    const { mediaId, total: ownTotal, entry } = await this._read(kind, malId, {
      full: job.type === 'remove', find: job.type !== 'remove', n: job.n || 0
    });
    const total = ownTotal || job.total || 0;
    // AniList sometimes counts fewer episodes than MAL (e.g. a special left out)
    const n = ownTotal > 0 ? Math.min(job.n || 0, ownTotal) : job.n || 0;
    const wanted = ANILIST_STATUS[job.status] || null;
    // Saves with the dates that are missing; if AniList refuses those, without them
    const saveWithDates = async (fields) => {
      const isSet = (date) => !!(date?.year || date?.month || date?.day);
      const toDate = (text) => { const [year, month, day] = text.split('-').map(Number); return { year, month, day }; };
      const dates = {};
      if (job.startedOn && n > 0 && !(entry?.progress > 0) && !isSet(entry?.startedAt)) dates.startedAt = toDate(job.startedOn);
      if (job.finishedOn && fields.status === 'COMPLETED' && !isSet(entry?.completedAt)) dates.completedAt = toDate(job.finishedOn);
      try {
        await this._save(mediaId, { ...fields, ...dates });
      } catch (err) {
        if (err.retry || !Object.keys(dates).length) throw err;
        await this._save(mediaId, fields);
      }
    };

    switch (job.type) {
      case 'progress': {
        if (entry && !job.exact && (entry.progress >= n || ['COMPLETED', 'REPEATING'].includes(entry.status))) return { already: true };
        const status = wanted || (total > 0 && n >= total ? 'COMPLETED' : 'CURRENT');
        const fields = { progress: status === 'COMPLETED' ? total || n : n };
        if (!entry || (job.autoStatus !== false && entry.status !== status)) fields.status = status;
        await saveWithDates(fields);
        return {};
      }

      case 'count': {
        const fields = { progress: n };
        const stale = !entry || ['COMPLETED', 'REPEATING'].includes(entry.status) || (entry.status === 'PLANNING' && n > 0);
        if (stale && wanted) fields.status = wanted;
        await saveWithDates(fields);
        return {};
      }

      case 'status': {
        const fields = { status: wanted };
        if (wanted === 'COMPLETED') fields.progress = total || n;
        else if (!entry || job.exact || entry.progress < n) fields.progress = n;
        await saveWithDates(fields);
        return {};
      }

      case 'remove': {
        if (!entry) return { snapshot: null };
        this._lists = {};
        await this._request('mutation ($id: Int) { DeleteMediaListEntry(id: $id) { deleted } }', { id: entry.id }, await this._token());
        return { snapshot: entry };
      }

      case 'restore': {
        const s = job.snapshot;
        const fields = { status: s.status, progress: s.progress, progressVolumes: s.progressVolumes, repeat: s.repeat,
          priority: s.priority, private: s.private, notes: s.notes, hiddenFromStatusLists: s.hiddenFromStatusLists,
          startedAt: s.startedAt, completedAt: s.completedAt };
        if (s.score > 0) fields.scoreRaw = Math.round(s.score);
        const lists = (Array.isArray(s.customLists) ? s.customLists : []).filter(l => l.enabled).map(l => l.name);
        if (lists.length) fields.customLists = lists;
        for (const k of Object.keys(fields)) if (fields[k] == null) delete fields[k];
        await this._save(mediaId, fields);
        return {};
      }

      case 'repeat': {
        if (job.phase !== 'finished') {
          if (entry?.status === 'REPEATING' && entry.progress >= n) return { already: true };
          await this._save(mediaId, { status: 'REPEATING', progress: n });
          return {};
        }
        // Count it once, even if AniList's answer to the first try got lost
        const times = entry?.repeat || 0;
        if (job.timesBefore != null && times > job.timesBefore) return { already: true };
        job.timesBefore = times;
        const pending = await this._get(ANILIST_PENDING_KEY) || {};
        await chrome.storage.local.set({ [ANILIST_PENDING_KEY]: { ...pending, [`${kind}:${malId}`]: { job, at: Date.now() } } });
        await this._save(mediaId, { status: 'COMPLETED', progress: total || n, repeat: times + 1 });
        return {};
      }

      default:
        throw new AniListError(`Unknown AniList change: ${job.type}`);
    }
  }
}

// Global instance for background script
const aniListClient = new AniListClient();
