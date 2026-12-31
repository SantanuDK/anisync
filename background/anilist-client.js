// AniSync - AniList (second list, kept in step with MyAnimeList)
//
// MyAnimeList stays the main list: titles are matched there, and every change MAL accepted
// is then repeated on AniList, which knows each title by the same MAL ID (idMal). Nothing
// here may ever fail a MAL sync: problems are kept as "pending" and tried again later.
//
// Changes only go over from the moment AniList is connected. What was on the MAL list before is
// brought over by "Copying the whole list" (popup → Copy list).
//
// Only titles MAL doesn't have (many Chinese / Korean ones, and their sequels) are found by name
// here (findByName) and saved on AniList alone. Their ID is written "al" + AniList's ID.
// A title both sites have, but AniList without its MAL ID, is found by name once (_findUnlinked).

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
// { MAL ID: AniList ID }: AniList doesn't know the MAL ID (an anime and a manga can have the same number)
const ANILIST_LINKS_KEY = { manga: 'anilist_links', anime: 'anilist_links_anime' };
const ANILIST_COPY_KEY = 'anilist_copy';       // copying the whole MAL list: see "Copying" below
const ANILIST_COPY_ITEMS_KEY = 'anilist_copy_items'; // ...the titles it goes through
const ANILIST_COPY_ALARM = 'ANILIST_COPY';     // ...goes on if the browser stopped the background
const ANILIST_COPY_RUNNING = ['comparing', 'copying'];
const ANILIST_COPY_CHECK_MS = 24 * 60 * 60 * 1000;
// Longer ago: compare the lists again before going on, the user may have changed one of them
const ANILIST_COPY_FRESH_MS = 5 * 60 * 1000;
// AniList allows 30 requests a minute (it says so in every answer) and each title takes one.
// Copying leaves this many of them for episodes and the popup
const ANILIST_COPY_SPARE = 8;
const ANILIST_RETRY_ALARM = 'ANILIST_RETRY';
const ANILIST_RETRY_MINUTES = 5;
const ANILIST_LOGIN_WINDOW_MS = 10 * 60 * 1000;
const ANILIST_PENDING_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;
const ANILIST_TIMEOUT_MS = 15 * 1000;
const ANILIST_SEARCH_PREFIX = 'anilist_search_'; // + kind:title: { found: [...], cachedAt }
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

// AniList's dates are { year, month, day }, each may be null. MAL's are "2026-12-27"
const hasAniListDate = (date) => !!(date?.year || date?.month || date?.day);
function toAniListDate(text) {
  const [year, month, day] = String(text || '').split('-').map(x => Number(x) || null);
  return { year: year || null, month: month || null, day: day || null };
}

// What tells the parts of a series apart: "Season 2", "2nd Season" and "II" are 2, "Part 2" is p2, and
// a film, OVA, special ... In a long title one more word hardly counts, so names are compared on this too
const NUMBER_WORDS = new Map(Object.entries({ ii: 2, iii: 3, iv: 4, vi: 6, vii: 7, viii: 8, ix: 9, second: 2, third: 3, fourth: 4, fifth: 5 }));
const PART_WORDS = new Map(Object.entries({ film: 'movie', movie: 'movie', oad: 'ova', ova: 'ova', special: 'special', specials: 'special', recap: 'recap', final: 'final' }));
function seriesPart(title) {
  const words = malClient._tokens(malClient.normalizeTitle(title));
  const number = (w) => /^\d+$/.test(w || '') ? Number(w) : NUMBER_WORDS.get(w) || 0;
  const half = (w) => w === 'part' || w === 'cour';
  return words.map((w, i) => {
    const n = number(w);
    if (!n) return PART_WORDS.get(w);
    if (n === 1) return null; // ("Season 1" is what others call by the name alone)
    // "Part 2" and "2nd Part", but not the 2 of "2 Part 1"
    return (half(words[i - 1]) || (half(words[i + 1]) && !number(words[i + 2]) && words[i - 1] !== 'season') ? 'p' : '') + n;
  }).filter(Boolean).sort().join(' ');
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

const ANILIST_SEARCH = `query ($search: String, $type: MediaType) { Page(perPage: 15) { media(search: $search, type: $type) {
  id idMal format status episodes chapters duration popularity startDate { year } title { romaji english native } synonyms coverImage { medium }
  relations { edges { relationType node { idMal episodes } } } } } }`;

const ANILIST_LIST = `query ($userId: Int, $type: MediaType) {
  MediaListCollection(userId: $userId, type: $type, forceSingleCompletedList: true) { lists { entries {
    status progress repeat score(format: POINT_10) updatedAt startedAt { year month day } completedAt { year month day }
    media { id idMal format episodes chapters duration startDate { year } title { romaji english native } coverImage { medium } } } } } }`;
const ANILIST_LIST_TTL_MS = 60 * 1000;
// Copying the whole list changes it every few seconds. My List may be this far behind meanwhile: loading
// it again for every status the user looks at would go over AniList's limit
const ANILIST_LIST_TTL_COPYING_MS = 20 * 1000;

// AniList's IDs for up to 50 MAL IDs at once
const ANILIST_IDS = `query ($ids: [Int], $type: MediaType) { Page(perPage: 50) { media(idMal_in: $ids, type: $type) {
  id idMal episodes chapters } } }`;

// What comes right before and after an anime, and what the user has of it
const ANILIST_PARTS = `query ($id: Int) { Media(id: $id) { relations { edges { relationType node {
  id idMal type episodes mediaListEntry { ${ANILIST_ENTRY_FIELDS} } } } } } }`;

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
    this._lists = {}; // { 'anime' | 'manga': { userId, at, entries (a promise) } }, for My List
    this._rate = { limit: 30, left: 30 }; // requests per minute, as AniList's last answer said
    this._asked = 0; // requests sent so far
    this._copying = false;
    this._checking = false;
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
    if (/[?#&]error=/.test(url)) {
      await chrome.storage.local.remove(ANILIST_LOGIN_KEY);
      throw new Error('You didn\'t allow it on AniList');
    }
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
    this.runCopy(); // one that was going on when the login expired
    this.checkCopy();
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
    await this.forgetCopy();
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

    this._asked++;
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

    const [limit, left] = ['X-RateLimit-Limit', 'X-RateLimit-Remaining'].map(h => parseInt(res.headers?.get?.(h), 10));
    if (limit > 0 && left >= 0) this._rate = { limit, left };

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
      // (403 is what AniList answers while its API is switched off for a while)
      throw new AniListError(`AniList error ${res.status}${message ? `: ${message}` : ''}`, { retry: res.status >= 500 || res.status === 403 || !body });
    }
    return body.data;
  }

  // The same name, whatever the spaces, capitals and punctuation
  sameName(a, b) {
    const plain = (s) => String(s || '').normalize('NFKC').toLowerCase().replace(/[\s\p{P}]/gu, '');
    return !!plain(a) && plain(a) === plain(b);
  }

  // How alike two names are (0..1). strict: they must also be the same part of the series. Names in
  // other letters have to be equal: MAL's comparison would see only the numbers and Latin letters in
  // them ("SSS급 자살헌터" was the same as every other "SSS级…")
  alike(a, b, strict = false) {
    const latin = (s) => malClient._tokens(s).some(t => /[a-z]/.test(t));
    const other = (s) => /\p{L}/u.test(String(s || '').replace(/\p{Script=Latin}/gu, ''));
    if (!latin(a) || !latin(b) || (other(a) && other(b))) return this.sameName(a, b) ? 1 : 0;
    if (!strict) return malClient._similarity(a, b);
    return seriesPart(a) === seriesPart(b) ? malClient._similarity(malClient.normalizeTitle(a), malClient.normalizeTitle(b)) : 0;
  }

  async _searchByName(kind, title) {
    const key = `${ANILIST_SEARCH_PREFIX}${kind}:${title.toLowerCase().trim()}`;
    const hit = await this._get(key);
    // (native: not in what versions before 1.9.9 remembered)
    if (hit && Date.now() - hit.cachedAt < ANILIST_SEARCH_TTL_MS && hit.found.every(m => m.native !== undefined)) return hit.found;
    const { Page } = await this._request(ANILIST_SEARCH, { search: title, type: kind === 'manga' ? 'MANGA' : 'ANIME' }, await this._token());
    const found = (Page?.media || []).filter(m => m && !['NOVEL', 'MUSIC'].includes(m.format)).map(m => ({
      id: m.id,
      malId: m.idMal || null,
      title: m.title?.english || m.title?.romaji || m.title?.native || title,
      names: [m.title?.english, m.title?.romaji, m.title?.native].filter(Boolean),
      otherNames: (m.synonyms || []).filter(Boolean),
      english: !!m.title?.english,
      native: m.title?.native || '',
      readers: m.popularity || 0,
      total: (kind === 'manga' ? m.chapters : m.episodes) || 0,
      seconds: (m.duration || 0) * 60, // of one episode
      single: m.format === 'MOVIE' || m.episodes === 1,
      comingUp: m.status === 'NOT_YET_RELEASED',
      // What came before it (some have two parts here that are one entry on MAL)
      after: (m.relations?.edges || []).filter(e => e?.relationType === 'PREQUEL' && e.node?.idMal && e.node.episodes > 0)
        .map(e => ({ malId: e.node.idMal, total: e.node.episodes })),
      year: m.startDate?.year || null,
      image: m.coverImage?.medium || null
    }));
    await chrome.storage.local.set({ [key]: { found, cachedAt: Date.now() } });
    return found;
  }

  // A title on AniList by its name. null = none, or not sure which.
  //   n         the episode / chapter being watched / read: it must have that many
  //   seconds   how long the video is, when an episode must be about that long
  //   mainOnly  it must be the title's own name, not one of its other names
  //   linked    also titles with a MAL ID (malId). Without it only those MyAnimeList may not have
  //   out       not something that is still to come
  // Of two manga with the same name, one with a MAL ID and one without, it is the one more people read.
  // Throws when AniList can't be asked (that isn't the same as "not there").
  async findByName(kind, title, n, { seconds = 0, mainOnly = false, linked = false, out = false } = {}) {
    const auth = await this._get(ANILIST_AUTH_KEY);
    const wanted = kind === 'anime' ? malClient.normalizeTitle(title) : title;
    if (!wanted || !auth?.token || auth.expired) return null;

    const manga = kind === 'manga';
    const rate = (m) => {
      const best = (names) => Math.max(0, ...names.map(name => this.alike(wanted, name, !manga || !!m.malId)));
      const own = best(m.names);
      const any = Math.max(own, best(m.otherNames));
      // Without an English name, one of the others is what it is called in English: "My Daughter's Friend"
      // for "Musume no Tomodachi". It must not lose to another manga only because that one is named so
      return { ...m, main: manga && m.malId && !m.english ? any : own, any };
    };
    const [first, second] = (await this._searchByName(kind, wanted))
      .filter(m => (linked || !m.malId) && !(m.total > 0 && n > m.total) && !(out && m.comingUp) && fitsLength(seconds, m.seconds))
      .map(rate)
      .filter(m => (mainOnly ? m.main : m.any) >= ANILIST_SEARCH_MIN_SCORE)
      .sort((a, b) => b.main - a.main || b.any - a.any || (manga ? b.readers - a.readers : 0));
    if (!first) return null;
    if (second?.main === first.main && second.any === first.any &&
        !(manga && !first.malId !== !second.malId && first.readers > second.readers)) return null;
    const { id, malId, title: name, names, native, total, seconds: length, single, after, year, image } = first;
    return { id, malId, title: name, names, native, total, seconds: length, single, after, year, image };
  }

  // Can this AniList title (from findByName) be the MAL title with the same name? Year, count and
  // length must not say otherwise. info: getAnimeInfo / getMangaInfo
  sameTitle(kind, info, m) {
    if (info.year && m.year && Math.abs(info.year - m.year) > 1) return false;
    const total = (kind === 'manga' ? info.numChapters : info.numEpisodes) || 0;
    if (kind === 'anime' && total && m.total && (total === 1) !== (m.total === 1)) return false;
    if (total > 0 && m.total > 0 && Math.abs(total - m.total) > Math.max(kind === 'manga' ? 2 : 1, total * 0.1)) return false;
    return kind === 'manga' || !(info.avgDuration > 0 && m.seconds > 0) || Math.max(info.avgDuration / m.seconds, m.seconds / info.avgDuration) <= 2;
  }

  // AniList doesn't know this MAL ID: the same title may be there without it. Only an entry
  // with the same main name whose year and count don't say otherwise. null = none.
  async _findUnlinked(kind, malId, n) {
    const info = await (kind === 'manga' ? malClient.getMangaInfo(malId) : malClient.getAnimeInfo(malId)).catch(() => {
      throw new AniListError(`Could not look this ${kind} up on MyAnimeList`, { retry: true });
    });
    if (/novel|music/.test(info.mediaType)) return null;
    // (a manga's original name is the same on both, however its title was translated)
    for (const name of new Set([...(info.names || []).slice(0, 2), ...(info.original ? [info.original] : [])])) {
      const m = await this.findByName(kind, name, n, { mainOnly: true });
      if (m && this.sameTitle(kind, info, m)) return m.id;
    }
    return null;
  }

  // This entry (without a MAL ID) is that MAL title. Not if AniList has another one with the ID: a change
  // of the MAL title belongs there
  link(kind, malId, id) {
    return this._enqueue(async () => {
      if ((await this._get(ANILIST_LINKS_KEY[kind]))?.[malId]) return;
      try {
        await this._readById(kind, malId);
      } catch (err) {
        if (!err.notFound) throw err;
        await this._setLink(kind, malId, id);
      }
    });
  }

  // The anime right before and after this one: [{ id, malId, total, entry }]. Some have two parts here that
  // are one entry on MAL
  async parts(id) {
    const { Media } = await this._request(ANILIST_PARTS, { id }, await this._token());
    const near = (type) => (Media?.relations?.edges || [])
      .filter(e => e?.relationType === type && e.node?.type === 'ANIME' && e.node.episodes > 0)
      .map(({ node }) => ({ id: node.id, malId: node.idMal || null, total: node.episodes, entry: node.mediaListEntry || null }));
    return { before: near('PREQUEL'), after: near('SEQUEL') };
  }

  async _setLink(kind, malId, id) {
    const links = await this._get(ANILIST_LINKS_KEY[kind]) || {};
    if (id) links[malId] = id;
    else delete links[malId];
    await chrome.storage.local.set({ [ANILIST_LINKS_KEY[kind]]: links });
  }

  // malId: a MAL ID, or "al123" for a title only AniList has.
  // find: may look for it by name (never for a removal, which can't be guesswork)
  async _read(kind, malId, { full = false, find = false, n = 0 } = {}) {
    if (!(malId > 0)) return this._readById(kind, malId, full);
    const link = (await this._get(ANILIST_LINKS_KEY[kind]) || {})[malId];
    try {
      return await this._readById(kind, link ? `al${link}` : malId, full);
    } catch (err) {
      if (!err.notFound) throw err;
      if (link) { // that AniList entry is gone
        await this._setLink(kind, malId, null);
        return this._read(kind, malId, { full, find, n });
      }
      const id = find ? await this._findUnlinked(kind, malId, n) : null;
      if (!id) throw err;
      const found = await this._readById(kind, `al${id}`, full);
      await this._setLink(kind, malId, id);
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
    const ttl = this._copying ? ANILIST_LIST_TTL_COPYING_MS : ANILIST_LIST_TTL_MS;
    if (hit && hit.userId === userId && Date.now() - hit.at < ttl) return hit.entries;

    // Kept while it is still loading too: the user may already look at the next status.
    // (A change made meanwhile replaces this._lists: this answer is from before it, and is dropped)
    const lists = this._lists;
    const entries = this._loadList(kind, userId, token);
    const mine = lists[kind] = { userId, at: Date.now(), entries };
    entries.catch(() => { if (lists[kind] === mine) delete lists[kind]; });
    return entries;
  }

  async _loadList(kind, userId, token) {
    const { MediaListCollection } = await this._request(ANILIST_LIST, { userId, type: kind === 'manga' ? 'MANGA' : 'ANIME' }, token);
    const malIdOf = {}; // titles AniList has without their MAL ID
    for (const [malId, id] of Object.entries(await this._get(ANILIST_LINKS_KEY[kind]) || {})) malIdOf[id] = Number(malId);
    const byId = new Map(); // a title in a custom list comes more than once
    for (const { status, progress, score, repeat, startedAt, completedAt, updatedAt, media } of (MediaListCollection?.lists || []).flatMap(l => l?.entries || [])) {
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
        updatedAt: (updatedAt || 0) * 1000,
        entry: { status, progress: progress || 0, score: score || 0, repeat: repeat || 0, startedAt, completedAt },
        // To find one without a MAL ID on MyAnimeList (findOnMal)
        about: {
          names: [media.title?.english, media.title?.romaji, media.title?.native].filter(Boolean),
          native: media.title?.native || '',
          year: media.startDate?.year || null,
          seconds: (media.duration || 0) * 60,
          novel: media.format === 'NOVEL',
          music: media.format === 'MUSIC'
        }
      });
    }
    return [...byId.values()];
  }

  // One title that only AniList has ("al123"), in the words of the popup
  async readOwn(kind, id) {
    const { total, entry } = await this._read(kind, id);
    return { total, progress: entry?.progress || 0, status: entry ? malStatusOf(kind, entry.status) : null, repeating: entry?.status === 'REPEATING' };
  }

  // What AniList has for one MAL title: { id, entry }, entry in the words of the popup (null = not on the
  // user's list). null = AniList doesn't have the title. n: the episode / chapter it must have.
  // part: { id, offset } when this is AniList's second part of it; its episodes are counted on, like MAL does.
  // A change on its way is waited for, without holding up the next one
  async readFor(kind, malId, n = 0, part = null) {
    await this._queue;
    try {
      const { mediaId, entry } = await this._read(kind, part ? `al${part.id}` : malId, { find: !part, n });
      return {
        id: mediaId,
        entry: entry && { status: malStatusOf(kind, entry.status), repeating: entry.status === 'REPEATING', progress: (entry.progress || 0) + (part?.offset || 0) }
      };
    } catch (err) {
      if (err.notFound) return null;
      throw err;
    }
  }

  async _save(mediaId, fields, copying = false) {
    if (!copying) this._lists = {};
    return this._request(ANILIST_SAVE, { mediaId, ...fields }, await this._token());
  }

  // A date AniList refuses must not cost the rest
  async _saveDated(mediaId, fields, copying = false) {
    try {
      await this._save(mediaId, fields, copying);
    } catch (err) {
      const { startedAt, completedAt, ...rest } = fields;
      if (err.retry || err.notFound || !(startedAt || completedAt) || !Object.keys(rest).length) throw err;
      await this._save(mediaId, rest, copying);
    }
  }

  // ---------- Changes ----------
  //
  // A job describes a change MAL has already accepted. n = MAL's count after it, status =
  // MAL's status after it, total = MAL's episode / chapter total.
  //   progress  auto-sync: only ever moves AniList's count forward; its status follows MAL's, unless
  //             it is finished there. startedOn / finishedOn ("2026-12-27"): dates to fill in where
  //             AniList has none
  //   count     popup −/+: exactly this count, and MAL's status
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
      if (auto && old?.repeatOver) next.repeatOver = true;
      // Written down first: the browser may stop the background at any moment
      pending[key] = { job: next, at: Date.now() };
      await chrome.storage.local.set({ [ANILIST_PENDING_KEY]: pending });
      chrome.alarms.create(ANILIST_RETRY_ALARM, { delayInMinutes: ANILIST_RETRY_MINUTES });

      const result = await this._attempt(kind, malId, key, next);
      await this._copyChanged(kind, malId, next);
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
      // Only busy: that is over in a minute
      else if (Date.now() < this._blockedUntil) chrome.alarms.create(ANILIST_RETRY_ALARM, { delayInMinutes: 1 });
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
      const dates = {};
      if (job.startedOn && n > 0 && !(entry?.progress > 0) && !hasAniListDate(entry?.startedAt)) dates.startedAt = toAniListDate(job.startedOn);
      if (job.finishedOn && fields.status === 'COMPLETED' && !hasAniListDate(entry?.completedAt)) dates.completedAt = toAniListDate(job.finishedOn);
      await this._saveDated(mediaId, { ...fields, ...dates });
    };

    switch (job.type) {
      case 'progress': {
        const status = wanted || (total > 0 && n >= total ? 'COMPLETED' : 'CURRENT');
        const at = entry && !job.exact ? entry.progress : -1;
        // Finished there: that stays, but one beyond its count is a new episode / chapter and still goes in
        // (with a known total there is none). A rewatch is left alone, until a new one ends it (endRepeat)
        if (entry && !job.exact && ['COMPLETED', 'REPEATING'].includes(entry.status)) {
          const again = entry.status === 'REPEATING';
          if (again && job.repeatOver) await this._save(mediaId, { status: 'COMPLETED', progress: Math.max(n, at), repeat: entry.repeat || 0 });
          else if (at >= n) return { already: true };
          else if (again) return { already: true, stays: kind === 'manga' ? `at chapter ${at}, because you are rereading it there` : `at episode ${at}, because you are rewatching it there` };
          else await this._save(mediaId, { progress: n });
          return {};
        }
        // The count is there already. MAL's status can still be another one (on hold here, but being
        // watched again); without one, or when MAL's last episode isn't AniList's, leave it
        if (at >= n && (!wanted || (at > n && status === 'COMPLETED'))) return { already: true };
        const fields = {};
        if (status === 'COMPLETED') fields.progress = Math.max(total || n, at);
        else if (at < n) fields.progress = n;
        if (!entry || (job.autoStatus !== false && entry.status !== status)) fields.status = status;
        if (!fields.status && !(fields.progress > at)) return { already: true };
        await saveWithDates(fields);
        return {};
      }

      case 'count': {
        const fields = { progress: n };
        if (wanted && entry?.status !== wanted) fields.status = wanted;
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

  // ---------- Copying the whole list ----------
  //
  // Brings everything on the MAL list to AniList, when the user asks for it (popup → Copy list).
  // A title AniList lacks is added with its status, count, score, dates and rewatches; one that is
  // behind there is brought up to MAL's status and count. Nothing on AniList is ever lowered or
  // removed: a title that is further along stays as it is, and so do its scores and dates.
  // Pressing it again only sends what is still different. AniList's entries are read when the lists
  // are compared, not again for every title: that is done anew after ANILIST_COPY_FRESH_MS.
  //
  // The state is in storage (ANILIST_COPY_KEY), for the popup and to go on after a break:
  //   { state, userId, startedAt, comparedAt, total, next, done, perMinute, problem, notThere, failed, ... }
  //   offer / same      AniList lacks something / nothing (missing, behind, checkedAt)
  //   comparing, copying    at work: title `next` of `total`; problem = why it is waiting
  //   done, stopped, failed    done = titles sent, notThere = the ones AniList doesn't have

  async startCopy() {
    const auth = await this._get(ANILIST_AUTH_KEY);
    if (!auth?.token || auth.expired) throw new Error('Connect AniList first.');
    await this._enqueue(async () => {
      const copy = await this._get(ANILIST_COPY_KEY);
      if (ANILIST_COPY_RUNNING.includes(copy?.state)) return;
      await chrome.storage.local.set({ [ANILIST_COPY_KEY]: {
        state: 'comparing', userId: auth.user?.id, startedAt: Date.now(), total: 0, next: 0, done: 0, notThere: [], failed: []
      } });
    });
    this.runCopy();
  }

  // (In the queue, so a title being saved right now can't write over it)
  stopCopy() {
    return this._enqueue(async () => {
      const copy = await this._get(ANILIST_COPY_KEY);
      if (ANILIST_COPY_RUNNING.includes(copy?.state)) await this._setCopy(copy, { state: 'stopped', finishedAt: Date.now() });
    });
  }

  async forgetCopy() {
    await chrome.storage.local.remove([ANILIST_COPY_KEY, ANILIST_COPY_ITEMS_KEY]);
  }

  // Works through the list until it is done or stopped. Called again by its alarm, when the browser
  // starts and after a new login, and then goes on where it was. While it waits for AniList to be
  // reachable again, a call makes it try right away.
  async runCopy() {
    this._copyAgain = true;
    this._wakeCopy?.();
    if (this._copying) return;
    this._copying = true;
    try {
      for (;;) {
        this._copyAgain = false;
        const began = Date.now();
        const pause = await this._enqueue(() => this._copyStep());
        if (pause == null) {
          if (this._copyAgain) continue; // stopped and started again meanwhile
          break;
        }
        // Also keeps the background awake
        chrome.alarms.create(ANILIST_COPY_ALARM, { delayInMinutes: Math.max(1, pause / 60000) });
        if (this._copyAgain) continue;
        await new Promise((resolve) => {
          this._wakeCopy = resolve;
          setTimeout(resolve, Math.max(0, pause - (Date.now() - began)));
        });
      }
    } catch (err) {
      console.warn('[AniSync] Copying to AniList stopped:', err.message);
    } finally {
      this._copying = false;
      this._lists = {}; // My List: with everything that was copied
    }
  }

  // Milliseconds until the next step, after one that took this many requests. tries: how often in
  // a row AniList couldn't be reached (15 s, 30 s, 1 min ... up to 5 min)
  _copyPause(requests = 1, tries = 0) {
    if (tries) return Math.max(Math.min(15000 * 2 ** (tries - 1), 5 * 60 * 1000), this._blockedUntil - Date.now() + 1000);
    const pause = 60000 / Math.max(10, this._rate.limit - ANILIST_COPY_SPARE);
    return requests * (this._rate.left < ANILIST_COPY_SPARE / 2 ? Math.max(pause, 10000) : pause);
  }

  // One step: compare the lists, look up the IDs of 50 titles, or save one title. Episodes and popup
  // changes go in between. Returns the pause before the next step, null = nothing to do (now).
  async _copyStep() {
    const copy = await this._get(ANILIST_COPY_KEY);
    if (!ANILIST_COPY_RUNNING.includes(copy?.state)) return null;
    const auth = await this._get(ANILIST_AUTH_KEY);
    if (!auth?.token || auth.expired) return null; // goes on after the next login
    const asked = this._asked;
    try {
      const compare = copy.state === 'comparing' || !(Date.now() - copy.comparedAt < ANILIST_COPY_FRESH_MS);
      const change = compare ? await this._copyCompare(copy) : await this._copyNext(copy);
      await this._setCopy(copy, { ...change, problem: null, tries: 0 });
      if (change.state === 'done') return null;
    } catch (err) {
      console.warn('[AniSync] Copying to AniList:', err.message);
      if (!err.retry) {
        await this._setCopy(copy, { state: 'failed', error: err.message, finishedAt: Date.now() });
        return null;
      }
      const tries = (copy.tries || 0) + 1;
      await this._setCopy(copy, { problem: err.message, tries });
      return this._copyPause(1, tries);
    }
    return this._copyPause(this._asked - asked);
  }

  // Not if it was stopped, or AniList disconnected, in the meantime
  async _setCopy(copy, change) {
    const now = await this._get(ANILIST_COPY_KEY);
    const mine = now?.startedAt === copy.startedAt && ANILIST_COPY_RUNNING.includes(now.state);
    const next = { ...now, ...change };
    if (mine) await chrome.storage.local.set({ [ANILIST_COPY_KEY]: next });
    if (!mine || !ANILIST_COPY_RUNNING.includes(next.state)) await chrome.storage.local.remove(ANILIST_COPY_ITEMS_KEY);
    if (mine && next.state === 'done' && next.done > 0) {
      await showNotification('AniSync', `Done: ${next.done} title${next.done === 1 ? '' : 's'} copied to AniList.`);
    }
  }

  // At the start, and again after a while: titles that had their turn aren't tried twice
  async _copyCompare(copy) {
    const over = (await this._get(ANILIST_COPY_ITEMS_KEY) || []).slice(0, copy.next);
    const had = new Set(over.map(i => `${i.kind}:${i.id}`));
    this._lists = {}; // what AniList has right now
    const { items } = await this._compareLists();
    const all = [...over, ...items.filter(i => !had.has(`${i.kind}:${i.id}`))];
    if (all.length === over.length) return { state: 'done', finishedAt: Date.now() };
    await chrome.storage.local.set({ [ANILIST_COPY_ITEMS_KEY]: all });
    return { state: 'copying', comparedAt: Date.now(), next: over.length, total: all.length, perMinute: Math.round(60000 / this._copyPause()) };
  }

  // Titles AniList needs something for. missing / behind: how many it lacks, or has with a lower
  // count or another status (known: [{ key }] AniList is known not to have, they don't count)
  async _compareLists(known = []) {
    const items = [];
    let missing = 0;
    let behind = 0;
    const notThere = new Set(known.map(k => k.key));
    for (const kind of ['anime', 'manga']) {
      const theirs = new Map((await this.getList(kind)).filter(e => e.malId).map(e => [e.malId, e]));
      const links = await this._get(ANILIST_LINKS_KEY[kind]) || {};
      const mine = await malClient.getFullList(kind).catch((err) => {
        if (/authenticated/i.test(err.message)) throw new AniListError('Log in to MyAnimeList first');
        throw new AniListError('Could not load your MyAnimeList list', { retry: true });
      });
      for (const item of mine) {
        const there = theirs.get(item.id);
        const fields = this._copyFields(item, there?.entry, there?.total);
        if (!fields) continue;
        items.push({ kind, ...item, mediaId: there?.id || links[item.id], own: there?.total || 0, entry: there?.entry || null });
        if (there && fields.status) behind++;
        else if (!there && !notThere.has(`${kind}:${item.id}`)) missing++;
      }
    }
    return { items, missing, behind };
  }

  // What has to be sent for one title, null = nothing. entry: what AniList has (null = not on the
  // list), ownTotal: its episode / chapter count
  _copyFields(item, entry, ownTotal) {
    const status = ANILIST_STATUS[item.status];
    if (!status) return null;
    const total = ownTotal || item.total || 0;
    const n = status === 'COMPLETED' ? total || item.n : ownTotal > 0 ? Math.min(item.n, ownTotal) : item.n;
    const finished = ['COMPLETED', 'REPEATING'].includes(entry?.status);
    const ahead = finished || entry?.progress > n;
    const fields = {};
    if (!ahead && (entry?.status !== status || entry.progress !== n)) Object.assign(fields, { status, progress: n });
    if (item.score > 0 && !(entry?.score > 0)) fields.scoreRaw = item.score * 10;
    if (item.repeats > (entry?.repeat || 0)) fields.repeat = item.repeats;
    for (const [field, date] of [['startedAt', item.start], ['completedAt', item.finish]]) {
      if (hasAniListDate(entry?.[field])) continue;
      if (date && (field === 'startedAt' || !ahead || finished)) fields[field] = toAniListDate(date);
      // Sent as empty, so AniList has no reason to put in today
      else if (fields.status) fields[field] = toAniListDate(null);
    }
    return Object.keys(fields).length ? fields : null;
  }

  async _copyNext(copy) {
    const items = await this._get(ANILIST_COPY_ITEMS_KEY) || [];
    const item = items[copy.next];
    if (!item) return { state: 'done', finishedAt: Date.now() };

    if (item.mediaId === undefined) {
      const batch = items.slice(copy.next).filter(i => i.kind === item.kind && i.mediaId === undefined).slice(0, 50);
      const { Page } = await this._request(ANILIST_IDS, { ids: batch.map(i => i.id), type: item.kind === 'manga' ? 'MANGA' : 'ANIME' }, await this._token());
      for (const i of batch) {
        const media = (Page?.media || []).find(m => m?.idMal === i.id);
        i.mediaId = media?.id || null;
        i.own = (i.kind === 'manga' ? media?.chapters : media?.episodes) || 0;
      }
      await chrome.storage.local.set({ [ANILIST_COPY_ITEMS_KEY]: items });
      return {};
    }

    const next = copy.next + 1;
    if (item.skip) return { next };
    try {
      if (!item.mediaId) {
        // Not under its MAL ID: it may be there by name
        const found = await this._read(item.kind, item.id, { find: true, n: item.n });
        Object.assign(item, { mediaId: found.mediaId, own: found.total, entry: found.entry });
      }
      const fields = this._copyFields(item, item.entry, item.own);
      if (fields) await this._saveDated(item.mediaId, fields, true);
      return { next, done: copy.done + (fields ? 1 : 0), refused: 0 };
    } catch (err) {
      if (err.retry) throw err;
      if (err.notFound) return { next, notThere: [...copy.notThere, { key: `${item.kind}:${item.id}`, title: item.title }] };
      // One odd title is left out; several in a row means that AniList takes none of them
      const refused = (copy.refused || 0) + 1;
      if (refused >= 5) throw err;
      return { next, refused, failed: [...copy.failed, item.title] };
    }
  }

  // A title was changed in AniSync while it waits to be copied: copy it the way it is now. For one
  // AniList has already, or that was removed, the change itself was all it needs.
  async _copyChanged(kind, malId, job) {
    const copy = await this._get(ANILIST_COPY_KEY);
    if (copy?.state !== 'copying') return;
    const items = await this._get(ANILIST_COPY_ITEMS_KEY) || [];
    const item = items.slice(copy.next).find(i => i.kind === kind && i.id === Number(malId));
    if (!item) return;
    if (!item.entry && ['progress', 'count', 'status'].includes(job.type)) {
      item.n = job.type === 'progress' ? Math.max(item.n, job.n) : job.n;
      if (job.status) item.status = job.status;
      item.start = item.start || job.startedOn || null; // (AniList just got these: don't empty them)
      item.finish = item.finish || job.finishedOn || null;
      delete item.skip; // removed, then Undo
    } else {
      item.skip = true;
    }
    await chrome.storage.local.set({ [ANILIST_COPY_ITEMS_KEY]: items });
  }

  // Does AniList lack anything from the MAL list? For the popup's offer: looked up once a day.
  async checkCopy() {
    if (this._checking) return;
    this._checking = true;
    try {
      const { mal_tokens } = await chrome.storage.local.get('mal_tokens');
      const auth = await this._get(ANILIST_AUTH_KEY);
      const copy = await this._get(ANILIST_COPY_KEY);
      if (!mal_tokens?.access_token || !auth?.token || auth.expired) return;
      if (ANILIST_COPY_RUNNING.includes(copy?.state)) {
        if (copy.problem) this.runCopy(); // the user is looking: try again now
        return;
      }
      if (copy && Date.now() - (copy.finishedAt || copy.checkedAt || 0) < ANILIST_COPY_CHECK_MS) return;
      await this._enqueue(async () => {
        const notThere = copy?.notThere || [];
        const { missing, behind } = await this._compareLists(notThere);
        // (started, or disconnected, while the lists were loading)
        const now = await this._get(ANILIST_COPY_KEY);
        if (now?.startedAt !== copy?.startedAt || (await this._get(ANILIST_AUTH_KEY))?.user?.id !== auth.user?.id) return;
        await chrome.storage.local.set({ [ANILIST_COPY_KEY]: {
          state: missing + behind > 0 ? 'offer' : 'same', userId: auth.user?.id, missing, behind, notThere, checkedAt: Date.now()
        } });
      });
    } catch (err) {
      console.warn('[AniSync] Could not compare the lists:', err.message); // the next popup tries again
    } finally {
      this._checking = false;
    }
  }
}

// Global instance for background script
const aniListClient = new AniListClient();
