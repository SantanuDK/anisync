// AniSync - Background Service Worker

// Chrome loads this file as a service worker and needs importScripts.
// Firefox loads all files via background.scripts, so they are already present.
if (typeof importScripts === 'function') {
  // Your own MAL Client ID (git-ignored; see private-config.example.js)
  try { importScripts('private-config.js'); } catch (_) {
    console.error('[AniSync] background/private-config.js is missing: copy private-config.example.js and fill it in.');
  }
  importScripts('edition.js');
  importScripts('mal-client.js');
  importScripts('anilist-client.js');
  importScripts('mal-copy.js');
}

const LEGACY_DYNAMIC_SCRIPT_ID = 'anisync-dynamic-detector';

// ---------- Recently Synced ----------
// Kept in session storage, which the browser clears when it closes, so the list
// only covers the current browsing session. (Local storage on browsers without it.)
const RECENT_MAX = 20;
const recentStore = chrome.storage.session || chrome.storage.local;

async function getRecentSyncs() {
  const { recent_syncs } = await recentStore.get('recent_syncs');
  return Array.isArray(recent_syncs) ? recent_syncs : [];
}

// Puts one on top; same: which older line it replaces. One at a time: of two titles saved in the
// same moment, the second used to be written over the first
let recentQueue = Promise.resolve();
function addRecentSync(record, same) {
  const added = recentQueue.then(async () => {
    const older = (await getRecentSyncs()).filter(r => !same(r));
    await recentStore.set({ recent_syncs: [record, ...older].slice(0, RECENT_MAX) });
  });
  recentQueue = added.catch(() => {});
  return added;
}

// ---------- Removed from the list (popup → Remove from list) ----------
// Entries the user removed this session, keyed "anime:123" / "manga:45", with what the
// list entry looked like before (for Undo). Auto-sync leaves them alone until the
// browser closes or the user picks a status for them again.
async function getRemovedEntries() {
  const { removed_entries } = await recentStore.get('removed_entries');
  return removed_entries && typeof removed_entries === 'object' ? removed_entries : {};
}

async function isRemovedEntry(kind, id) {
  return !!(await getRemovedEntries())[`${kind}:${id}`];
}

async function forgetRemovedEntry(kind, id) {
  const map = await getRemovedEntries();
  const key = `${kind}:${id}`;
  if (!map[key]) return null;
  const entry = map[key];
  delete map[key];
  await recentStore.set({ removed_entries: map });
  return entry;
}

// MAL's list entry (as MAL returns it) -> the fields to send to put it back
function listStatusToFields(kind, s, withDates) {
  const f = {};
  const put = (k, v) => { if (v !== undefined && v !== null && v !== '') f[k] = v; };
  put('status', s.status);
  put('score', s.score);
  if (kind === 'manga') {
    put('num_chapters_read', s.num_chapters_read);
    put('num_volumes_read', s.num_volumes_read);
    put('is_rereading', s.is_rereading);
    put('num_times_reread', s.num_times_reread);
    put('reread_value', s.reread_value);
  } else {
    put('num_watched_episodes', s.num_episodes_watched);
    put('is_rewatching', s.is_rewatching);
    put('num_times_rewatched', s.num_times_rewatched);
    put('rewatch_value', s.rewatch_value);
  }
  put('priority', s.priority);
  if (Array.isArray(s.tags) && s.tags.length) f.tags = s.tags.join(',');
  put('comments', s.comments);
  if (withDates) {
    put('start_date', s.start_date);
    put('finish_date', s.finish_date);
  }
  return f;
}

// Live list entry + episode / chapter total for one MAL entry
async function readListStatus(kind, id) {
  if (kind === 'manga') {
    const { numChapters, listStatus } = await malClient.getMangaListStatus(id);
    return { total: numChapters, listStatus };
  }
  const { numEpisodes, listStatus } = await malClient.getListStatus(id);
  return { total: numEpisodes, listStatus };
}

// total: the episode / chapter count, when the caller knows it (0 = MAL has none yet)
function listStatusForPopup(listStatus, removed = false, kind = 'anime', total = null) {
  const extra = Number.isInteger(total) && total >= 0 ? { total } : {};
  if (!listStatus?.status) return { onList: false, status: null, repeating: false, removed, ...extra };
  const progress = kind === 'manga' ? listStatus.num_chapters_read : listStatus.num_episodes_watched;
  return {
    onList: true,
    status: listStatus.status,
    repeating: listStatus.is_rewatching === true || listStatus.is_rereading === true,
    removed: false,
    progress: Number.isInteger(progress) ? progress : 0,
    ...extra
  };
}

// ---------- "Already synced up to N" markers ----------
// Keyed by the title the site shows ("last_sync_<title>", manga: "last_sync_manga_<title>"),
// so a re-sent episode doesn't have to be matched again. The value remembers which MAL entry
// it is for ({ n, id }); markers from before v1.5.0 are a bare number.
const ANIME_MARKER_PREFIX = 'last_sync_';
const MANGA_MARKER_PREFIX = 'last_sync_manga_';

function markerNumber(value) {
  if (typeof value === 'number') return value;
  return value && typeof value.n === 'number' ? value.n : 0;
}

// The user changed the count by hand (popup −/+): the markers for that entry no longer
// match MAL, and a marker above the new count would block the next real sync. Removing
// them is always safe: the next sync then checks MAL's own count. Old markers don't
// say which entry they belong to, so those go too.
async function forgetSyncMarkers(kind, id) {
  const all = await chrome.storage.local.get(null);
  const keys = Object.keys(all).filter((key) => {
    const isManga = key.startsWith(MANGA_MARKER_PREFIX);
    const ofKind = kind === 'manga' ? isManga : key.startsWith(ANIME_MARKER_PREFIX) && !isManga;
    if (!ofKind) return false;
    const v = all[key];
    return typeof v === 'number' || Number(v?.id) === Number(id);
  });
  if (keys.length) await chrome.storage.local.remove(keys);
}
const USER_SITES_SCRIPT_ID = 'anisync-user-sites';

const DEFAULT_SETTINGS = {
  syncThreshold: 80,
  notificationsEnabled: true,
  autoUpdateStatus: true,
  useAniSkip: true,
  trackManga: true,
  // Off by default: marks Rewatching / Rereading on MAL and counts finished rewatches
  trackRewatches: false,
  // On by default: episodes the site shortened (e.g. adult scenes cut) still count
  syncShortVersions: true,
  // On by default: today's date on first / last episodes AniSync saw being watched
  fillDates: true,
  // The label at the top of the popup: nothing is saved by itself until it's on again
  paused: false
};

// ---------- Supported site list ----------

function normalizeDomain(d) {
  if (typeof d !== 'string') return null;
  const clean = d.trim().toLowerCase().replace(/^www\./, '');
  return clean.includes('.') ? clean : null;
}

function collectDomains(data) {
  const set = new Set();
  for (const d of data.domains || []) {
    const n = normalizeDomain(d);
    if (n) set.add(n);
  }
  for (const site of data.sites || []) {
    const list = Array.isArray(site.domains) ? site.domains : [site.domain];
    for (const d of list) {
      const n = normalizeDomain(d);
      if (n) set.add(n);
    }
  }
  return [...set];
}

let supportedDomainsCache = null;

async function getSupportedDomains() {
  if (!supportedDomainsCache) {
    const { supported_domains = [] } = await chrome.storage.local.get('supported_domains');
    supportedDomainsCache = new Set(supported_domains);
  }
  return supportedDomainsCache;
}

let supportedMangaDomainsCache = null;

async function getSupportedMangaDomains() {
  if (!supportedMangaDomainsCache) {
    const { supported_manga_domains = [] } = await chrome.storage.local.get('supported_manga_domains');
    supportedMangaDomainsCache = new Set(supported_manga_domains);
  }
  return supportedMangaDomainsCache;
}

function hostInSet(hostname, set) {
  const parts = (hostname || '').toLowerCase().replace(/^www\./, '').split('.');
  for (let i = 0; i < parts.length - 1; i++) {
    if (set.has(parts.slice(i).join('.'))) return true;
  }
  return false;
}

async function isSupportedHost(hostname) {
  const domains = await getSupportedDomains();
  const userDomains = await getUserDomains();
  const parts = (hostname || '').toLowerCase().replace(/^www\./, '').split('.');
  for (let i = 0; i < parts.length - 1; i++) {
    const candidate = parts.slice(i).join('.');
    if (domains.has(candidate) || userDomains.has(candidate)) return true;
  }
  return false;
}

// ---------- User-enabled sites (chrome.storage.sync, follows the user's browser account) ----------
//
// user_sites: [{ domain: 'example.to', frames: ['player-host.example'] }]
// `frames` are embed/player hosts found on the page when the site was enabled; the
// store edition needs host permission for them so the detector can run in the player iframe.

let userSitesCache = null;

async function getUserSites() {
  if (!userSitesCache) {
    try {
      const { user_sites } = await chrome.storage.sync.get('user_sites');
      userSitesCache = Array.isArray(user_sites) ? user_sites.filter(s => s && typeof s.domain === 'string') : [];
    } catch (_) {
      userSitesCache = [];
    }
  }
  return userSitesCache;
}

async function getUserDomains() {
  return new Set((await getUserSites()).map(s => s.domain));
}

function originsFor(host) {
  return [`*://${host}/*`, `*://*.${host}/*`];
}

// Store edition: register the detector for user-enabled sites the user granted access to.
// Serialized so overlapping triggers can't race on the same script ID.
let userScriptsQueue = Promise.resolve();

function syncUserSiteScripts() {
  userScriptsQueue = userScriptsQueue.then(doSyncUserSiteScripts).catch(err => {
    console.warn('[AniSync] Could not register user site scripts:', err.message);
  });
  return userScriptsQueue;
}

async function doSyncUserSiteScripts() {
  if (ANISYNC_EDITION.staticContentScripts || !chrome.scripting?.registerContentScripts) return;

  const matches = new Set();
  for (const site of await getUserSites()) {
    for (const host of [site.domain, ...(site.frames || [])]) {
      const origins = originsFor(host);
      try {
        if (await chrome.permissions.contains({ origins })) origins.forEach(o => matches.add(o));
      } catch (_) {}
    }
  }

  try {
    await chrome.scripting.unregisterContentScripts({ ids: [USER_SITES_SCRIPT_ID] });
  } catch (_) {}

  if (matches.size === 0) return;
  await chrome.scripting.registerContentScripts([{
    id: USER_SITES_SCRIPT_ID,
    matches: [...matches],
    js: ['content/detector.js'],
    runAt: 'document_start',
    allFrames: true
  }]);
}

// Which user sites are missing their host permission (e.g. list synced to a new computer)
async function getUserSitesNeedingAccess() {
  if (ANISYNC_EDITION.staticContentScripts) return [];
  const missing = [];
  for (const site of await getUserSites()) {
    const origins = [site.domain, ...(site.frames || [])].flatMap(originsFor);
    try {
      if (!(await chrome.permissions.contains({ origins }))) missing.push(site.domain);
    } catch (_) {
      missing.push(site.domain);
    }
  }
  return missing;
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'sync' && changes.user_sites) {
    userSitesCache = null;
    syncUserSiteScripts();
  }
  const s = area === 'local' && changes.settings;
  if (s && (s.oldValue?.paused === true) !== (s.newValue?.paused === true)) showRestBadge();
});

if (chrome.permissions?.onAdded) {
  chrome.permissions.onAdded.addListener(() => syncUserSiteScripts());
  chrome.permissions.onRemoved.addListener(() => syncUserSiteScripts());
}

// A remote list must look like a real list before it may replace the current one:
// at least MIN_REMOTE_DOMAINS domains, and not shrinking below 60% of what we have
// (protects against an outage, a format change or a half-empty response wiping sites).
const MIN_REMOTE_DOMAINS = 100;
const MIN_REMOTE_MANGA_DOMAINS = 50;
const MAX_SHRINK_RATIO = 0.6;

function listDiff(current, next) {
  const before = new Set(current);
  const after = new Set(next);
  return {
    added: next.filter(d => !before.has(d)),
    removed: current.filter(d => !after.has(d))
  };
}

async function saveSiteData(data, source, { checkPlausible = false } = {}) {
  const domains = collectDomains(data);
  if (domains.length === 0) return false;

  const { supported_domains: current = [], supported_manga_domains: currentManga = [], site_list_meta: prevMeta } =
    await chrome.storage.local.get(['supported_domains', 'supported_manga_domains', 'site_list_meta']);
  if (checkPlausible) {
    if (domains.length < MIN_REMOTE_DOMAINS) {
      throw new Error(`only ${domains.length} domains — looks broken, keeping current list`);
    }
    if (current.length > 0 && domains.length < current.length * MAX_SHRINK_RATIO) {
      throw new Error(`list shrank from ${current.length} to ${domains.length} domains — keeping current list`);
    }
  }

  // Manga readers: same safety rules, but a bad manga list only keeps the old manga
  // list; it never blocks the anime update. Sources without manga (the old server
  // list) leave the manga list as it is.
  let mangaDomains = currentManga;
  let mangaSites = prevMeta?.mangaSites || 0;
  if (Array.isArray(data.mangaDomains) || Array.isArray(data.mangaSites)) {
    const next = collectDomains({ domains: data.mangaDomains, sites: data.mangaSites });
    const plausible = !checkPlausible || (next.length >= MIN_REMOTE_MANGA_DOMAINS &&
      !(currentManga.length > 0 && next.length < currentManga.length * MAX_SHRINK_RATIO));
    if (plausible && next.length > 0) {
      mangaDomains = next;
      mangaSites = Array.isArray(data.mangaSites) ? data.mangaSites.length : 0;
    } else if (next.length > 0 || checkPlausible) {
      console.warn(`[AniSync] Manga list from ${source} looks broken (${next.length} domains) — keeping current manga list`);
    }
  }

  const animeDiff = listDiff(current, domains);
  const mangaDiff = listDiff(currentManga, mangaDomains);
  const added = [...animeDiff.added, ...mangaDiff.added];
  const removed = [...animeDiff.removed, ...mangaDiff.removed];

  await chrome.storage.local.set({
    dynamic_site_rules: data.sites,
    supported_domains: domains,
    supported_manga_domains: mangaDomains,
    site_list_meta: {
      source,
      sites: Array.isArray(data.sites) ? data.sites.length : 0,
      domains: domains.length,
      mangaSites,
      mangaDomains: mangaDomains.length,
      checkedAt: Date.now(),
      // Keep the last real change, so the popup can show what changed
      lastChange: (added.length || removed.length) && current.length
        ? { at: Date.now(), added: added.slice(0, 50), removed: removed.slice(0, 50) }
        : (prevMeta?.lastChange || null)
    }
  });
  supportedDomainsCache = new Set(domains);
  supportedMangaDomainsCache = new Set(mangaDomains);
  if (added.length || removed.length) {
    console.log(`[AniSync] Site list (${source}): +${added.length} -${removed.length}`, { added, removed });
  }
  return true;
}

// Load the built-in site list: the official streaming services bundled with the
// extension (data/official-sites.json). Other sites are the ones the user enables.
async function loadSiteList() {
  try {
    const res = await fetch(chrome.runtime.getURL(ANISYNC_EDITION.bundledSitesPath));
    await saveSiteData(await res.json(), 'built-in list');
  } catch (err) {
    console.error('[AniSync] Failed to load the built-in site list:', err);
  }
}

// ---------- Lifecycle ----------

chrome.runtime.onInstalled.addListener(async (details) => {
  console.log('AniSync extension installed/updated:', details.reason);
  const { settings } = await chrome.storage.local.get('settings');
  await chrome.storage.local.set({ settings: { ...DEFAULT_SETTINGS, ...(settings || {}) } });
  // Older versions kept Recently Synced in local storage forever: drop that copy
  if (recentStore !== chrome.storage.local) await chrome.storage.local.remove('recent_syncs');

  // Older builds registered the detector dynamically; it is now a static content script.
  if (chrome.scripting?.unregisterContentScripts) {
    try {
      await chrome.scripting.unregisterContentScripts({ ids: [LEGACY_DYNAMIC_SCRIPT_ID] });
    } catch (_) {}
  }

  // An update stops the background: go on with what AniList still has to get
  aniListClient.retryPending();
  aniListClient.runCopy();
  malCopy.run();
  showRestBadge();
  await loadSiteList();
  await syncUserSiteScripts();
});

chrome.runtime.onStartup.addListener(() => {
  loadSiteList();
  syncUserSiteScripts();
  aniListClient.retryPending();
  aniListClient.runCopy();
  malCopy.run();
  showRestBadge();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'CLEAR_BADGE') {
    showRestBadge();
  } else if (alarm.name === ANILIST_RETRY_ALARM) {
    aniListClient.retryPending();
  } else if (alarm.name === ANILIST_COPY_ALARM) {
    aniListClient.runCopy();
  } else if (alarm.name === MAL_COPY_ALARM) {
    malCopy.run();
  }
});

// ---------- UI helpers ----------

// Flash a badge. Uses an alarm (not setTimeout) because the service worker
// may be shut down before a timer fires.
async function flashBadge(text, color = '#10B981') {
  // Badges are partly unsupported on Firefox for Android
  try {
    await chrome.action.setBadgeBackgroundColor({ color });
    await chrome.action.setBadgeText({ text });
    chrome.alarms.create('CLEAR_BADGE', { delayInMinutes: 0.5 });
  } catch (_) {}
}

// What the icon shows when there is nothing new: "II" while tracking is paused, so that it isn't forgotten
async function showRestBadge() {
  try {
    const { mal_tokens, settings } = await chrome.storage.local.get(['mal_tokens', 'settings']);
    const paused = !!mal_tokens && settings?.paused === true;
    if (paused) await chrome.action.setBadgeBackgroundColor({ color: '#F59E0B' });
    await chrome.action.setBadgeText({ text: paused ? 'II' : '' });
  } catch (_) {}
}

async function showNotification(title, message) {
  if (!chrome.notifications?.create) return; // (Firefox for Android used to have none)
  const { settings } = await chrome.storage.local.get('settings');
  if (settings && settings.notificationsEnabled === false) return;

  try {
    await chrome.notifications.create({
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title: title,
      message: message,
      priority: 1
    });
  } catch (err) { // (not allowed on this phone: what it is about is done all the same)
    console.warn('[AniSync] No notification:', err.message);
  }
}

// ---------- Login on a phone ----------
// The popup on a phone is a page that covers the whole browser, and it stays open: the login page
// used to open unseen behind it, and after the login nothing said that it had worked. So the popup
// closes first and the login page opens then. It ends on AniSync's own page in a tab (popup.html?login),
// which says how it went and offers the other account; "Done" goes back to the tab the user came from.
// { back: that tab, page: AniSync's page, waiting: 'mal' | 'anilist', result: { site, name, error } }
const PHONE_LOGIN_KEY = 'phone_login';
const phoneStore = chrome.storage.session || chrome.storage.local; // (tab numbers mean nothing after a restart)
// The browser has to be on screen again when the tab opens: Firefox's start page only gives way to a
// tab that is opened while it is showing
const POPUP_CLOSES_MS = 600;
const endedLogins = new Set(); // login tabs dealt with: tabs.onUpdated can fire twice

async function onPhone() {
  try {
    return (await chrome.runtime.getPlatformInfo()).os === 'android';
  } catch (_) {
    return false;
  }
}

const phoneLogin = async () => (await phoneStore.get(PHONE_LOGIN_KEY))[PHONE_LOGIN_KEY] || {};

// from: { tab, page }: the tab under the popup, or (page: true) AniSync's own page, which stays
async function startPhoneLogin(site, from, sendResponse) {
  const onPage = !!from?.page;
  const state = onPage ? await phoneLogin() : { back: from?.tab ?? null };
  if (onPage) state.page = from.tab ?? state.page ?? null;
  await phoneStore.set({ [PHONE_LOGIN_KEY]: { ...state, waiting: site } });
  const client = site === 'mal' ? malClient : aniListClient;
  if (onPage) {
    await client.login();
    sendResponse({ success: true, pending: true });
    return;
  }
  sendResponse({ success: true, pending: true, close: true });
  await new Promise(r => setTimeout(r, POPUP_CLOSES_MS));
  try {
    await client.login();
  } catch (err) {
    await endPhoneLogin(site, null, { error: err.message });
  }
}

// result: { name } or { error }
async function endPhoneLogin(site, tabId, result) {
  if (tabId !== null) {
    if (endedLogins.has(tabId)) return;
    endedLogins.add(tabId); // (before anything is awaited: the second report comes right behind)
  }
  const { waiting, ...state } = await phoneLogin();
  if (result.error && waiting !== site) return; // any website can send a tab to the login's last address
  state.result = { site, ...result };
  await phoneStore.set({ [PHONE_LOGIN_KEY]: state });
  const shown = state.page != null && await chrome.tabs.update(state.page, { active: true }).then(() => true, () => false);
  if (!shown) {
    const tab = await chrome.tabs.create({ url: chrome.runtime.getURL('popup/popup.html?login') });
    await phoneStore.set({ [PHONE_LOGIN_KEY]: { ...state, page: tab?.id ?? null } });
  }
  if (tabId !== null) chrome.tabs.remove(tabId).catch(() => {});
}

async function leaveLoginPage(tab) {
  const { back, page } = await phoneLogin();
  await phoneStore.remove(PHONE_LOGIN_KEY);
  if (back != null) await chrome.tabs.update(back, { active: true }).catch(() => {}); // (closed by now: the browser picks one)
  if ((tab ?? page) != null) await chrome.tabs.remove(tab ?? page).catch(() => {});
}

// ---------- Tab-based login (Firefox) ----------
// Registered at top level so it also wakes a suspended background page.
if (malClient.authFlow === 'tab' && MAL_CONFIG.TAB_REDIRECT_URI) {
  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    const url = changeInfo.url;
    if (!url || !url.startsWith(MAL_CONFIG.TAB_REDIRECT_URI)) return;

    malClient.completeLoginFromRedirect(url).then(async (profile) => {
      if (!profile) return;
      if (await onPhone()) await endPhoneLogin('mal', tabId, { name: profile.name });
      else chrome.tabs.remove(tabId).catch(() => {});
      await flashBadge('OK');
      await showNotification('AniSync', `Logged in to MyAnimeList as ${profile.name}.`);
    }).catch(async (err) => {
      console.error('[AniSync] Login failed:', err);
      if (await onPhone()) await endPhoneLogin('mal', tabId, { error: err.message });
    });
  });
}

// ---------- AniList ----------

// AniList login (every browser): its tab ends on AniList's pin page, whose address carries
// the access token. Registered at top level so it also wakes a suspended background.
if (aniListClient.configured) {
  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    const url = changeInfo.url;
    if (!url || !url.startsWith(ANILIST_CONFIG.REDIRECT_URL)) return;

    aniListClient.completeLoginFromTab(tabId, url).then(async (user) => {
      if (!user) return;
      if (await onPhone()) await endPhoneLogin('anilist', tabId, { name: user.name });
      else chrome.tabs.remove(tabId).catch(() => {});
      await flashBadge('OK');
      const { mal_tokens } = await chrome.storage.local.get('mal_tokens');
      await showNotification('AniSync', `Connected to AniList as ${user.name}.${mal_tokens?.access_token ? '' : ' Now open AniSync and log in with MyAnimeList too: nothing is saved without it.'}`);
    }).catch(async (err) => {
      console.error('[AniSync] AniList login failed:', err);
      if (await onPhone()) await endPhoneLogin('anilist', tabId, { error: err.message });
    });
  });
}

// Repeat an auto-sync on AniList. result.aniList is what MAL has now: { id, n, total, status }
// or, for a rewatch, { id, n, total, phase }. Also runs when MAL was already up to date, so
// AniList catches up. The MAL result is passed on unchanged whatever AniList says.
async function mirrorSync(kind, result) {
  const m = result?.aniList;
  if (!m) return result;
  const { settings } = await chrome.storage.local.get('settings');
  const { aniList, notice, ...rest } = result;
  const sent = aniListClient.mirror(kind, m.id, m.phase
    ? { type: 'repeat', phase: m.phase, n: m.n, total: m.total }
    : { type: 'progress', ask: !result.alreadySynced, n: m.n, total: m.total, status: m.status, autoStatus: settings?.autoUpdateStatus !== false, ...(m.repeatOver && { repeatOver: true }), ...m.dates });
  if (notice) await tellSaved(notice, sent);
  await sent;
  return rest;
}

// "Updated … on MyAnimeList and AniList." It used to be written before AniList was asked and named only
// MyAnimeList, so people thought that AniList wasn't updated. notice: { title, text }; sent: what AniList says
const TELL_AFTER_MS = 10 * 1000; // AniList takes longer: say what is saved by now

async function tellSaved({ title, text }, sent) {
  let timer;
  const r = await Promise.race([sent, new Promise((late) => { timer = setTimeout(late, TELL_AFTER_MS, { waiting: true }); })]);
  clearTimeout(timer);
  const why = String(r?.error || '').replace(/\.$/, '');
  const where = !r ? 'MyAnimeList.' // (AniList isn't connected)
    : r.stays ? `MyAnimeList. AniList stays ${r.stays}.`
    : r.ok ? 'MyAnimeList and AniList.'
    : /login/i.test(why) ? `MyAnimeList only. ${why}.`
    : r.waiting ? 'MyAnimeList. AniList gets it as soon as it answers.'
    : `MyAnimeList only. ${why}.`;
  await showNotification(title, `${text} on ${where}`);
}

// Repeat a change made in the popup. The reply gets `anilist`: null when not connected
async function mirrorEdit(kind, id, type, reply) {
  const r = await aniListClient.mirror(kind, id, { type, n: reply.progress || 0, total: reply.total || 0, status: reply.status });
  return { ...reply, anilist: r && { ok: r.ok, waiting: !!r.waiting, error: r.error || null } };
}

// ---------- Titles only AniList has (My List) ----------
// Their ID is "al" + AniList's ID. Changes made in the popup go to AniList alone.

const LIST_STATUSES = {
  anime: ['watching', 'completed', 'on_hold', 'dropped', 'plan_to_watch'],
  manga: ['reading', 'completed', 'on_hold', 'dropped', 'plan_to_read']
};
const isAniListId = (id) => /^al\d+$/.test(String(id));

// AniList's part of My List:
//   both    MAL titles that are on AniList too: { MAL ID: { id, status, repeating, progress } }
//   items   everything AniList has under this status, newest change first. Its ID is "al<number>" when
//           it isn't on the MAL list. mal: { status, repeating, progress } there, which can be another status
//   counts  how many titles, for mal, al and all (on either): { titles: on any list, watching: …, completed: …, … }
//   locked  MAL's list can't be loaded: AniList's is shown all the same, but nobody knows which titles are
//           on both, and a change has to go to MAL first. why: what went wrong, for the user
async function getAniListForMyList(kind, status) {
  const { connected, expired } = await aniListClient.getStatus();
  if (expired) return { connected: false, error: 'Your AniList login has expired' };
  if (!connected) return { connected: false };
  let why = null;
  const [entries, onMal] = await Promise.all([
    aniListClient.getList(kind),
    malClient.getListStatuses(kind).catch((err) => {
      console.warn('[AniSync] My List:', err.message);
      why = /authenticated/i.test(err.message) ? 'Your MyAnimeList login has ended'
        : /^(MyAnimeList|Could not)/.test(err.message) ? err.message : 'MyAnimeList did not answer';
    })
  ]);
  const both = {};
  for (const e of entries) if (e.malId) both[e.malId] = { id: e.id, status: e.status, repeating: e.repeating, progress: e.progress };
  const items = entries.filter(e => e.status === status).map(({ entry, about, ...e }) => {
    const mal = onMal?.get(e.malId) || null;
    return { ...e, id: mal ? e.malId : `al${e.id}`, mal };
  }).sort((a, b) => b.updatedAt - a.updatedAt);
  const counts = countTitles(kind, entries, onMal);
  if (!onMal) return { connected: true, both, items, counts, locked: true, why };
  return { connected: true, both, items, counts };
}

// (a title with another status on each site is on two lists of "all", but one title)
function countTitles(kind, entries, onMal) {
  const none = () => ({ titles: 0, ...Object.fromEntries(LIST_STATUSES[kind].map(s => [s, 0])) });
  const al = none(), mal = none(), all = none();
  const add = (to, status) => { if (status in to) to[status]++; };
  for (const { status } of onMal?.values() || []) {
    mal.titles++;
    all.titles++;
    add(mal, status);
    add(all, status);
  }
  for (const e of entries) {
    const there = onMal?.get(e.malId);
    al.titles++;
    add(al, e.status);
    if (!there) all.titles++;
    if (there?.status !== e.status) add(all, e.status);
  }
  return onMal ? { mal, al, all } : { al };
}

async function editAniListOnly(type, { kind, malId: id, progress, status }) {
  const k = kind === 'manga' ? 'manga' : 'anime';
  const removedKey = `${k}:${id}`;
  if (type === 'GET_LIST_STATUS') {
    const now = await aniListClient.readOwn(k, id);
    return { success: true, onList: !!now.status, removed: !now.status && await isRemovedEntry(k, id), ...now };
  }
  const send = async (job) => {
    const r = await aniListClient.mirror(k, id, job);
    if (!r) throw new Error('AniList is not connected');
    if (!r.ok && !r.waiting) throw new Error(r.error || 'AniList did not accept the change');
    return { r, anilist: { ok: r.ok, waiting: !!r.waiting, error: r.error || null } };
  };
  const reply = (now, anilist) => ({ success: true, onList: true, removed: false, repeating: false, ...now, anilist });

  if (type === 'UNDO_REMOVE') {
    const snapshot = (await getRemovedEntries())[removedKey]?.aniListSnapshot;
    if (!snapshot) throw new Error('Nothing to undo');
    const { anilist } = await send({ type: 'restore', snapshot });
    await forgetRemovedEntry(k, id);
    return reply({ status: malStatusOf(k, snapshot.status), repeating: snapshot.status === 'REPEATING', progress: snapshot.progress || 0 }, anilist);
  }

  if (type === 'REMOVE_FROM_LIST') {
    const { r, anilist } = await send({ type: 'remove' });
    const map = await getRemovedEntries();
    map[removedKey] = { snapshot: null, aniListSnapshot: r.snapshot || null, removedAt: Date.now() };
    await recentStore.set({ removed_entries: map });
    return { success: true, onList: false, status: null, repeating: false, removed: true, canUndo: !!r.snapshot, anilist };
  }

  const now = await aniListClient.readOwn(k, id);
  if (type === 'SET_LIST_STATUS') {
    if (!LIST_STATUSES[k].includes(status)) throw new Error('Invalid list status');
    const n = status === 'completed' && now.total > 0 ? now.total : now.progress;
    const { anilist } = await send({ type: 'status', status, n, total: now.total });
    await forgetRemovedEntry(k, id);
    return reply({ status, progress: n, total: now.total }, anilist);
  }

  // SET_PROGRESS: the same rules as for MAL titles
  const unit = k === 'manga' ? 'chapters' : 'episodes';
  if (!Number.isInteger(progress) || progress < 0 || progress > 99999) throw new Error('Invalid episode count');
  if (!now.status) throw new Error('Add it to your list first');
  if (now.status === 'completed') throw new Error(`It's Completed: change its status first to edit the ${unit}`);
  if (now.total > 0 && progress > now.total) throw new Error(`It has only ${now.total} ${unit}`);
  const next = progress > 0 && now.status.startsWith('plan_to_') ? LIST_STATUSES[k][0] : now.status;
  const { anilist } = await send({ type: 'count', n: progress, total: now.total, status: next });
  return reply({ status: next, progress, total: now.total }, anilist);
}

// ---------- Messaging ----------

const LIST_EDITS = ['SET_PROGRESS', 'SET_LIST_STATUS', 'REMOVE_FROM_LIST', 'UNDO_REMOVE'];

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    let changed = null;
    try {
      if (['GET_LIST_STATUS', ...LIST_EDITS].includes(message.type) && isAniListId(message.data?.malId)) {
        sendResponse(await editAniListOnly(message.type, message.data));
        return;
      }
      if (LIST_EDITS.includes(message.type)) changed = await malCopy.hold();
      switch (message.type) {
        case 'LOGIN': {
          if (malClient.authFlow === 'tab' && await onPhone()) {
            await startPhoneLogin('mal', message.data, sendResponse);
            break;
          }
          const result = await malClient.login();
          if (result.pending) {
            // Tab-based login: finished by the tabs.onUpdated listener below
            sendResponse({ success: true, pending: true });
            break;
          }
          await flashBadge('OK');
          sendResponse({ success: true, profile: result.profile });
          break;
        }

        case 'LOGOUT': {
          await chrome.storage.local.remove(['mal_tokens', 'mal_user_profile', 'current_playback', 'current_reading']);
          await aniListClient.forgetCopy(); // it was this account's list
          await malCopy.forget();
          await showRestBadge();
          sendResponse({ success: true });
          break;
        }

        // ----- AniList account (popup) -----

        case 'ANILIST_LOGIN': {
          if (await onPhone()) {
            await startPhoneLogin('anilist', message.data, sendResponse);
            break;
          }
          await aniListClient.login();
          sendResponse({ success: true });
          break;
        }

        // "Done" on the page a login on a phone ends on
        case 'LOGIN_DONE': {
          sendResponse({ success: true });
          await leaveLoginPage(message.data?.tab);
          break;
        }

        // The code from AniList's page, pasted by hand (if the tab wasn't read by itself)
        case 'ANILIST_CODE': {
          const user = await aniListClient.connect(message.data?.code);
          sendResponse({ success: true, user });
          break;
        }

        case 'ANILIST_LOGOUT': {
          await aniListClient.disconnect();
          await malCopy.forget();
          sendResponse({ success: true });
          break;
        }

        // Bring the whole MAL list to AniList. How far it is: storage, ANILIST_COPY_KEY
        case 'ANILIST_COPY': {
          if (message.data?.stop) await aniListClient.stopCopy();
          else if (MAL_COPY_RUNNING.includes((await chrome.storage.local.get(MAL_COPY_KEY))[MAL_COPY_KEY]?.state)) {
            throw new Error('Wait until the copy to MyAnimeList is finished.');
          } else await aniListClient.startCopy();
          sendResponse({ success: true });
          break;
        }

        // The other way: add what only AniList has. step: 'check', 'copy' or 'stop' (mal-copy.js)
        case 'MAL_COPY': {
          const { step } = message.data || {};
          if (step === 'stop') await malCopy.stop();
          else await malCopy.start(step);
          sendResponse({ success: true });
          break;
        }

        case 'GET_STATUS': {
          const { mal_tokens, mal_user_profile, settings, current_playback, current_reading, site_list_meta } =
            await chrome.storage.local.get([
              'mal_tokens',
              'mal_user_profile',
              'settings',
              'current_playback',
              'current_reading',
              'site_list_meta'
            ]);

          const isLoggedIn = !!(mal_tokens && mal_tokens.access_token);
          sendResponse({
            success: true,
            isLoggedIn,
            anilist: await aniListClient.getStatus(),
            profile: mal_user_profile || null,
            settings: { ...DEFAULT_SETTINGS, ...(settings || {}) },
            recentSyncs: await getRecentSyncs(),
            currentPlayback: current_playback || null,
            currentReading: current_reading || null,
            dynamicSitesCount: site_list_meta?.sites || 0,
            siteList: site_list_meta || null,
            canRefreshSites: false
          });
          if (isLoggedIn) aniListClient.checkCopy();
          malCopy.look();
          break;
        }

        case 'REFRESH_SITES_NOW': {
          await loadSiteList();
          const { site_list_meta } = await chrome.storage.local.get('site_list_meta');
          sendResponse({ success: true, siteList: site_list_meta || null });
          break;
        }

        // Popup asks about the current tab's site
        case 'SITE_STATUS': {
          const host = (message.hostname || '').toLowerCase().replace(/^www\./, '');
          const userSites = await getUserSites();
          const builtinAnime = hostInSet(host, await getSupportedDomains());
          const builtinManga = hostInSet(host, await getSupportedMangaDomains());
          const userSite = userSites.find(s => host === s.domain || host.endsWith('.' + s.domain)) || null;
          const needingAccess = await getUserSitesNeedingAccess();
          sendResponse({
            success: true,
            edition: ANISYNC_EDITION.name,
            staticContentScripts: ANISYNC_EDITION.staticContentScripts,
            builtin: builtinAnime || builtinManga,
            builtinAnime,
            builtinManga,
            userSite,
            userSites,
            needingAccess
          });
          break;
        }

        // Popup changed the user's site list: apply it before the tab reloads
        case 'APPLY_USER_SITES': {
          userSitesCache = null;
          await syncUserSiteScripts();
          sendResponse({ success: true });
          break;
        }

        case 'CLEAR_MATCH_CACHE': {
          const removed = await malClient.clearSearchCache();
          sendResponse({ success: true, removed });
          break;
        }

        // A player iframe asks whether the tab it lives in is a supported site.
        case 'FRAME_HELLO': {
          const tabUrl = sender.tab?.url;
          let active = true; // If the tab URL is unavailable, stay active rather than break playback
          if (tabUrl) {
            try {
              active = await isSupportedHost(new URL(tabUrl).hostname);
            } catch (_) {}
          }
          sendResponse({ success: true, active });
          break;
        }

        // Relay progress from a player iframe to the top frame of the same tab.
        // Going through the extension (instead of window.postMessage) means
        // page scripts and ads cannot fake playback progress.
        case 'IFRAME_PROGRESS': {
          if (sender.tab?.id != null && sender.frameId !== 0) {
            chrome.tabs.sendMessage(
              sender.tab.id,
              { type: 'FRAME_PROGRESS', data: message.data },
              { frameId: 0 }
            ).catch(() => {});
          }
          sendResponse({ success: true });
          break;
        }

        case 'UPDATE_PLAYBACK_STATUS': {
          const { animeTitle, episodeNumber, malId, malTitle, matchedMalId, aniList, aniListPart: part, percentage, currentTime, duration, site, eligible, reason, shortVersion, held } = message.data;
          const { current_playback: prev, settings } = await chrome.storage.local.get(['current_playback', 'settings']);

          const sameShow = !!prev && normTitle(prev.animeTitle) === normTitle(animeTitle);
          const sameEpisode = sameShow && Number(prev.episodeNumber) === Number(episodeNumber);
          // What is played while tracking is paused (held: and right after that) doesn't count as watched
          const notCounted = held === true || settings?.paused === true;
          // Only AniList has it: { id, title } there. (Kept while the detector re-checks, like the MAL entry)
          const onAniList = aniList?.id > 0 ? { id: Number(aniList.id), title: String(aniList.title || '') }
            : (eligible == null && sameShow && prev.aniList) || null;

          await chrome.storage.local.set({
            current_playback: {
              animeTitle,
              episodeNumber,
              malId: malId || null,
              // What it matched on MyAnimeList (shown in the popup, so a wrong match is visible)
              malTitle: malTitle || null,
              // The MAL entry it matched (by page ID, title search or "Wrong match?"). Kept
              // while the detector re-checks the same show, so the popup button doesn't flicker
              matchedMalId: Number(matchedMalId) > 0 ? Number(matchedMalId)
                : (!onAniList && sameShow && prev.matchedMalId) || null,
              aniList: onAniList,
              aniListPart: aniListPart(part) || (eligible == null && sameShow && prev.aniListPart) || null,
              // (the popup asks MAL about its own titles)
              aniListRemoved: !!onAniList && await isRemovedEntry('anime', `al${onAniList.id}`),
              percentage,
              // Furthest point reached in this episode (survives seeking back)
              maxPercentage: notCounted ? 0 : Math.max(percentage || 0, sameEpisode ? (prev.maxPercentage ?? prev.percentage ?? 0) : 0),
              currentTime,
              duration,
              // Latest verdict wins; null = the detector is still re-checking, so keep this
              // episode's last verdict (switching episodes briefly reports the old episode
              // with the new video, and that must not cancel the next-episode rule)
              eligible: eligible == null ? (sameEpisode && !!prev.eligible) : !!eligible,
              // Why this episode won't sync (shown in the popup), null when it will
              reason: typeof reason === 'string' ? reason.slice(0, 200) : null,
              // Video much shorter than MAL's episode (likely a cut version), shown in the popup
              shortVersion: shortVersion && shortVersion.videoSeconds > 0 && shortVersion.malSeconds > 0
                ? { videoSeconds: Number(shortVersion.videoSeconds), malSeconds: Number(shortVersion.malSeconds) }
                : null,
              site,
              updatedAt: Date.now()
            }
          });

          // "Moved on to the next episode" rule: if you jump from ep N to ep N+1 of the
          // same show after watching most of ep N (e.g. skipping its ending), ep N counts.
          if (sameShow && !sameEpisode &&
              Number(episodeNumber) === Number(prev.episodeNumber) + 1 &&
              prev.eligible &&
              (prev.maxPercentage ?? prev.percentage ?? 0) >= NEXT_EPISODE_MIN_PERCENT &&
              Date.now() - (prev.updatedAt || 0) < NEXT_EPISODE_WINDOW_MS) {
            handleSyncEpisode(prev.animeTitle, prev.episodeNumber, prev.malId, { seconds: prev.duration }).catch((err) => {
              console.warn('[AniSync] Next-episode sync failed:', err.message);
            });
          }

          sendResponse({ success: true });
          break;
        }

        case 'GET_SYNC_PLAN': {
          const { animeTitle, episodeNumber, duration, malId } = message.data || {};
          const plan = await buildSyncPlan(animeTitle, episodeNumber, duration, malId);
          sendResponse({ success: true, plan });
          break;
        }

        // ----- Manga -----

        case 'GET_MANGA_PLAN': {
          const { mangaTitle, chapterNumber, malId } = message.data || {};
          sendResponse({ success: true, plan: await buildMangaPlan(mangaTitle, chapterNumber, malId) });
          break;
        }

        case 'UPDATE_READING_STATUS': {
          await handleReadingStatus(message.data || {});
          sendResponse({ success: true });
          break;
        }

        case 'SYNC_CHAPTER': {
          const { mangaTitle, chapterNumber, malId, force } = message.data || {};
          sendResponse(await handleSyncChapter(mangaTitle, chapterNumber, malId, force === true));
          break;
        }

        // Popup: "Wrong match?" -> always use this MAL entry for this title
        case 'SET_MATCH_OVERRIDE': {
          const { kind, title, malId } = message.data || {};
          const k = kind === 'manga' ? 'manga' : 'anime';
          const entry = await malClient.setOverride(k, title, malId);
          // Show the new match right away
          const key = k === 'manga' ? 'current_reading' : 'current_playback';
          const { [key]: cur } = await chrome.storage.local.get(key);
          const curTitle = k === 'manga' ? cur?.mangaTitle : cur?.animeTitle;
          if (cur && normTitle(curTitle) === normTitle(title)) {
            await chrome.storage.local.set({ [key]: { ...cur, malId: entry.id, malTitle: entry.title, aniList: null, aniListPart: null, aniListRemoved: false, ...(k === 'anime' ? { matchedMalId: entry.id } : {}) } });
          }
          sendResponse({ success: true, entry: { id: entry.id, title: entry.title } });
          break;
        }

        case 'SYNC_EPISODE': {
          const { animeTitle, episodeNumber, malId, duration, force } = message.data;
          const syncResult = await handleSyncEpisode(animeTitle, episodeNumber, malId, { seconds: Number(duration) || 0, force: force === true });
          sendResponse(syncResult);
          break;
        }

        // ----- Popup: My List page and the list status button -----

        case 'GET_MY_LIST': {
          const { kind, status, offset } = message.data || {};
          const k = kind === 'manga' ? 'manga' : 'anime';
          const allowed = k === 'manga'
            ? ['reading', 'completed', 'on_hold', 'dropped', 'plan_to_read']
            : ['watching', 'completed', 'on_hold', 'dropped', 'plan_to_watch'];
          if (!allowed.includes(status)) throw new Error('Invalid list status');
          const data = await malClient.getUserList(k, status, Math.max(0, parseInt(offset, 10) || 0), 50);
          const items = (data.data || []).map(({ node = {}, list_status: ls = {} }) => ({
            id: node.id,
            // English title when MAL has one (usually shorter and easier to recognise)
            title: node.alternative_titles?.en?.trim() || node.title || `#${node.id}`,
            mainTitle: node.title || '',
            picture: node.main_picture?.medium || null,
            status: ls.status || status,
            progress: (k === 'manga' ? ls.num_chapters_read : ls.num_episodes_watched) || 0,
            total: (k === 'manga' ? node.num_chapters : node.num_episodes) || 0,
            score: ls.score || 0,
            updatedAt: Date.parse(ls.updated_at) || 0,
            repeating: ls.is_rewatching === true || ls.is_rereading === true
          })).filter(item => item.id > 0);
          sendResponse({ success: true, items, hasMore: !!data.paging?.next });
          break;
        }

        // My List: what AniList adds to it (asked separately, so it can't hold up MAL's list)
        case 'GET_ANILIST_LIST': {
          const k = message.data?.kind === 'manga' ? 'manga' : 'anime';
          if (!LIST_STATUSES[k].includes(message.data?.status)) throw new Error('Invalid list status');
          // Offline or busy is normal: the popup says so, and shows MAL's list alone
          const part = await getAniListForMyList(k, message.data.status).catch((err) => ({ connected: true, error: err.message }));
          sendResponse({ success: true, ...part });
          break;
        }

        // My List → search box: find any title on MAL, to add it to one of the lists
        case 'SEARCH_MAL': {
          const { kind, query, offset } = message.data || {};
          const k = kind === 'manga' ? 'manga' : 'anime';
          const q = String(query || '').replace(/\s+/g, ' ').trim();
          // MAL refuses shorter searches
          if (q.length < 3) throw new Error('Type at least 3 letters to search');
          const data = await malClient.searchTitles(k, q, Math.max(0, parseInt(offset, 10) || 0), 15);
          const items = (data.data || []).map(({ node = {} }) => {
            const ls = node.my_list_status || null;
            return {
              id: node.id,
              title: node.alternative_titles?.en?.trim() || node.title || `#${node.id}`,
              mainTitle: node.title || '',
              picture: node.main_picture?.medium || null,
              mediaType: node.media_type || '',
              total: (k === 'manga' ? node.num_chapters : node.num_episodes) || 0,
              // finished_airing / currently_airing / not_yet_aired (manga: currently_publishing, ...)
              release: node.status || '',
              year: node.start_season?.year || parseInt(node.start_date, 10) || 0,
              onList: !!ls?.status,
              status: ls?.status || null,
              progress: (k === 'manga' ? ls?.num_chapters_read : ls?.num_episodes_watched) || 0,
              score: ls?.score || 0,
              repeating: ls?.is_rewatching === true || ls?.is_rereading === true
            };
          }).filter(item => item.id > 0);
          sendResponse({ success: true, items, hasMore: !!data.paging?.next });
          break;
        }

        case 'GET_LIST_STATUS': {
          const { kind, malId } = message.data || {};
          const k = kind === 'manga' ? 'manga' : 'anime';
          const id = parseInt(malId, 10);
          if (!(id > 0)) throw new Error('Missing MyAnimeList ID');
          const { listStatus, total } = await readListStatus(k, id);
          const removed = !listStatus?.status && await isRemovedEntry(k, id);
          sendResponse({ success: true, ...listStatusForPopup(listStatus, removed, k, total || 0) });
          break;
        }

        // The same title on AniList (asked separately, so it can't hold up MAL's answer).
        // there: { id, entry }, null = AniList doesn't have it. part: see pickAnime
        case 'GET_ANILIST_STATUS': {
          const { kind, malId, n, part } = message.data || {};
          const id = parseInt(malId, 10);
          if (!(id > 0)) throw new Error('Missing MyAnimeList ID');
          if (!(await aniListClient.getStatus()).connected) {
            sendResponse({ success: true, connected: false });
            break;
          }
          // Offline or busy is normal: the card says so
          const answer = await aniListClient.readFor(kind === 'manga' ? 'manga' : 'anime', id, Number(n) || 0, aniListPart(part))
            .then((there) => ({ there }), (err) => ({ error: err.message }));
          sendResponse({ success: true, connected: true, ...answer });
          break;
        }

        // Popup −/+ (or a typed number): set how many episodes / chapters are done
        case 'SET_PROGRESS': {
          const { kind, malId, progress } = message.data || {};
          const k = kind === 'manga' ? 'manga' : 'anime';
          const id = parseInt(malId, 10);
          // Only a real number: Number(null) / Number('') would be 0 and wipe the count
          const n = typeof progress === 'number' ? progress : NaN;
          if (!(id > 0) || !Number.isInteger(n) || n < 0 || n > 99999) throw new Error('Invalid episode count');

          const { total, listStatus } = await readListStatus(k, id);
          const unit = k === 'manga' ? 'chapters' : 'episodes';
          if (!listStatus?.status) throw new Error('Add it to your list first');
          if (listStatus.status === 'completed') throw new Error(`It's Completed: change its status first to edit the ${unit}`);
          if (total > 0 && n > total) throw new Error(`It has only ${total} ${unit}`);

          const fields = { [k === 'manga' ? 'num_chapters_read' : 'num_watched_episodes']: n };
          // Like MAL: starting a planned title moves it to Watching / Reading
          const planned = k === 'manga' ? 'plan_to_read' : 'plan_to_watch';
          if (n > 0 && listStatus.status === planned) fields.status = k === 'manga' ? 'reading' : 'watching';

          const result = await malClient.patchListStatus(k, id, fields);
          await forgetSyncMarkers(k, id);
          sendResponse(await mirrorEdit(k, id, 'count', { success: true, ...listStatusForPopup(result, false, k, total || 0) }));
          break;
        }

        case 'SET_LIST_STATUS': {
          const { kind, malId, status } = message.data || {};
          const k = kind === 'manga' ? 'manga' : 'anime';
          const id = parseInt(malId, 10);
          const allowed = k === 'manga'
            ? ['reading', 'completed', 'on_hold', 'dropped', 'plan_to_read']
            : ['watching', 'completed', 'on_hold', 'dropped', 'plan_to_watch'];
          if (!(id > 0) || !allowed.includes(status)) throw new Error('Invalid list status');

          const fields = { status };
          let total = null;
          if (status === 'completed') {
            // MAL doesn't fill in the count by itself: "Completed, 5/12" otherwise
            ({ total } = await readListStatus(k, id));
            if (total > 0) fields[k === 'manga' ? 'num_chapters_read' : 'num_watched_episodes'] = total;
          }
          const result = await malClient.patchListStatus(k, id, fields);
          // Picking a status puts a removed entry back under auto-sync
          await forgetRemovedEntry(k, id);
          sendResponse(await mirrorEdit(k, id, 'status', { success: true, ...listStatusForPopup(result, false, k, total) }));
          break;
        }

        case 'REMOVE_FROM_LIST': {
          const { kind, malId } = message.data || {};
          const k = kind === 'manga' ? 'manga' : 'anime';
          const id = parseInt(malId, 10);
          if (!(id > 0)) throw new Error('Missing MyAnimeList ID');

          // Keep what the entry looked like, for Undo. A plain read leaves out counters,
          // tags and comments; MAL's reply to an update (same status, nothing changes)
          // has all of them.
          const { listStatus } = await readListStatus(k, id);
          let snapshot = null;
          if (listStatus?.status) {
            const full = await malClient.patchListStatus(k, id, { status: listStatus.status });
            snapshot = { ...listStatus, ...full };
          }
          await malClient.deleteListStatus(k, id);

          const map = await getRemovedEntries();
          map[`${k}:${id}`] = { snapshot, removedAt: Date.now() };
          await recentStore.set({ removed_entries: map });
          // Same on AniList; its own entry (score, notes, ...) is kept for Undo too
          const onAniList = await aniListClient.mirror(k, id, { type: 'remove' });
          if (onAniList?.snapshot) {
            const latest = await getRemovedEntries();
            if (latest[`${k}:${id}`]) {
              latest[`${k}:${id}`].aniListSnapshot = onAniList.snapshot;
              await recentStore.set({ removed_entries: latest });
            }
          }
          // The "already synced up to N" marker no longer matches the list: if the user
          // adds it back, the next episode / chapter must reach MAL again
          const title = (message.data?.title || '').toLowerCase().trim();
          if (title) await chrome.storage.local.remove(`${k === 'manga' ? MANGA_MARKER_PREFIX : ANIME_MARKER_PREFIX}${title}`);
          await forgetSyncMarkers(k, id);
          sendResponse({
            success: true, ...listStatusForPopup(null, true, k), canUndo: !!snapshot,
            anilist: onAniList && { ok: onAniList.ok, waiting: !!onAniList.waiting, error: onAniList.error || null }
          });
          break;
        }

        case 'UNDO_REMOVE': {
          const { kind, malId } = message.data || {};
          const k = kind === 'manga' ? 'manga' : 'anime';
          const id = parseInt(malId, 10);
          const map = await getRemovedEntries();
          const { snapshot, aniListSnapshot } = map[`${k}:${id}`] || {};
          if (!snapshot) throw new Error('Nothing to undo');

          let result;
          try {
            result = await malClient.patchListStatus(k, id, listStatusToFields(k, snapshot, true));
          } catch (err) {
            // Start / finish dates aren't in MAL's documented fields: retry without them
            console.warn('[AniSync] Restoring with dates failed, retrying without:', err.message);
            result = await malClient.patchListStatus(k, id, listStatusToFields(k, snapshot, false));
          }
          await forgetRemovedEntry(k, id);
          const reply = { success: true, ...listStatusForPopup(result, false, k) };
          if (aniListSnapshot) {
            const r = await aniListClient.mirror(k, id, { type: 'restore', snapshot: aniListSnapshot });
            sendResponse({ ...reply, anilist: r && { ok: r.ok, waiting: !!r.waiting, error: r.error || null } });
          } else {
            sendResponse(await mirrorEdit(k, id, 'status', reply));
          }
          break;
        }

        default:
          sendResponse({ success: false, error: 'Unknown message type' });
      }
    } catch (err) {
      console.error('AniSync service worker error:', err);
      sendResponse({ success: false, error: err.message });
    } finally {
      changed?.();
    }
  })();

  return true;
});

// ---------- Sync ----------

// ---------- Sync planning (works for any length: 2-min shorts to 2-hour movies) ----------
//
// For each video the detector asks for a plan. Using MAL's data for the show we:
//  1. check the video is about as long as an episode of that show should be
//     (filters fan edits, reactions, compilations without fixed length rules),
//  2. resolve movies (no episode number on the page) to episode 1,
//  3. find where the ending starts (AniSkip community data, or an estimate),
//  4. sync at whichever comes first: the user's threshold or the ending,
//     but never before half the video.

const LENGTH_RATIO_MIN = 0.6;   // shorter than 60% of MAL's length -> not the episode
const LENGTH_RATIO_MAX = 4;     // longer than 4x -> compilation (allows double-length specials)
const LENGTH_RATIO_MIN_EXACT = 0.3; // when the site gave the exact MAL ID: only rule out clips
// (nothing to say when one of the two isn't known)
const fitsLength = (seconds, episode) => !(seconds > 0 && episode > 0) ||
  (seconds / episode >= LENGTH_RATIO_MIN && seconds / episode <= LENGTH_RATIO_MAX);
// A counted video this much shorter than MAL's length is probably a cut version: tell the user
const SHORT_VERSION_RATIO = 0.75;

function formatMinutes(seconds) {
  const m = seconds / 60;
  return `${m < 10 ? Math.round(m * 10) / 10 : Math.round(m)} min`;
}
const MIN_SYNC_FRACTION = 0.5;
// Sync this many seconds before the ending starts (3% of the video, within these bounds)
const ENDING_GRACE_MIN_SECONDS = 5;
const ENDING_GRACE_MAX_SECONDS = 15;
const ANISKIP_API = 'https://api.aniskip.com/v2/skip-times';
const ANISKIP_TTL_FOUND_MS = 30 * 24 * 60 * 60 * 1000;
const ANISKIP_TTL_MISSING_MS = 3 * 24 * 60 * 60 * 1000;

// Credits scale with length: ~70s for a short, ~2.5 min for TV, up to 10 min for movies
function estimateCreditsSeconds(duration) {
  return Math.min(600, Math.max(60, 60 + 0.06 * duration));
}

// Ending (ED) start time from AniSkip, scaled to this video's length. null if unknown.
async function getAniSkipEnding(malId, episode, duration) {
  const key = `${ANISKIP_PREFIX}${malId}_${episode}`;
  let entry = (await chrome.storage.local.get(key))[key];
  const fresh = entry && Date.now() - entry.at < (entry.edStart == null ? ANISKIP_TTL_MISSING_MS : ANISKIP_TTL_FOUND_MS);

  if (!fresh) {
    try {
      const url = `${ANISKIP_API}/${malId}/${episode}?types[]=ed&types[]=mixed-ed&episodeLength=${Math.round(duration)}`;
      const res = await fetch(url);
      if (!res.ok && res.status !== 404) throw new Error(`AniSkip HTTP ${res.status}`);
      const data = res.ok ? await res.json() : {};
      const hit = (data.results || []).find(r => r.skipType === 'ed' || r.skipType === 'mixed-ed');
      entry = {
        edStart: hit ? hit.interval.startTime : null,
        length: hit ? (hit.episodeLength || 0) : 0,
        at: Date.now()
      };
      await chrome.storage.local.set({ [key]: entry });
    } catch (err) {
      console.warn('[AniSync] AniSkip lookup failed:', err.message);
      return null;
    }
  }

  if (entry.edStart == null) return null;
  let start = entry.edStart;
  // Timestamps were recorded on a slightly different cut: scale to this video
  if (entry.length > 0 && Math.abs(entry.length - duration) / duration > 0.03) {
    start = start * (duration / entry.length);
  }
  return start >= duration * 0.4 && start < duration ? start : null;
}

// ---------- Which anime is it? ----------
//
// MyAnimeList is asked first, and its entry is used whenever it has the anime. But some anime (mostly
// Chinese / Korean ones, and their later seasons) are only on AniList, and for those MAL's closest title is
// another one, often an earlier season. With AniList connected, it is asked when MAL has nothing, isn't
// sure, or its entry can't have this episode:
//   { anime }    save it under this MAL entry (null = found nowhere). Also when MAL's search doesn't know
//                the name but AniList does, with the MAL ID
//   { aniList }  only AniList has it (findByName)
//   { anime, part, offset }  AniList has two parts where MAL has one entry ("The Final Chapters", 1 + 1
//                episodes): this is AniList's second part, and MAL counts its episodes on from offset
// seconds: how long the video is, if known. Throws when MAL has nothing and AniList can't be asked.
async function pickAnime(title, episode, pageMalId, seconds = 0) {
  const anime = await malClient.resolveAnime(title, pageMalId);
  // Picked by hand, or named by the page itself: that is the one
  if (await malClient.getOverride('anime', title) || (anime && Number(pageMalId) === anime.id)) return { anime };

  const n = episode >= 1 ? episode : 1;
  let info = null, best = 0, tooLong = false;
  if (anime) {
    info = await malClient.getAnimeInfo(anime.id);
    best = Math.max(0, ...(info.names || []).map(name => aniListClient.alike(title, name, true)));
    tooLong = !fitsLength(seconds, info.avgDuration);
    if (best >= ANILIST_SEARCH_MIN_SCORE && !(info.numEpisodes > 0 && n > info.numEpisodes) && !tooLong) return { anime };
  }

  try {
    const find = (length) => aniListClient.findByName('anime', title, n, { seconds: length, mainOnly: true, linked: true, out: true });
    // (nothing on MAL: also one the video doesn't fit, so the popup can say that this is why)
    const there = await find(seconds) || (!anime && await find(0));
    // (the video isn't an episode of MAL's: a clip isn't one of an anime of unknown length either)
    if (!there || (anime && there.malId === anime.id) || (tooLong && !there.seconds)) return { anime };

    if (!there.malId) {
      for (const before of there.total > 0 ? there.after || [] : []) {
        const whole = await malClient.getAnimeById(before.malId).catch(() => null);
        if (whole && whole.num_episodes === before.total + there.total) return { anime: whole, part: there, offset: before.total };
      }
    }
    // MAL's entry can still be the right one: the same anime with another spelling, or the user has it on
    // the list and only the spelling differs (best > 0: the season is the same)
    if (anime && best > 0) {
      if (!there.malId && aniListClient.sameTitle('anime', info, there)) return { anime };
      if ((await malClient.getListStatus(anime.id)).listStatus?.status) return { anime };
    }
    const onMal = there.malId && await malHas('anime', there.malId);
    return onMal ? { anime: onMal } : { aniList: there };
  } catch (err) {
    if (anime) return { anime }; // AniList must not hold up what MAL has
    throw err;
  }
}

// The MAL entry of an ID that AniList gave. null = MAL has deleted it since
async function malHas(kind, id) {
  try {
    return await (kind === 'manga' ? malClient.getMangaById(id) : malClient.getAnimeById(id));
  } catch (err) {
    if (/\b404\b/.test(err.message)) return null;
    throw err;
  }
}

// AniList's second part of a MAL entry, from a message: { id, offset } or null
const aniListPart = (part) => part?.id > 0 ? { id: Number(part.id), offset: Number(part.offset) || 0 } : null;

async function buildSyncPlan(animeTitle, episodeNumber, duration, malId = null) {
  if (!animeTitle || !(duration > 0)) return { available: false, reason: 'missing data' };
  const token = await malClient.getValidAccessToken();
  if (!token) return { available: false, reason: 'not logged in' };

  const { anime, aniList, part, offset = 0 } = await pickAnime(animeTitle, parseInt(episodeNumber, 10), malId, duration);
  if (!anime && !aniList) {
    const both = (await aniListClient.getStatus()).connected;
    return { available: true, eligible: false, reason: both ? 'no confident match on MyAnimeList or AniList' : 'no confident MyAnimeList match' };
  }
  const matched = aniList ? { malId: null, malTitle: null, aniList: { id: aniList.id, title: aniList.title } }
    : { malId: anime.id, malTitle: anime.title, aniListPart: part ? { id: part.id, offset } : null };
  const site = aniList ? 'AniList' : 'MyAnimeList';
  // Matched, but refused: still tell the popup which entry it matched
  const refuse = (reason) => ({ available: true, eligible: false, ...matched, reason });

  const info = aniList ? { numEpisodes: aniList.total, avgDuration: aniList.seconds, mediaType: aniList.single ? 'movie' : 'unknown' }
    : await malClient.getAnimeInfo(anime.id);
  const singleEpisode = (part ? part.total : info.numEpisodes) === 1 || info.mediaType === 'movie';

  let episode = parseInt(episodeNumber, 10);
  if (!(episode >= 1)) {
    if (!singleEpisode) return refuse('no episode number on the page');
    episode = 1; // movie / one-shot special
  }
  if (info.numEpisodes > 0 && episode + offset > info.numEpisodes) {
    return refuse(`${(aniList || anime).title} has only ${info.numEpisodes} episodes`);
  }

  // The page itself named this exact MAL entry (or the user picked it by hand): it's the
  // episode, not a fan edit, so only rule out clips. Sites often stream a shorter cut
  // than MAL's length (e.g. adult scenes removed: 7 min on MAL, 3.5 min on the site),
  // and watching that cut should still count.
  const overrideId = await malClient.getOverride('anime', animeTitle);
  const exactEntry = !!anime && (Number(malId) === anime.id || Number(overrideId) === anime.id);
  const minRatio = exactEntry ? LENGTH_RATIO_MIN_EXACT : LENGTH_RATIO_MIN;

  let lengthChecked = false;
  if (info.avgDuration > 0) {
    const ratio = duration / info.avgDuration;
    if (ratio < minRatio || ratio > LENGTH_RATIO_MAX) {
      return refuse(`video is ${formatMinutes(duration)} but ${site} says episodes are ~${formatMinutes(info.avgDuration)}`);
    }
    lengthChecked = true;
  }
  // Counts, but much shorter than MAL's episode: the site may have cut scenes
  const shortVersion = info.avgDuration > 0 && duration / info.avgDuration < SHORT_VERSION_RATIO
    ? { videoSeconds: Math.round(duration), malSeconds: Math.round(info.avgDuration) }
    : null;

  const { settings } = await chrome.storage.local.get('settings');
  const s = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  // Settings -> Sync Shortened Episodes turned off: a cut version doesn't count
  if (shortVersion && s.syncShortVersions === false) {
    return refuse(`this site's version is shortened (${formatMinutes(duration)} of ~${formatMinutes(info.avgDuration)}) and syncing shortened episodes is off`);
  }

  let endingStart = null;
  let endingSource = 'estimate';
  if (s.useAniSkip !== false && anime) { // (AniSkip only knows MAL IDs)
    endingStart = await getAniSkipEnding(anime.id, episode + offset, duration);
    if (endingStart != null) endingSource = 'aniskip';
  }
  if (endingStart == null) endingStart = duration - estimateCreditsSeconds(duration);

  // Stopping right as the ending begins must count: timestamps are a few seconds off,
  // and people close the video when they see the credits start
  const grace = Math.max(ENDING_GRACE_MIN_SECONDS, Math.min(ENDING_GRACE_MAX_SECONDS, duration * 0.03));
  const threshold = Math.min(100, Math.max(1, s.syncThreshold || 80)) / 100;
  const syncAt = Math.max(duration * MIN_SYNC_FRACTION, Math.min(duration * threshold, endingStart - grace));

  return {
    available: true,
    eligible: true,
    lengthChecked,
    ...matched,
    episode,
    mediaType: info.mediaType,
    expectedDuration: info.avgDuration,
    endingStart: Math.round(endingStart),
    endingSource,
    syncAt: Math.round(syncAt),
    shortVersion
  };
}

// Next-episode rule: how much of the previous episode must have been watched,
// and how long ago at most
const NEXT_EPISODE_MIN_PERCENT = 50;
const NEXT_EPISODE_WINDOW_MS = 60 * 60 * 1000;

function normTitle(t) {
  return (t || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

// In-flight syncs keyed by title+episode, so duplicate requests from several
// frames or tabs share one MAL update instead of racing each other.
const inFlightSyncs = new Map();

// seconds: the video's length, if known. force: the popup's Force Sync Now
function handleSyncEpisode(animeTitle, episodeNumber, malId = null, { seconds = 0, force = false } = {}) {
  const key = `${(animeTitle || '').toLowerCase().trim()}#${episodeNumber}`;
  if (inFlightSyncs.has(key)) return inFlightSyncs.get(key);

  const promise = malCopy.others(() => doSyncEpisode(animeTitle, episodeNumber, malId, { seconds, force }).then(forPart))
    .then((result) => mirrorSync('anime', result))
    .finally(() => inFlightSyncs.delete(key));
  inFlightSyncs.set(key, promise);
  return promise;
}

// Is episode / chapter n really on MAL, as the marker says? null = no: the user removed the title
// or lowered its count on the website, so it has to be saved again. MAL needing nothing doesn't
// mean AniList is up to date: { aniList } is what to tell it. Old markers don't say which entry
// they are for, and a title removed this session stays removed.
async function checkMarker(kind, marker, n) {
  if (!(marker?.id > 0) || await isRemovedEntry(kind, marker.id)) return { aniList: null };
  try {
    const { total, listStatus } = await readListStatus(kind, marker.id);
    const count = (kind === 'manga' ? listStatus?.num_chapters_read : listStatus?.num_episodes_watched) || 0;
    if (!listStatus?.status || count < n) return null;
    return { aniList: { id: marker.id, n: count, total: total || 0, status: listStatus.status } };
  } catch (_) {
    return { aniList: { id: marker.id, n: marker.n } }; // MAL can't be asked now: trust the marker
  }
}

// Auto-sync leaves a title alone that was removed in AniSync: say so once per browser session
async function skipRemoved(kind, id, title) {
  const map = await getRemovedEntries();
  const entry = map[`${kind}:${id}`];
  if (entry && !entry.told) {
    entry.told = true;
    await recentStore.set({ removed_entries: map });
    await showNotification('AniSync: Not Saved', `You removed ${title} from your list, so it isn't saved. Open AniSync to add it again.`);
  }
  return { success: true, alreadySynced: true, removed: true, message: `${title} was removed from your list this session, so it isn't synced.` };
}

// Decide which list status to send, or null to leave it unchanged.
// activeStatus is 'watching' for anime and 'reading' for manga.
function decideStatus(listStatus, ep, totalEpisodes, autoUpdateStatus, activeStatus = 'watching') {
  const current = listStatus?.status || null;
  const isFinal = totalEpisodes > 0 && ep >= totalEpisodes;

  // Not on the list yet: an entry needs a status
  if (!current) return isFinal ? 'completed' : activeStatus;
  if (!autoUpdateStatus) return null;
  if (isFinal) return 'completed';
  if (current === activeStatus) return null;
  // plan_to_watch / plan_to_read / on_hold / dropped -> resuming means watching / reading
  if (current !== 'completed') return activeStatus;
  return null;
}

// ---------- Start / finish dates ----------
// Only for what was really watched / read (auto-sync), never for popup changes: the start date
// with episode 1, the finish date when auto-sync completes the title. Somebody who starts in the
// middle gets no start date (unknown), and a date that is already there is never changed.

// The user's own day, as MAL writes it: "2026-12-27"
function todayDate() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// After MAL accepted episode / chapter n. before = the list entry as it was, status = the one
// just sent (null = unchanged). Returns the dates for AniList.
async function fillDates(kind, id, before, n, status, settings) {
  if (settings.fillDates === false) return {};
  const started = n === 1;
  const finished = status === 'completed' && before?.status !== 'completed';
  const fields = {};
  if (started && !before?.start_date) fields.start_date = todayDate();
  if (finished && !before?.finish_date) fields.finish_date = todayDate();
  if (Object.keys(fields).length) {
    // A request of its own: MAL's documentation doesn't list these two fields for updates, so
    // a refusal must not cost the episode
    await malClient.patchListStatus(kind, id, fields)
      .catch((err) => console.warn('[AniSync] MAL did not take the dates:', err.message));
  }
  return {
    ...(started && { startedOn: before?.start_date || fields.start_date }),
    ...(finished && { finishedOn: before?.finish_date || fields.finish_date })
  };
}

// One entry on MAL, two parts on AniList (pickAnime): what goes to AniList is for its second part
function forPart({ part, ...result }) {
  if (!part || !result.aniList) return result;
  return { ...result, aniList: { ...result.aniList, id: `al${part.id}`, n: result.aniList.n - part.offset, total: part.total } };
}

async function doSyncEpisode(animeTitle, episodeNumber, malId = null, { seconds = 0, force = false } = {}) {
  const token = await malClient.getValidAccessToken();
  if (!token) {
    return { success: false, error: 'User is not logged in to MyAnimeList' };
  }

  let ep = parseInt(episodeNumber, 10);
  if (!animeTitle || isNaN(ep) || ep < 1) {
    return { success: false, error: 'Invalid title or episode number' };
  }

  const { settings } = await chrome.storage.local.get('settings');
  const s = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  if (s.paused && !force) return { success: false, error: 'Tracking is paused' };

  const syncLockKey = `${ANIME_MARKER_PREFIX}${animeTitle.toLowerCase().trim()}`;
  const marker = (await chrome.storage.local.get(syncLockKey))[syncLockKey];
  const lastSyncedEpisode = markerNumber(marker);
  let picked = null, failed = null;
  try {
    picked = await pickAnime(animeTitle, ep, malId, seconds);
  } catch (err) {
    failed = err; // (can't be looked up now, but it may be saved already)
  }
  const part = picked?.part && { id: picked.part.id, total: picked.part.total, offset: picked.offset };
  if (part) ep += part.offset;
  // With rewatch tracking on, a completed show must still reach MAL (to mark the rewatch).
  // A marker for another entry says nothing: before 1.9.4 an anime MAL doesn't have could be
  // taken for its closest title there
  const other = picked?.aniList || (picked?.anime && marker?.id > 0 && picked.anime.id !== Number(marker.id));
  if (!s.trackRewatches && !other && lastSyncedEpisode && lastSyncedEpisode >= ep) {
    const there = await checkMarker('anime', marker, ep);
    if (there) return { success: true, alreadySynced: true, message: `Episode ${ep} already synced.`, aniList: there.aniList, part };
  }
  if (failed) throw failed;

  const { anime, aniList: onlyThere } = picked;
  if (onlyThere) return saveOnAniListOnly('anime', onlyThere, ep, s, force);
  if (!anime) {
    const both = (await aniListClient.getStatus()).connected;
    return { success: false, error: `No confident match for "${animeTitle}" on MyAnimeList${both ? ' or AniList' : ''}` };
  }
  if (await isRemovedEntry('anime', anime.id)) return skipRemoved('anime', anime.id, anime.title);

  // Always read the live list status; the search cache may be days old
  const { numEpisodes, listStatus } = await malClient.getListStatus(anime.id);
  const totalEpisodes = numEpisodes || anime.num_episodes || 0;

  if (totalEpisodes > 0 && ep > totalEpisodes) {
    return { success: false, error: `Episode ${ep} exceeds ${anime.title}'s ${totalEpisodes} episodes — likely a wrong match` };
  }

  const currentMALWatched = listStatus?.num_episodes_watched || 0;
  if (s.trackRewatches && listStatus?.status === 'completed' && !isNewPart(currentMALWatched, ep)) {
    return { ...await handleRepeat('anime', anime, ep, totalEpisodes, listStatus), part };
  }

  if (currentMALWatched >= ep) {
    await chrome.storage.local.set({ [syncLockKey]: { n: currentMALWatched, id: anime.id } });
    return { success: true, alreadySynced: true, message: `MAL is already at episode ${currentMALWatched}.`, aniList: { id: anime.id, n: currentMALWatched, total: totalEpisodes, status: listStatus?.status }, part };
  }

  const status = decideStatus(listStatus, ep, totalEpisodes, s.autoUpdateStatus !== false);

  const updateResult = await malClient.updateWatchProgress(anime.id, ep, status);
  await chrome.storage.local.set({ [syncLockKey]: { n: ep, id: anime.id } });
  const repeatOver = await endRepeat('anime', anime.id, listStatus, s);
  const dates = await fillDates('anime', anime.id, listStatus, ep, status, s);
  if (part && ep - part.offset === 1 && s.fillDates !== false) dates.startedOn = todayDate(); // (its own start on AniList)

  const syncRecord = {
    animeId: anime.id,
    title: anime.title,
    episode: ep,
    totalEpisodes,
    imageUrl: anime.main_picture?.medium || null,
    syncedAt: Date.now()
  };

  await addRecentSync(syncRecord, r => r.animeId === anime.id && r.episode === ep);

  await flashBadge(`EP${ep}`);
  const notice = { title: 'AniSync: Progress Synced!', text: `Updated ${anime.title} to Episode ${ep}` };

  return { success: true, anime, updateResult, notice, aniList: { id: anime.id, n: ep, total: totalEpisodes, status: updateResult?.status || status || listStatus?.status, dates, repeatOver }, part };
}

// ---------- Manga (chapters) ----------
//
// The detector on a manga reader reports the title + chapter from the URL / page title,
// how far down the chapter you are and how long you've actually been reading it. A
// chapter counts as read when you reach its end, or when you move on to the next
// chapter after reading this one for a while. Decimal chapters (10.5) count as the
// whole chapter before them, because MyAnimeList only counts whole chapters, and
// progress on MAL never moves backwards.

// Moving on to the next chapter only counts the previous one after this much reading, or
// when the detector saw most of it pass the screen (readThrough: fast readers)
const NEXT_CHAPTER_MIN_SECONDS = 20;
// Page-by-page readers: this many pages in at least this many seconds (as in the detector)
const FAST_READ_PAGES = 8;
const FAST_READ_SECONDS = 3;
const NEXT_CHAPTER_WINDOW_MS = 2 * 60 * 60 * 1000;

// Is MAL's match really this manga? Two different ones can share a name ("Spring Is Coming"
// is a 106-chapter manhua, and another name of a 4-chapter manga on MAL).
//   wrong     nothing found, or it has fewer chapters
//   doubtful  found by title only, and the title is just one of its other names
//   novel     found by title only, and it is the novel (a chapter only counts on a page with pictures)
//   sure      none of these, or it was picked by hand, or is on the user's list
async function checkMangaMatch(title, pageMalId, manga, chapter) {
  if (!manga || !(chapter >= 1)) return { wrong: !manga, doubtful: false, novel: false, sure: false };
  const info = await malClient.getMangaInfo(manga.id);
  const named = Number(pageMalId) === manga.id;
  const wrong = info.numChapters > 0 && chapter > info.numChapters;
  const doubtful = !named && Math.max(0, ...(info.names || []).slice(0, 2).map(n => malClient._similarity(title, n))) < 0.9;
  const novel = !named && NOVEL_TYPES.includes(info.mediaType);
  if (!wrong && !doubtful && !novel) return { wrong, doubtful, novel, sure: true };
  const byHand = !!(await malClient.getOverride('manga', title));
  const listed = !byHand && !!(await malClient.getMangaListStatus(manga.id)).listStatus?.status;
  return { wrong, doubtful, novel, byHand, listed, sure: byHand || listed };
}

// The MAL ID of a title that AniList has without one (from findByName, or on the user's list). MAL can still
// have it, under another name: "The Tang Clan Chronicles" is "Dangmunjeon" on AniList. The original name is
// the same on both, and the year and the number of chapters must agree too (sameTitle): in 3448 popular
// manga with a known MAL ID, these three never pointed to another one. An anime must be from the very same
// year: two seasons can have one name and 12 episodes each (Kaguya-sama, 2019 and 2020).
// null = MAL doesn't have it. manga: what MAL's search found for the site's name, it can be the one
const NOT_ON_MAL_TTL_MS = 60 * 60 * 1000;

async function findOnMal(kind, there, manga = null) {
  const key = `${kind === 'manga' ? MANGA_SEARCH_CACHE_PREFIX : SEARCH_CACHE_PREFIX}al:${there.id}`;
  const { [key]: hit } = await chrome.storage.local.get(key);
  if (hit && Date.now() - hit.cachedAt < (hit.malId ? ANILIST_SEARCH_TTL_MS : NOT_ON_MAL_TTL_MS)) return hit.malId;
  const sameSort = ({ mediaType, year }) => kind === 'manga' ? NOVEL_TYPES.includes(mediaType) === !!there.novel
    : (mediaType === 'music') === !!there.music && !!year && year === there.year;
  const same = (info) => sameSort(info) && aniListClient.sameTitle(kind, info, there) && (info.original && there.native
    ? aniListClient.sameName(info.original, there.native)
    : info.names.slice(0, 2).some(a => there.names.some(b => aniListClient.sameName(a, b))));
  const found = manga && await malClient.getMangaInfo(manga.id);
  let malId = found && same(found) ? manga.id : null;
  let answered = !!malId; // (nothing at all for any name: its search may be broken, so ask again next time)
  for (const name of new Set([there.native, ...there.names].filter(Boolean))) {
    if (malId) break;
    const entries = await malClient.searchEntries(kind, name);
    answered = answered || entries.length > 0;
    malId = entries.find(same)?.id || null;
  }
  if (answered) await chrome.storage.local.set({ [key]: { malId, cachedAt: Date.now() } });
  return malId;
}

// Which manga is it? MAL's own match when that is sure. Otherwise AniList is asked (when connected):
//   { manga }    save it under this MAL entry (null = found nowhere, or novel: MAL only has the novel).
//                Also when MAL's search doesn't know the name, but AniList knows which one on MAL it is
//   { instead }  only AniList has it. onMal: what MAL has of it: 'novel', or fewer chapters (how many)
async function pickManga(title, pageMalId, chapter) {
  const manga = await malClient.resolveManga(title, pageMalId);
  const check = await checkMangaMatch(title, pageMalId, manga, chapter);
  if (check.sure || !(chapter >= 1)) return { manga, check, instead: null };

  const { wrong, novel } = check;
  const there = await aniListClient.findByName('manga', title, chapter, { mainOnly: !wrong && !novel, linked: true });
  if (!there) return { manga: novel ? null : manga, novel, check, instead: null };
  const onAniList = (onMal) => ({ manga, check, instead: { ...there, onMal } });

  const malId = there.malId || await findOnMal('manga', there, manga);
  if (malId && malId === manga?.id) return there.malId || !wrong ? { manga, check, instead: null } : onAniList(manga.num_chapters);
  const known = malId && await malHas('manga', malId);
  if (!known) return onAniList(novel ? 'novel' : null);
  const knownCheck = await checkMangaMatch(title, known.id, known, chapter);
  return there.malId || !knownCheck.wrong ? { manga: known, check: knownCheck, instead: null } : onAniList(known.num_chapters);
}

// Which list doesn't have a manga, for a message (AniList is only looked at when connected)
async function whoLacksIt() {
  return (await aniListClient.getStatus()).connected ? "MyAnimeList and AniList don't seem to" : "MyAnimeList doesn't seem to";
}
async function onlyTheNovel() {
  return `MyAnimeList seems to have only the novel of this${(await aniListClient.getStatus()).connected ? ", and AniList doesn't seem to have the comic" : ', not the comic'}`;
}

async function buildMangaPlan(mangaTitle, chapterNumber, malId = null) {
  if (!mangaTitle) return { available: false, reason: 'missing data' };
  const { settings } = await chrome.storage.local.get('settings');
  if ({ ...DEFAULT_SETTINGS, ...(settings || {}) }.trackManga === false) {
    return { available: true, eligible: false, reason: 'manga tracking is turned off' };
  }
  const token = await malClient.getValidAccessToken();
  if (!token) return { available: false, reason: 'not logged in' };

  const chapter = Math.floor(Number(chapterNumber));
  let picked;
  try {
    picked = await pickManga(mangaTitle, malId, chapter);
  } catch (err) {
    return { available: false, reason: err.message }; // asked again later
  }
  const { manga, novel, check, instead } = picked;
  const onAniList = (al) => ({ available: true, eligible: true, malId: null, malTitle: null, aniList: { id: al.id, title: al.title, ...(al.onMal && { onMal: al.onMal }) }, chapter });
  if (!manga) {
    return instead ? onAniList(instead)
      : { available: true, eligible: false, reason: novel ? await onlyTheNovel() : `${await whoLacksIt()} have this manga yet` };
  }

  if (!(chapter >= 1)) {
    return { available: true, eligible: false, malId: manga.id, malTitle: manga.title, reason: 'no chapter number on the page' };
  }
  const info = await malClient.getMangaInfo(manga.id);
  if (instead) return onAniList(instead);
  if (info.numChapters > 0 && chapter > info.numChapters) {
    // On the list already, or picked by hand: it is the right one, just with more chapters here
    const right = check.listed || check.byHand;
    return {
      available: true, eligible: false, malId: right ? manga.id : null, malTitle: right ? manga.title : null,
      reason: right ? `${manga.title} has only ${info.numChapters} chapters on MyAnimeList`
        : `the closest title on MyAnimeList, "${manga.title}", has only ${info.numChapters} chapters, so it's another manga${(await aniListClient.getStatus()).connected ? ". AniList doesn't seem to have it either" : ''}`
    };
  }
  return {
    available: true,
    eligible: true,
    malId: manga.id,
    malTitle: manga.title,
    chapter,
    numChapters: info.numChapters,
    mediaType: info.mediaType
  };
}

// One report at a time: the last one of a chapter and the first one of the next arrive
// together, and each has to see what the one before it saved
let readingQueue = Promise.resolve();
function handleReadingStatus(data) {
  const run = readingQueue.then(() => saveReadingStatus(data));
  readingQueue = run.catch(() => {});
  return run;
}

async function saveReadingStatus(data) {
  const { mangaTitle, chapterNumber, malId, malTitle, progress, activeSeconds, readThrough, visit, pagesShown, site, eligible, aniList, reason } = data;
  const chapter = Number(chapterNumber);
  if (!mangaTitle || !(chapter >= 0)) return;
  const { current_reading: prev, settings } = await chrome.storage.local.get(['current_reading', 'settings']);

  const sameManga = !!prev && normTitle(prev.mangaTitle) === normTitle(mangaTitle);
  const sameChapter = sameManga && Number(prev.chapterNumber) === chapter;

  // Some readers load a new web page for every comic page, and each one starts counting at
  // zero: add this visit to the earlier ones of the same chapter
  const recent = sameChapter && Date.now() - (prev.updatedAt || 0) < NEXT_CHAPTER_WINDOW_MS;
  const notCounted = settings?.paused === true; // what is read while tracking is paused isn't
  const earlier = !recent || notCounted ? { seconds: 0, pages: 0 }
    : prev.visit === visit ? (prev.earlier || { seconds: 0, pages: 0 })
    : { seconds: prev.activeSeconds || 0, pages: prev.pagesShown || 0 };
  const seconds = notCounted ? 0 : earlier.seconds + (activeSeconds || 0);
  const pages = notCounted ? 0 : earlier.pages + (pagesShown || 0);
  const keep = sameChapter && eligible == null;

  await chrome.storage.local.set({
    current_reading: {
      mangaTitle,
      chapterNumber: chapter,
      // Lookup not finished yet (eligible null): keep what an earlier visit found
      malId: malId || (keep && prev.malId) || null,
      malTitle: malTitle || (keep && prev.malTitle) || null,
      aniList: aniList || (keep && prev.aniList) || null, // { id, title }: only AniList has it
      // (the popup asks MAL about its own titles)
      aniListRemoved: !!aniList && await isRemovedEntry('manga', `al${aniList.id}`),
      reason: reason || null,
      progress: Math.min(100, Math.max(0, Math.round(progress || 0))),
      maxProgress: Math.max(progress || 0, sameChapter ? (prev.maxProgress || 0) : 0),
      activeSeconds: seconds,
      pagesShown: pages,
      visit: visit || null,
      earlier,
      readThrough: !notCounted && (!!readThrough || (sameChapter && !!prev.readThrough) ||
        (pages >= FAST_READ_PAGES && seconds >= FAST_READ_SECONDS)),
      eligible: eligible == null ? null : !!eligible, // null = not known yet
      site,
      updatedAt: Date.now()
    }
  });

  // "Moved on to the next chapter" rule: 10 -> 11, 10 -> 10.5 and 10.5 -> 11 all count
  // the chapter you left, if you spent a while on it (not just clicking through)
  const prevChapter = Number(prev?.chapterNumber);
  if (sameManga && !sameChapter &&
      chapter > prevChapter && chapter <= prevChapter + 1 &&
      prev.eligible !== false && // not known yet: doSyncChapter checks it all again
      ((prev.activeSeconds || 0) >= NEXT_CHAPTER_MIN_SECONDS || prev.readThrough) &&
      Date.now() - (prev.updatedAt || 0) < NEXT_CHAPTER_WINDOW_MS) {
    handleSyncChapter(prev.mangaTitle, prevChapter, prev.malId).catch((err) => {
      console.warn('[AniSync] Next-chapter sync failed:', err.message);
    });
  }
}

// Chapters are saved one after the other: two at once could both read the old count and
// then finish in the wrong order, leaving MAL on the lower chapter
let chapterQueue = Promise.resolve();

function handleSyncChapter(mangaTitle, chapterNumber, malId = null, force = false) {
  const key = `manga#${(mangaTitle || '').toLowerCase().trim()}#${Math.floor(Number(chapterNumber))}`;
  if (inFlightSyncs.has(key)) return inFlightSyncs.get(key);

  const saved = chapterQueue.then(() => malCopy.others(() => doSyncChapter(mangaTitle, chapterNumber, malId, force)));
  chapterQueue = saved.catch(() => {});
  const promise = saved
    .then((result) => mirrorSync('manga', result))
    .finally(() => inFlightSyncs.delete(key));
  inFlightSyncs.set(key, promise);
  return promise;
}

async function doSyncChapter(mangaTitle, chapterNumber, malId = null, force = false) {
  const token = await malClient.getValidAccessToken();
  if (!token) return { success: false, error: 'User is not logged in to MyAnimeList' };

  const { settings } = await chrome.storage.local.get('settings');
  const s = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  if (s.paused && !force) return { success: false, error: 'Tracking is paused' };
  if (s.trackManga === false) return { success: false, error: 'Manga tracking is turned off' };

  const ch = Math.floor(Number(chapterNumber));
  if (!mangaTitle || !(ch >= 1)) return { success: false, error: 'Invalid title or chapter number' };

  const syncLockKey = `${MANGA_MARKER_PREFIX}${mangaTitle.toLowerCase().trim()}`;
  const marker = (await chrome.storage.local.get(syncLockKey))[syncLockKey];
  const lastSyncedChapter = markerNumber(marker);
  if (!s.trackRewatches && lastSyncedChapter && lastSyncedChapter >= ch) {
    const there = await checkMarker('manga', marker, ch);
    if (there) return { success: true, alreadySynced: true, message: `Chapter ${ch} already synced.`, aniList: there.aniList };
  }

  const { manga, novel, instead } = await pickManga(mangaTitle, malId, ch);
  if (instead) return saveOnAniListOnly('manga', instead, ch, s, force);
  if (!manga) return { success: false, error: novel ? `${await onlyTheNovel()}, so it can't be saved` : `${await whoLacksIt()} have "${mangaTitle}", so it can't be saved` };
  if (await isRemovedEntry('manga', manga.id)) return skipRemoved('manga', manga.id, manga.title);

  // Always read the live list status; the search cache may be days old
  const { numChapters, listStatus } = await malClient.getMangaListStatus(manga.id);
  const totalChapters = numChapters || manga.num_chapters || 0;
  if (totalChapters > 0 && ch > totalChapters) {
    return { success: false, error: `Chapter ${ch} exceeds ${manga.title}'s ${totalChapters} chapters — likely a wrong match` };
  }

  const currentRead = listStatus?.num_chapters_read || 0;
  if (s.trackRewatches && listStatus?.status === 'completed' && !isNewPart(currentRead, ch)) {
    return handleRepeat('manga', manga, ch, totalChapters, listStatus);
  }

  if (currentRead >= ch) {
    await chrome.storage.local.set({ [syncLockKey]: { n: currentRead, id: manga.id } });
    return { success: true, alreadySynced: true, message: `MAL is already at chapter ${currentRead}.`, aniList: { id: manga.id, n: currentRead, total: totalChapters, status: listStatus?.status } };
  }

  const status = decideStatus(listStatus, ch, totalChapters, s.autoUpdateStatus !== false, 'reading');
  const updateResult = await malClient.updateReadProgress(manga.id, ch, status);
  await chrome.storage.local.set({ [syncLockKey]: { n: ch, id: manga.id } });
  const repeatOver = await endRepeat('manga', manga.id, listStatus, s);
  const dates = await fillDates('manga', manga.id, listStatus, ch, status, s);

  const syncRecord = {
    kind: 'manga',
    mangaId: manga.id,
    title: manga.title,
    chapter: ch,
    totalChapters,
    imageUrl: manga.main_picture?.medium || null,
    syncedAt: Date.now()
  };
  await addRecentSync(syncRecord, r => r.kind === 'manga' && r.mangaId === manga.id && r.chapter === ch);

  await flashBadge(`C${ch}`);
  const notice = { title: 'AniSync: Progress Synced!', text: `Updated ${manga.title} to Chapter ${ch}` };

  return { success: true, manga, updateResult, notice, aniList: { id: manga.id, n: ch, total: totalChapters, status: updateResult?.status || status || listStatus?.status, dates, repeatOver } };
}

// A title MAL doesn't have: the episode / chapter goes to AniList alone. force = the popup's Force
// Sync Now, which also adds it again after it was removed
async function saveOnAniListOnly(kind, entry, n, s, force) {
  const id = `al${entry.id}`;
  const unit = kind === 'manga' ? 'chapter' : 'episode';
  if (force) await forgetRemovedEntry(kind, id);
  if (await isRemovedEntry(kind, id)) return skipRemoved(kind, id, entry.title);
  const saved = await aniListClient.mirror(kind, id, {
    type: 'progress', ask: true, n, total: entry.total, status: null, autoStatus: s.autoUpdateStatus !== false,
    ...(s.fillDates !== false && n === 1 && { startedOn: todayDate() }),
    ...(s.fillDates !== false && entry.total > 0 && n >= entry.total && { finishedOn: todayDate() })
  });
  if (!saved) return { success: false, error: 'AniList is not connected' };
  if (!saved.ok && !saved.waiting) return { success: false, error: saved.error };
  if (saved.already) return { success: true, alreadySynced: true, message: `AniList is already at ${unit} ${n} or later.` };
  if (saved.waiting) return { success: true, waiting: true, message: "AniList didn't get it yet, so AniSync will try again." };

  const record = { aniListId: entry.id, title: entry.title, imageUrl: entry.image, syncedAt: Date.now(),
    ...(kind === 'manga' ? { kind, chapter: n, totalChapters: entry.total } : { episode: n, totalEpisodes: entry.total }) };
  await addRecentSync(record, r => r.aniListId === entry.id && r[unit] === n);
  await flashBadge(kind === 'manga' ? `C${n}` : `EP${n}`);
  await showNotification('AniSync: Progress Synced!', `Updated ${entry.title} to ${kind === 'manga' ? 'Chapter' : 'Episode'} ${n} on AniList.`);
  return { success: true, message: `${entry.title} (AniList)` };
}

// ---------- Rewatching / rereading (Settings → Track Rewatches) ----------
//
// For an entry that is already Completed on MAL, an episode / chapter doesn't change
// the count (it stays at the full total). Instead:
//  - the first non-final episode turns on MAL's "Rewatching" (manga: "Rereading"),
//  - reaching the final episode while rewatching adds 1 to "times rewatched" and
//    turns the flag off again.
// Watching only the final episode of a completed show (no rewatch running) does
// nothing, so replaying a favourite finale can't count as a whole rewatch.
// Progress inside a rewatch is kept locally, because MAL's count stays at the total.
//
// Some series go on after the user has set them to Completed. An episode / chapter beyond MAL's count
// is a new one then, not a rewatch: it is saved like any other (isNewPart), and ends a rewatch that was
// running (endRepeat). Before 1.9.9 it counted as one, so AniList went on and MAL's count never did.

const REPEAT_FIELDS = {
  anime: { flag: 'is_rewatching', times: 'num_times_rewatched', verb: 'rewatching', unit: 'Episode', badge: 'EP' },
  manga: { flag: 'is_rereading', times: 'num_times_reread', verb: 'rereading', unit: 'Chapter', badge: 'C' }
};

// count: MAL's. 0 on a Completed title only means that nobody filled it in
const isNewPart = (count, n) => count > 0 && n > count;

// A new episode / chapter of a Completed title was saved: the rewatch AniSync tracked is over, but it
// isn't counted, because nobody knows whether all of it was seen. Must not cost the episode
async function endRepeat(kind, id, before, settings) {
  const f = REPEAT_FIELDS[kind];
  const key = `repeat_${kind}_${id}`;
  const { [key]: local } = await chrome.storage.local.get(key);
  if (before?.status !== 'completed' || before[f.flag] !== true || !(settings.trackRewatches || local)) return false;
  await malClient.patchListStatus(kind, id, { [f.flag]: false })
    .catch((err) => console.warn(`[AniSync] MAL did not turn ${f.flag} off:`, err.message));
  await chrome.storage.local.remove(key);
  return true;
}

async function handleRepeat(kind, entry, n, total, listStatus) {
  const f = REPEAT_FIELDS[kind];
  const count = (kind === 'manga' ? listStatus.num_chapters_read : listStatus.num_episodes_watched) || 0;
  const key = `repeat_${kind}_${entry.id}`;
  const { [key]: local } = await chrome.storage.local.get(key);
  const active = listStatus?.[f.flag] === true;
  const isFinal = total > 0 && n >= total;
  const Verb = f.verb[0].toUpperCase() + f.verb.slice(1);

  if (!active) {
    if (isFinal) {
      return { success: true, alreadySynced: true, message: `${entry.title} is completed; only its last ${f.unit.toLowerCase()} doesn't start a ${f.verb.replace('ing', '')}.` };
    }
    // The newest one, reported again after it was saved. AniList may still lack it
    if (n === count) {
      return { success: true, alreadySynced: true, message: `MAL is already at ${f.unit.toLowerCase()} ${count}.`, aniList: { id: entry.id, n: count, total, status: 'completed' } };
    }
    await malClient.patchListStatus(kind, entry.id, { [f.flag]: true });
    await chrome.storage.local.set({ [key]: { progress: n, at: Date.now() } });
    await recordRepeat(kind, entry, n, total);
    await flashBadge(`${f.badge}${n}`);
    const notice = { title: `AniSync: ${Verb}`, text: `Started ${f.verb} ${entry.title} (${f.unit} ${n})` };
    return { success: true, repeat: 'started', notice, message: `Started ${f.verb} ${entry.title}.`, aniList: { id: entry.id, n, total, phase: 'started' } };
  }

  if (!isFinal) {
    if (local && local.progress >= n) {
      return { success: true, alreadySynced: true, message: `${f.unit} ${n} already counted for this ${f.verb.replace('ing', '')}.` };
    }
    await chrome.storage.local.set({ [key]: { progress: n, at: Date.now() } });
    await recordRepeat(kind, entry, n, total);
    await flashBadge(`${f.badge}${n}`);
    return { success: true, repeat: 'progress', message: `${Verb} ${entry.title}: ${f.unit} ${n}.`, aniList: { id: entry.id, n, total, phase: 'progress' } };
  }

  // Final episode / chapter while rewatching: count it. The current counter comes from
  // MAL's reply to an update (a plain GET doesn't include it). If MAL doesn't send it,
  // only turn the flag off: never guess and overwrite the user's count.
  const current = await malClient.patchListStatus(kind, entry.id, { [f.flag]: true });
  const times = Number.isInteger(current?.[f.times]) ? current[f.times] : null;
  const fields = { [f.flag]: false };
  if (times != null) fields[f.times] = times + 1;
  await malClient.patchListStatus(kind, entry.id, fields);
  await chrome.storage.local.remove(key);
  await recordRepeat(kind, entry, n, total);
  await flashBadge(`${f.badge}${n}`);
  const countText = times != null ? ` (${times + 1} time${times + 1 === 1 ? '' : 's'} now)` : '';
  await showNotification(`AniSync: Finished ${f.verb}`, `Finished ${f.verb} ${entry.title}${countText}.`);
  if (times == null) console.warn(`[AniSync] MAL didn't return ${f.times}; turned ${f.flag} off without changing the count`);
  return { success: true, repeat: 'finished', timesAfter: times != null ? times + 1 : null, message: `Finished ${f.verb} ${entry.title}${countText}.`, aniList: { id: entry.id, n, total, phase: 'finished' } };
}

async function recordRepeat(kind, entry, n, total) {
  const record = kind === 'manga'
    ? { kind: 'manga', mangaId: entry.id, title: entry.title, chapter: n, totalChapters: total, repeat: true,
      imageUrl: entry.main_picture?.medium || null, syncedAt: Date.now() }
    : { animeId: entry.id, title: entry.title, episode: n, totalEpisodes: total, repeat: true,
      imageUrl: entry.main_picture?.medium || null, syncedAt: Date.now() };
  const same = (r) => kind === 'manga'
    ? r.kind === 'manga' && r.mangaId === entry.id && r.chapter === n
    : r.kind !== 'manga' && r.animeId === entry.id && r.episode === n;
  await addRecentSync(record, same);
}
