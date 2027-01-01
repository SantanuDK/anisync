// AniSync - Popup UI Script

document.addEventListener('DOMContentLoaded', async () => {
  // Elements
  const statusPill = document.getElementById('status-pill');
  const statusText = document.getElementById('status-text');

  const viewLoggedOut = document.getElementById('view-logged-out');
  const viewLoggedIn = document.getElementById('view-logged-in');

  const btnLogin = document.getElementById('btn-login');
  const btnLogout = document.getElementById('btn-logout');
  const authError = document.getElementById('auth-error');

  const userAvatar = document.getElementById('user-avatar');
  const userName = document.getElementById('user-name');

  const noPlayback = document.getElementById('no-playback');
  const activePlayback = document.getElementById('active-playback');
  const playbackTitle = document.getElementById('playback-title');
  const playbackEp = document.getElementById('playback-ep');
  const progressBarFill = document.getElementById('progress-bar-fill');
  const playbackPercentage = document.getElementById('playback-percentage');
  const playbackSite = document.getElementById('playback-site');
  const btnForceSync = document.getElementById('btn-force-sync');
  const matchText = document.getElementById('match-text');
  const matchSites = document.getElementById('match-sites');
  const shortVersionNote = document.getElementById('short-version-note');
  const btnFixMatch = document.getElementById('btn-fix-match');
  const matchForm = document.getElementById('match-form');
  const matchInput = document.getElementById('match-input');
  const matchError = document.getElementById('match-error');

  const recentList = document.getElementById('recent-list');

  const btnSettings = document.getElementById('btn-settings');
  const btnSettingsBack = document.getElementById('btn-settings-back');
  const btnMyList = document.getElementById('btn-mylist');
  const btnMyListBack = document.getElementById('btn-mylist-back');
  const mlTabs = document.getElementById('ml-tabs');
  const mlItems = document.getElementById('ml-items');
  const mlMore = document.getElementById('ml-more');
  const myListToastBox = document.getElementById('mylist-toast');
  const myListToastText = document.getElementById('mylist-toast-text');
  const viewMyList = document.getElementById('view-mylist');
  const mlSearchInput = document.getElementById('ml-search-input');
  const mlSearchClear = document.getElementById('ml-search-clear');
  const mlResults = document.getElementById('ml-results');
  const mlSearchMore = document.getElementById('ml-search-more');

  const listStatusWrap = document.getElementById('list-status-wrap');
  const btnListStatus = document.getElementById('btn-list-status');
  const listStatusText = document.getElementById('list-status-text');
  const listStatusMenu = document.getElementById('list-status-menu');
  const listToast = document.getElementById('list-toast');
  const listToastText = document.getElementById('list-toast-text');
  const btnListUndo = document.getElementById('btn-list-undo');
  const thresholdSlider = document.getElementById('threshold-slider');
  const thresholdVal = document.getElementById('threshold-val');
  const btnClearCache = document.getElementById('btn-clear-cache');

  // What the current session card shows: the latest of the anime being watched and
  // the manga being read. { kind: 'anime'|'manga', title, number, pct, site, malId, malTitle }
  let currentSession = null;
  // Host of the active tab: the session card only shows what's playing / being read
  // on this site. undefined = not known yet, null = not a web page (nothing shown)
  let tabHost;
  let latestPlayback = null;
  let latestReading = null;

  // Accounts block: is MyAnimeList logged in, the background's last AniList answer, and
  // which login offers the user closed ({ anilist: true, mal: true }, kept in storage)
  let malConnected = null; // null = not known yet
  let aniList = null;
  let closedAccounts = {};
  let copy = null;     // copying the list to AniList: its state (storage 'anilist_copy')
  let copySeen = null; // ...the result on screen, not shown again the next time
  let malCopy = null;  // ...and AniList's titles to MyAnimeList (storage 'mal_copy')

  // ---------- Pausing ----------
  // The label at the top says if AniSync is tracking, and a click on it pauses that or goes on. It's a
  // setting: it stays until it is changed back, and the background and every open page follow it.
  let paused = false;
  let pauseChanged = false; // ...since this page opened: an answer that was asked for earlier can be too old
  const noPlaybackHint = document.getElementById('no-playback-hint');
  const HOW_TO_START = noPlaybackHint.textContent;
  const PAUSED_NOTE = 'Tracking is paused, so nothing is saved by itself. Press “Tracking Paused” at the top to go on.';

  function renderPill() {
    const on = malConnected === true;
    statusPill.className = `status-pill ${!on ? 'offline' : paused ? 'paused' : 'online'}`;
    statusText.textContent = !on ? 'Disconnected' : paused ? 'Tracking Paused' : 'Tracking Active';
    statusPill.title = !on ? '' : paused ? 'Nothing is saved by itself. Click to track again' : 'Click to pause tracking';
    statusPill.disabled = !on;
  }

  function setPaused(now) {
    pauseChanged = true;
    paused = now;
    renderPill();
    if (malConnected) updateSessionUI();
  }

  statusPill.addEventListener('click', async () => {
    const wanted = !paused;
    setPaused(wanted);
    if (!(await saveSetting('paused', wanted)) && paused === wanted) setPaused(!wanted);
  });

  // (changed in another window or tab of AniSync)
  chrome.storage.onChanged.addListener((changes, area) => {
    const s = area === 'local' && changes.settings;
    if (s && (s.oldValue?.paused === true) !== (s.newValue?.paused === true)) setPaused(s.newValue?.paused === true);
  });

  // ---------- No answer ----------
  // When the background doesn't answer (it isn't running, or nothing comes back), the page says so on
  // top. It must never look like "logged out", or like a list that is still loading.
  const noAnswer = document.getElementById('no-answer');
  const ASK_MS = 45 * 1000; // (longer than the background waits for MyAnimeList)
  const FIRST_ANSWER_MS = 6 * 1000;
  const silent = { background: false, storage: false };
  function setSilent(what, yes) {
    silent[what] = yes;
    noAnswer.classList.toggle('hidden', !silent.background && !silent.storage);
  }

  async function within(ms, work) {
    let timer;
    try {
      return await Promise.race([work(), new Promise((_, tooLate) => { timer = setTimeout(tooLate, ms); })]);
    } finally {
      clearTimeout(timer);
    }
  }

  // Asks the background for something to show
  async function ask(message) {
    const res = await within(ASK_MS, () => chrome.runtime.sendMessage(message)).catch(() => null);
    // (it may be there, but still waiting for MyAnimeList itself: then only this has no answer)
    const there = res || await within(FIRST_ANSWER_MS, () => chrome.runtime.sendMessage({ type: 'GET_STATUS' })).catch(() => null);
    setSilent('background', !there);
    if (!res) throw new Error(''); // the callers have their own words for what is missing
    if (malConnected && /^Not authenticated/.test(res.error || '')) {
      // MyAnimeList has ended the login (the background has deleted it): this page still showed the account
      renderLoggedOut();
      authError.textContent = 'Your MyAnimeList login has ended. Please log in again.';
      authError.classList.remove('hidden');
    }
    return res;
  }

  // Initialize UI state. The popup is drawn straight from storage first: asking the
  // background worker means waiting for Chrome to wake it up when it's asleep, which
  // left the popup blank for a while. The worker's answer then refreshes it.
  async function renderFromStorage() {
    const [local, session] = await Promise.all([
      chrome.storage.local.get(['mal_tokens', 'mal_user_profile', 'settings', 'current_playback', 'current_reading', 'anilist_auth', 'anilist_copy', 'mal_copy', 'closed_accounts']),
      (chrome.storage.session || chrome.storage.local).get('recent_syncs')
    ]);
    closedAccounts = local.closed_accounts || {};
    copy = local.anilist_copy || null;
    malCopy = local.mal_copy || null;
    if (local.anilist_auth?.token) renderAniList({ configured: true, connected: true, user: local.anilist_auth.user });
    if (local.mal_tokens?.access_token) {
      renderLoggedIn(local.mal_user_profile || null, local.current_playback || null, local.current_reading || null,
        Array.isArray(session.recent_syncs) ? session.recent_syncs : [], local.settings || null);
    } else {
      renderLoggedOut(local.settings || null);
    }
  }

  async function init() {
    try {
      await renderFromStorage();
    } catch (err) {
      console.warn('Could not read saved state:', err);
    }
    // This can come while the browser is still starting the background (right after an update, for
    // example): asked again until it answers. Until then, what is saved stays on the page.
    const late = setTimeout(() => {
      console.warn('No answer from the background');
      setSilent('background', true);
      if (malConnected === null) renderLoggedOut(); // nothing saved could be read either
    }, FIRST_ANSWER_MS);
    for (let pause = 300; ; pause = Math.min(pause * 2, 3000)) {
      const res = await within(ASK_MS, () => chrome.runtime.sendMessage({ type: 'GET_STATUS' })).catch(() => null);
      if (res?.success) {
        clearTimeout(late);
        setSilent('background', false);
        if (pause > 300) { // the other questions had no answer either
          if (listState?.error) listState = null;
          if (!siteStatus) initSite();
        }
        renderAniList(res.anilist);
        if (res.isLoggedIn) renderLoggedIn(res.profile, res.currentPlayback, res.currentReading, res.recentSyncs, res.settings);
        else renderLoggedOut(res.settings || null);
        return;
      }
      await new Promise(r => setTimeout(r, pause));
    }
  }

  function renderLoggedOut(settings = null) {
    viewLoggedOut.classList.remove('hidden');
    viewLoggedIn.classList.add('hidden');
    btnMyList.classList.add('hidden');
    if (document.body.classList.contains('mylist-open')) showPage('main');
    malConnected = false;
    renderPill();
    renderAccounts();
    applySettings(settings);
  }

  function renderLoggedIn(profile, playback, reading, recentSyncs, settings) {
    viewLoggedOut.classList.add('hidden');
    viewLoggedIn.classList.remove('hidden');
    btnMyList.classList.remove('hidden');

    malConnected = true;
    if (settings && !pauseChanged) paused = settings.paused === true;
    renderPill();
    renderAccounts();

    // Profile
    if (profile) {
      userName.textContent = profile.name || 'MyAnimeList User';
      userAvatar.src = profile.picture || chrome.runtime.getURL('icons/icon48.png');
    }

    // Playback / reading
    latestPlayback = playback;
    latestReading = reading;
    updateSessionUI();

    // Recent Syncs
    renderRecentList(recentSyncs || []);

    applySettings(settings);
  }

  function applySettings(settings) {
    if (!settings) return;
    thresholdSlider.value = settings.syncThreshold || 80;
    renderThreshold();
    for (const [id, key, on] of SWITCHES) document.getElementById(id).checked = on ? settings[key] !== false : settings[key] === true;
  }

  const SESSION_FRESH_MS = 15 * 60 * 1000;

  function toSession(playback, reading) {
    // Same site as the active tab (www. ignored; a subdomain of either side counts)
    const onThisTab = (x) => {
      const site = normalizeHost(x.site);
      return !!tabHost && !!site &&
        (site === tabHost || site.endsWith('.' + tabHost) || tabHost.endsWith('.' + site));
    };
    const fresh = (x) => x && x.updatedAt && Date.now() - x.updatedAt < SESSION_FRESH_MS && onThisTab(x);
    const anime = fresh(playback) && playback.animeTitle ? {
      kind: 'anime',
      title: playback.animeTitle,
      number: playback.episodeNumber,
      pct: playback.percentage || 0,
      // Share of the episode that actually played (skips excluded)
      // Hidden until the detector reports it (it doesn't yet), instead of a fake "watched 0%"
      playedPct: playback.duration > 0 && playback.playedSeconds != null ? (playback.playedSeconds / playback.duration) * 100 : null,
      site: playback.site,
      malId: playback.malId || null,
      // MAL entry it matched (most sites don't name one): the list status button uses it
      // (one only AniList has: its ID there, "al777")
      listId: playback.aniList ? (aniList?.connected ? `al${playback.aniList.id}` : null) : playback.matchedMalId || playback.malId || null,
      malTitle: playback.malTitle || null,
      aniList: playback.aniList || null, // only AniList has this anime
      aniListRemoved: !!playback.aniListRemoved,
      aniListPart: playback.aniListPart || null, // AniList has it in two parts, this is the second: { id, offset }
      duration: playback.duration || 0,
      reason: playback.reason || null,
      shortVersion: playback.shortVersion || null,
      updatedAt: playback.updatedAt
    } : null;
    const manga = fresh(reading) && reading.mangaTitle ? {
      kind: 'manga',
      title: reading.mangaTitle,
      number: reading.chapterNumber,
      pct: reading.maxProgress || reading.progress || 0,
      site: reading.site,
      malId: reading.malId || null,
      // (a manga only AniList has: its ID there, "al777")
      listId: reading.aniList && aniList?.connected ? `al${reading.aniList.id}` : reading.malId || null,
      malTitle: reading.malTitle || null,
      aniList: reading.aniList || null, // only AniList has this manga
      aniListRemoved: !!reading.aniListRemoved,
      notFound: reading.eligible === false && !reading.malTitle && !/turned off/.test(reading.reason || ''),
      reason: reading.reason || null,
      updatedAt: reading.updatedAt
    } : null;
    if (anime && manga) return anime.updatedAt >= manga.updatedAt ? anime : manga;
    return anime || manga;
  }

  function updateSessionUI() {
    const session = toSession(latestPlayback, latestReading);
    const changed = !currentSession || !session ||
      currentSession.kind !== session.kind || currentSession.title !== session.title;
    currentSession = session;

    if (!session) {
      noPlaybackHint.textContent = paused ? PAUSED_NOTE : HOW_TO_START;
      noPlayback.classList.remove('hidden');
      activePlayback.classList.add('hidden');
      renderListStatus();
      return;
    }
    noPlayback.classList.add('hidden');
    activePlayback.classList.remove('hidden');

    playbackTitle.textContent = session.title;
    playbackTitle.title = session.title;
    playbackEp.textContent = `${session.kind === 'manga' ? 'CH' : 'EP'} ${session.number ?? '?'}`;
    const pct = Math.min(100, Math.max(0, Math.round(session.pct)));
    progressBarFill.style.width = `${pct}%`;
    const playedPct = session.playedPct != null ? Math.min(100, Math.round(session.playedPct)) : null;
    playbackPercentage.textContent = session.kind === 'manga'
      ? `${pct}% read`
      : `${pct}%${playedPct != null ? ` · watched ${playedPct}%` : ''}`;
    playbackPercentage.title = session.kind === 'manga' ? '' : 'Position in the video · share that actually played (an episode needs 50% played to count)';
    playbackSite.textContent = session.site || (session.kind === 'manga' ? 'Manga Site' : 'Streaming Site');

    renderMatch(session);

    const sv = session.kind === 'anime' ? session.shortVersion : null;
    let note = '';
    const ls = listState && listState.key === sessionKey(session) ? listState : null;
    if (paused) {
      note = PAUSED_NOTE;
    } else if (ls?.removed || (session.aniListRemoved && !ls?.onList)) {
      note = `Removed from your list: AniSync won't add it back this session. Pick a status to add it again.`;
    } else if (session.reason) {
      note = `Not syncing: ${session.reason}.`;
    } else if (session.aniList) {
      const has = session.aniList.onMal; // (what MyAnimeList does have of a manga)
      note = `${has === 'novel' ? 'MyAnimeList seems to have only the novel of this'
        : has > 0 ? `MyAnimeList has only ${has} chapters of this`
        : `MyAnimeList doesn't have this ${session.kind}`}, so it's saved on AniList only.`;
    } else if (sv) {
      const min = (s) => { const m = s / 60; return `${m < 10 ? Math.round(m * 10) / 10 : Math.round(m)} min`; };
      note = `This site's version is ${min(sv.videoSeconds)}, MyAnimeList's is ${min(sv.malSeconds)}: ` +
        'scenes may be cut. It still counts when you watch it (Settings → Sync Shortened Episodes).';
    }
    shortVersionNote.textContent = note;
    shortVersionNote.classList.toggle('hidden', !note);

    if (changed) {
      matchForm.classList.add('hidden');
      matchError.classList.add('hidden');
    }
    renderListStatus();
  }

  // The match line: which sites have it, and its name there. It is one line cut off with "…" (MAL titles
  // are often long), so anything the user must see goes on the note line below it instead
  let sitesShown = '';
  function renderMatch(session) {
    const found = session.malTitle || session.aniList?.title;
    matchText.textContent = found
      || (session.notFound ? `Not found on MyAnimeList${aniList?.connected ? ' or AniList' : ''}` : 'Not matched on MyAnimeList yet');
    matchText.title = matchText.textContent;
    const badges = !found ? [] : session.malTitle
      ? [['mal', 'MAL', 'On MyAnimeList (click to open)', session.listId && `https://myanimelist.net/${session.kind}/${session.listId}`], cardAniListBadge(session)].filter(Boolean)
      : [['al', 'AniList', 'On AniList (click to open)', `https://anilist.co/${session.kind}/${session.aniList.id}`]];
    const now = JSON.stringify(badges);
    if (now === sitesShown) return; // (this runs every few seconds: a label must stay under the mouse)
    sitesShown = now;
    matchSites.replaceChildren(...badges.map(b => sourceBadge(...b)));
  }

  // ---------- The card's title on AniList ----------
  // People took "MAL" on the card for "not on AniList". Asked after MyAnimeList has answered, so it can't hold that up.
  // { key, checking } / { key, there: { id, entry } | null } / { key, error }
  let cardAniList = null;
  const CARD_RETRY_MS = 30 * 1000;

  async function loadCardAniList(s) {
    const key = sessionKey(s);
    if (!aniList?.connected || !key || isAniListId(s.listId)) { cardAniList = null; return; }
    const mine = cardAniList = { key, checking: true };
    const res = await within(ASK_MS, () => chrome.runtime.sendMessage({
      type: 'GET_ANILIST_STATUS',
      data: { kind: s.kind, malId: s.listId, n: Number(s.number) || 0, part: s.aniListPart }
    })).catch(() => null);
    if (cardAniList !== mine) return; // another title, or changed since
    const now = cardAniList = res?.success && res.connected && !res.error ? { key, there: res.there } : { key, error: res?.error || 'AniList did not answer' };
    if (now.error) setTimeout(() => { if (cardAniList === now) loadCardAniList(currentSession); }, CARD_RETRY_MS);
    updateSessionUI();
  }

  // How AniList's entry differs from MyAnimeList's: '' = it doesn't, null = not known (yet)
  function cardDifference(session) {
    const st = listState?.key === sessionKey(session) ? listState : null, c = cardAniList;
    if (!aniList?.connected || !st || st.loading || st.error || c?.key !== st.key || c.checking || c.error) return null;
    if (!c.there) return 'missing';
    if (!c.there.entry) return st.onList ? 'not added' : '';
    return otherStatus(st, c.there.entry, st.kind) || otherCount(st, c.there.entry, st.kind);
  }

  // [class, text, tooltip, address] of AniList's label
  function cardAniListBadge(session) {
    if (!aniList?.connected || !session.listId || listState?.error) return null;
    const c = cardAniList?.key === sessionKey(session) ? cardAniList : null;
    if (c?.error) return ['al faint', "AniList: can't check", c.error];
    const other = cardDifference(session);
    if (other === null) return ['al checking', 'AniList', 'Checking AniList…'];
    if (other === 'missing') return ['al faint', 'Not on AniList', "AniList doesn't have this title, so it's only saved on MyAnimeList"];
    const open = `https://anilist.co/${session.kind}/${c.there.id}`;
    if (other === 'not added') return ['al faint', 'AniList: not added', 'Not on your AniList list yet (click to open)', open];
    return ['al', other ? `AniList: ${other}` : 'AniList', other ? 'AniList has something else than MyAnimeList (click to open)' : 'On AniList too (click to open)', open];
  }

  // After a change made in the popup. (Like in My List: a new status never lowers AniList's count, − / + sets it)
  function noteCardAniList(res, counted) {
    if (!cardAniList || cardAniList.key !== listState?.key) return;
    const { there, checking } = cardAniList;
    if (checking || !there || !res.anilist?.ok || currentSession?.aniListPart) { loadCardAniList(currentSession); return; }
    const was = there.entry?.progress || 0, now = res.progress ?? was;
    cardAniList = { key: listState.key, there: { id: there.id, entry: res.onList ? { status: res.status, repeating: !!res.repeating, progress: counted ? now : Math.max(was, now) } : null } };
  }

  // ---------- Your status on MyAnimeList (button on the Current Session card) ----------
  // (on AniList, for a title only AniList has: its ID is "al" + AniList's ID)

  const STATUS_OPTIONS = {
    anime: [['watching', 'Watching'], ['completed', 'Completed'], ['on_hold', 'On-Hold'], ['dropped', 'Dropped'], ['plan_to_watch', 'Plan to Watch']],
    manga: [['reading', 'Reading'], ['completed', 'Completed'], ['on_hold', 'On-Hold'], ['dropped', 'Dropped'], ['plan_to_read', 'Plan to Read']]
  };
  // { key, kind, malId, loading, busy, error, onList, status, repeating, removed }
  let listState = null;
  let armTimer = null;
  let openMenu = null; // { menu, button }: the one status menu that is open

  const sessionKey = (s) => (s && s.listId ? `${s.kind}:${s.listId}` : null);

  function statusLabel(kind, status, repeating) {
    if (repeating) return kind === 'manga' ? 'Rereading' : 'Rewatching';
    return (STATUS_OPTIONS[kind].find(([v]) => v === status) || [])[1] || status;
  }

  // Closes the menu only if it's this card's (a My List row's menu may be open)
  function closeSessionMenu() {
    if (openMenu?.menu === listStatusMenu) closeListMenu();
  }

  function renderListStatus() {
    const key = sessionKey(currentSession);
    listStatusWrap.classList.toggle('hidden', !key);
    if (!key) {
      closeSessionMenu();
      sessionProgressBox.classList.add('hidden');
      return;
    }
    if (!listState || listState.key !== key) {
      // Another anime / manga: forget the old one's menu and messages
      closeSessionMenu();
      hideToast();
      loadListStatus(currentSession);
    }
    const st = listState;
    // (AniList was connected while the popup is open, or the card shows another title)
    if (aniList?.connected && !st.loading && !st.error && !isAniListId(st.malId) && cardAniList?.key !== st.key) {
      loadCardAniList(currentSession);
      renderMatch(currentSession);
    }
    btnListStatus.title = `Your status on ${isAniListId(st.malId) ? 'AniList' : cardDifference(currentSession) === '' ? 'MyAnimeList and AniList' : 'MyAnimeList'}`;
    btnListStatus.disabled = !!(st.loading || st.busy);
    btnListStatus.classList.toggle('not-on-list', !st.loading && !st.error && !st.onList);
    listStatusText.textContent = st.loading ? 'Checking…'
      : st.busy ? 'Saving…'
      : st.error ? 'List status'
      : st.onList ? statusLabel(st.kind, st.status, st.repeating)
      : '+ Add to list';
    renderSessionProgress();
  }

  async function loadListStatus(s) {
    const key = sessionKey(s);
    const base = { key, kind: s.kind, malId: s.listId };
    listState = { ...base, loading: true };
    try {
      const res = await ask({ type: 'GET_LIST_STATUS', data: { kind: s.kind, malId: s.listId } });
      if (!res?.success) throw new Error(res?.error || 'Could not read your list');
      if (listState.key !== key) return;
      listState = { ...base, onList: res.onList, status: res.status, repeating: res.repeating, removed: res.removed,
        progress: res.progress ?? 0, total: res.total ?? 0 };
      loadCardAniList(s);
    } catch (err) {
      if (listState.key !== key) return;
      listState = { ...base, error: err.message || 'Could not read your list' };
    }
    updateSessionUI();
  }

  function closeListMenu() {
    clearTimeout(armTimer);
    if (!openMenu) return;
    openMenu.menu.classList.add('hidden');
    openMenu.menu.innerHTML = '';
    openMenu.button.setAttribute('aria-expanded', 'false');
    openMenu = null;
  }

  // The status menu under a status button. current = the entry's status (null: not on
  // the list). Shared by the Current Session card and the My List rows.
  function showStatusMenu(button, menu, { kind, current, canRemove, onPick, onRemove }) {
    closeListMenu();
    menu.innerHTML = '';

    for (const [value, label] of STATUS_OPTIONS[kind]) {
      const isCurrent = current === value;
      const item = document.createElement('button');
      item.type = 'button';
      item.setAttribute('role', 'menuitem');
      item.textContent = label;
      if (isCurrent) {
        item.classList.add('current');
        const check = document.createElement('span');
        check.textContent = '✓';
        item.appendChild(check);
      }
      item.addEventListener('click', () => {
        closeListMenu();
        if (!isCurrent) onPick(value, label);
      });
      menu.appendChild(item);
    }

    if (canRemove) {
      const sep = document.createElement('div');
      sep.className = 'menu-sep';
      menu.appendChild(sep);

      // Two taps: the first only arms it, so a slip of the finger can't remove anything
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.setAttribute('role', 'menuitem');
      remove.className = 'danger';
      remove.textContent = '🗑 Remove from list';
      remove.addEventListener('click', () => {
        if (!remove.classList.contains('armed')) {
          remove.classList.add('armed');
          remove.textContent = 'Tap again to remove';
          clearTimeout(armTimer);
          armTimer = setTimeout(() => {
            remove.classList.remove('armed');
            remove.textContent = '🗑 Remove from list';
          }, 3000);
          return;
        }
        closeListMenu();
        onRemove();
      });
      menu.appendChild(remove);
    }

    menu.classList.remove('hidden');
    button.setAttribute('aria-expanded', 'true');
    openMenu = { menu, button };
    // The popup is only as tall as its content: open upwards when there's no room below, and never
    // past the edge (what is above the top can't be reached by scrolling)
    menu.style.maxHeight = '';
    const { top, bottom } = button.getBoundingClientRect();
    const above = top - 8, below = window.innerHeight - bottom - 8;
    const up = menu.offsetHeight > below && above > below;
    menu.classList.toggle('up', up);
    menu.style.maxHeight = `${Math.max(100, up ? above : below)}px`;
  }

  function openListMenu() {
    const st = listState;
    if (!st || st.loading || st.busy) return;
    showStatusMenu(btnListStatus, listStatusMenu, {
      kind: st.kind,
      current: st.onList ? st.status : null,
      canRemove: !!st.onList,
      onPick: setListStatus,
      onRemove: removeFromList
    });
  }

  // A short message line with an optional action button (Undo, Mark completed, ...).
  // action: { label, onClick }
  function makeToast(box, textEl, actionBtn = null) {
    let timer = null;
    let action = null;
    const hide = () => {
      clearTimeout(timer);
      action = null;
      box.classList.add('hidden');
    };
    const show = (text, { action: act = null, error = false, ms = 4000 } = {}) => {
      clearTimeout(timer);
      textEl.textContent = text;
      box.classList.toggle('error', error);
      action = act && actionBtn ? act : null;
      if (actionBtn) {
        actionBtn.textContent = action ? action.label : '';
        actionBtn.classList.toggle('hidden', !action);
      }
      box.classList.remove('hidden');
      timer = setTimeout(hide, ms);
    };
    if (actionBtn) {
      actionBtn.addEventListener('click', () => {
        const run = action?.onClick;
        hide();
        if (run) run();
      });
    }
    // Adds to the message on screen (or shows it, if there is none)
    const add = (text) => {
      if (box.classList.contains('hidden')) return show(`Saved on MyAnimeList. ${text}`, { ms: 6000 });
      textEl.textContent += `${/[.?!]$/.test(textEl.textContent) ? '' : '.'} ${text}`;
    };
    return { show, hide, add };
  }

  // MAL took a change made here; say so when AniList (if connected) didn't
  function noteAniList(toast, res) {
    if (!res.anilist || res.anilist.ok) return;
    toast.add(res.anilist.waiting
      ? "AniList didn't get it yet, so AniSync will try again."
      : `Not saved on AniList: ${res.anilist.error}.`);
  }
  const sessionToast = makeToast(listToast, listToastText, btnListUndo);
  const showToast = sessionToast.show;
  const hideToast = sessionToast.hide;

  // Runs one list change; the reply's status becomes the new state
  async function changeList(type, extra, done) {
    const st = listState;
    if (!st) return;
    const key = st.key;
    closeListMenu();
    listState = { ...st, busy: true };
    renderListStatus();
    try {
      const res = await chrome.runtime.sendMessage({ type, data: { kind: st.kind, malId: st.malId, ...extra } });
      if (!res?.success) throw new Error(res?.error || 'MyAnimeList did not accept the change');
      if (listState.key !== key) return;
      listState = { key, kind: st.kind, malId: st.malId, onList: res.onList, status: res.status, repeating: res.repeating, removed: res.removed,
        progress: res.progress ?? st.progress ?? 0, total: res.total || st.total || 0 };
      noteCardAniList(res, false);
      done(res);
      noteAniList(sessionToast, res);
    } catch (err) {
      if (listState.key !== key) return;
      listState = { ...st, busy: false };
      showToast(err.message || 'Something went wrong', { error: true, ms: 6000 });
    }
    updateSessionUI();
  }

  function setListStatus(status, label) {
    const only = isAniListId(listState?.malId);
    changeList('SET_LIST_STATUS', { status }, (res) =>
      showToast(`Set to ${label} on ${only ? 'AniList' : `MyAnimeList${res.anilist?.ok ? ' and AniList' : ''}`}`));
  }

  function removeFromList() {
    changeList('REMOVE_FROM_LIST', { title: currentSession?.title || '' }, (res) =>
      showToast('Removed from your list', {
        action: res.canUndo ? { label: 'Undo', onClick: () => changeList('UNDO_REMOVE', {}, () => showToast('Restored on your list')) } : null,
        ms: 8000
      }));
  }

  btnListStatus.addEventListener('click', () => {
    if (openMenu?.menu === listStatusMenu) closeListMenu();
    else openListMenu();
  });
  // A click anywhere outside the open menu (and its button) closes it
  document.addEventListener('click', (e) => {
    if (openMenu && !openMenu.menu.contains(e.target) && !openMenu.button.contains(e.target)) closeListMenu();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeListMenu();
  });

  // ---------- Episodes / chapters done: −/+ like on MyAnimeList ----------
  //
  // Used on the Current Session card and on My List rows. An entry is the thing being
  // counted: { kind, id, progress (shown), saved (what MAL has), total (0 = unknown),
  // disabled, hooks }. hooks: changed(entry) redraws, saved(entry, res) after MAL
  // accepted a count, failed(entry, err).
  // Quick clicks (+ + +) are sent as one change once the clicking stops.

  const PROGRESS_DELAY_MS = 600;
  const pendingProgress = new Set(); // entries with a count not yet confirmed by MAL
  const changes = new Set(); // changes the background is working on
  function sendChange(type, data) {
    const sent = chrome.runtime.sendMessage({ type, data });
    const done = sent.catch(() => {}).finally(() => changes.delete(done));
    changes.add(done);
    return sent;
  }

  const unitName = (kind, n = 2) => kind === 'manga' ? (n === 1 ? 'chapter' : 'chapters') : (n === 1 ? 'episode' : 'episodes');

  // A title that is only on AniList (its ID is "al" + AniList's ID)
  const isAniListId = (id) => String(id).startsWith('al');

  function buildStepper(entry, hooks, prefix) {
    entry.hooks = hooks;
    const wrap = document.createElement('div');
    wrap.className = 'progress-stepper';
    // Drawn icons (crisp at any size, unlike the − / + characters of the font)
    const makeBtn = (kind, label) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `step-btn step-${kind}`;
      b.title = label;
      b.setAttribute('aria-label', label);
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 12 12');
      svg.setAttribute('aria-hidden', 'true');
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', kind === 'plus' ? 'M6 2.5v7M2.5 6h7' : 'M2.5 6h7');
      svg.append(path);
      b.append(svg);
      return b;
    };
    const unit = unitName(entry.kind, 1);
    const minus = makeBtn('minus', `One ${unit} less`);
    const plus = makeBtn('plus', `One ${unit} more`);
    const value = document.createElement('button');
    value.type = 'button';
    value.className = 'step-value';

    const render = () => {
      const off = !!entry.disabled;
      const unitNow = typeof prefix === 'function' ? prefix() : prefix;
      value.title = `${entry.kind === 'manga' ? 'Chapters read' : 'Episodes watched'}${isAniListId(entry.id) ? ' on AniList' : unitNow === 'MAL' ? ' on MyAnimeList' : ''} (click to type a number)`;
      value.textContent = `${unitNow} ${entry.progress} / ${entry.total > 0 ? entry.total : '?'}`;
      minus.disabled = off || entry.progress <= 0;
      plus.disabled = off || (entry.total > 0 && entry.progress >= entry.total);
      value.disabled = off;
      wrap.classList.toggle('saving', !!entry.saving);
    };
    minus.addEventListener('click', () => stepProgress(entry, entry.progress - 1));
    plus.addEventListener('click', () => stepProgress(entry, entry.progress + 1));
    value.addEventListener('click', () => typeProgress(entry, value));
    wrap.append(minus, value, plus);
    entry.renderStepper = render;
    render();
    return wrap;
  }

  // Show the new count straight away; MAL gets it once the clicking stops (delay 0: now)
  function stepProgress(entry, value, delay = PROGRESS_DELAY_MS) {
    if (entry.disabled || !Number.isFinite(value)) return;
    const max = entry.total > 0 ? entry.total : 99999;
    const n = Math.max(0, Math.min(max, Math.round(value)));
    if (n !== entry.progress) {
      entry.progress = n;
      entry.hooks.changed(entry);
    }
    clearTimeout(entry.timer);
    entry.timer = null;
    if (entry.progress === entry.saved && !entry.saving) {
      pendingProgress.delete(entry);
      return;
    }
    pendingProgress.add(entry);
    entry.timer = setTimeout(() => saveProgress(entry), delay);
  }

  async function saveProgress(entry) {
    clearTimeout(entry.timer);
    entry.timer = null;
    if (entry.saving) {
      entry.again = true; // a newer count: send it when this one is done
      return;
    }
    const value = entry.progress;
    if (value === entry.saved) {
      pendingProgress.delete(entry);
      return;
    }
    entry.saving = true;
    entry.hooks.changed(entry);
    let res = null;
    let error = null;
    try {
      res = await sendChange('SET_PROGRESS', { kind: entry.kind, malId: entry.id, progress: value });
      if (!res?.success) throw new Error(res?.error || 'MyAnimeList did not accept the change');
    } catch (err) {
      error = err;
    }
    entry.saving = false;

    if (error) {
      // Back to what MyAnimeList has (a click made meanwhile is dropped too)
      clearTimeout(entry.timer);
      entry.timer = null;
      entry.again = false;
      pendingProgress.delete(entry);
      entry.progress = entry.saved;
      entry.hooks.changed(entry);
      entry.hooks.failed(entry, error);
      return;
    }

    entry.saved = res.progress ?? value;
    if (res.total > 0) entry.total = res.total;
    if (entry.progress === value) entry.progress = entry.saved; // no newer click
    if (entry.again) {
      entry.again = false;
      saveProgress(entry);
    } else if (!entry.timer && entry.progress === entry.saved) {
      pendingProgress.delete(entry);
    }
    entry.hooks.changed(entry);
    entry.hooks.saved(entry, res);
  }

  // Click on the count: type a number instead (Enter or clicking away saves, Escape cancels)
  function typeProgress(entry, valueBtn) {
    if (entry.disabled || entry.editing) return;
    entry.editing = true;
    const input = document.createElement('input');
    input.type = 'number';
    input.className = 'step-input';
    input.min = '0';
    if (entry.total > 0) input.max = String(entry.total);
    input.value = String(entry.progress);
    input.setAttribute('aria-label', `${entry.kind === 'manga' ? 'Chapters read' : 'Episodes watched'}`);
    valueBtn.replaceWith(input);
    input.focus();
    input.select();

    let finished = false;
    const finish = (commit) => {
      if (finished) return;
      finished = true;
      entry.editing = false;
      const text = input.value.trim();
      input.replaceWith(valueBtn);
      entry.renderStepper?.();
      if (commit && /^\d+$/.test(text)) stepProgress(entry, parseInt(text, 10), 0);
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        finish(true);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        finish(false);
      }
    });
    input.addEventListener('blur', () => finish(true));
  }

  // Send every count still waiting (the popup is closing, or the list is reloading)
  function flushProgress({ closing = false } = {}) {
    for (const entry of pendingProgress) {
      if (entry.progress === entry.saved && !entry.saving) {
        pendingProgress.delete(entry);
        continue;
      }
      if (!closing) {
        if (!entry.saving) saveProgress(entry);
        continue;
      }
      // The popup is going away: no time to wait for answers, just send the latest count
      clearTimeout(entry.timer);
      entry.timer = null;
      chrome.runtime.sendMessage({ type: 'SET_PROGRESS', data: { kind: entry.kind, malId: entry.id, progress: entry.progress } }).catch(() => {});
      entry.saved = entry.progress;
      pendingProgress.delete(entry);
    }
  }
  window.addEventListener('pagehide', () => flushProgress({ closing: true }));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushProgress({ closing: true });
  });

  // Every episode / chapter counted but not Completed yet: offer to complete it
  function offerComplete(res, kind, toast, complete) {
    if (!res.onList || res.status === 'completed' || !(res.total > 0) || res.progress !== res.total) return false;
    toast.show(`All ${res.total} ${unitName(kind, res.total)} done. Mark it as Completed?`, {
      action: { label: 'Mark completed', onClick: complete },
      ms: 10000
    });
    return true;
  }

  // The session card and My List can show the same entry: keep the card in step
  function syncSessionEntry(kind, id, res) {
    if (!listState || listState.key !== `${kind}:${id}` || !res.onList) return;
    listState = { ...listState, onList: true, status: res.status, repeating: res.repeating, removed: false,
      progress: res.progress ?? listState.progress, total: res.total || listState.total };
    noteCardAniList(res, true);
    renderListStatus();
  }

  // ----- On the Current Session card -----
  const sessionProgressBox = document.getElementById('session-progress');
  let sessionEntry = null;

  const sessionHooks = {
    changed: (entry) => entry.renderStepper?.(),
    saved: (entry, res) => {
      const before = listState?.key === entry.key ? listState.status : null;
      if (listState?.key !== entry.key) return;
      syncSessionEntry(entry.kind, entry.id, res);
      updateSessionUI();
      const offered = offerComplete(res, entry.kind, sessionToast, () => {
        if (listState?.key === entry.key) setListStatus('completed', 'Completed');
      });
      if (!offered && before && res.status !== before) showToast(`Moved to ${statusLabel(entry.kind, res.status, res.repeating)}`);
      noteAniList(sessionToast, res);
    },
    failed: (entry, err) => {
      if (listState?.key === entry.key) showToast(err.message || 'Could not save the count', { error: true, ms: 6000 });
    }
  };

  function renderSessionProgress() {
    const st = listState;
    const show = !!st && !st.loading && !st.error && st.onList && st.status !== 'completed' && !st.repeating;
    sessionProgressBox.classList.toggle('hidden', !show);
    if (!show) return;
    if (!sessionEntry || sessionEntry.key !== st.key) {
      sessionEntry = { key: st.key, kind: st.kind, id: st.malId, progress: st.progress || 0, saved: st.progress || 0, total: st.total || 0 };
      sessionProgressBox.innerHTML = '';
      // "MAL 9 / 24" = this is MyAnimeList's count alone: AniList isn't connected, or has another one
      const unit = st.kind === 'manga' ? 'CH' : 'EP', only = isAniListId(st.malId);
      sessionProgressBox.appendChild(buildStepper(sessionEntry, sessionHooks, () =>
        only || (cardAniList?.key === st.key && (cardAniList.checking || cardDifference(currentSession) === '')) ? unit : 'MAL'));
    } else if (!sessionEntry.saving && !sessionEntry.timer && !sessionEntry.editing) {
      // Nothing waiting here: follow MAL's count (it changes when an episode auto-syncs)
      sessionEntry.progress = sessionEntry.saved = st.progress || 0;
      sessionEntry.total = st.total || 0;
    }
    sessionEntry.disabled = !!st.busy;
    sessionEntry.renderStepper();
  }

  // ---------- My List page (button in the header) ----------

  // dirty: a title was changed since the list was loaded
  // items: MAL's list, as far as it is loaded; al: AniList's ({ both, items, counts, error }, see
  // getAniListForMyList in the background); null = still loading. source: 'all' | 'mal' | 'al'.
  // shown: how many of AniList's titles are shown
  const AL_WAIT_MS = 3000; // a slow AniList doesn't hold up the list longer than this
  const LIST_PAGE = 50;
  // counts: { anime, manga }: how many titles are where (from the background; kept while a list loads)
  const myList = { counts: {}, al: null, source: 'all', shown: LIST_PAGE, kind: 'anime', status: 'watching', items: [], hasMore: false, loading: false, error: null, seq: 0, alSeq: 0, dirty: false };
  const mlSource = document.getElementById('ml-source');
  const myListToast = makeToast(myListToastBox, myListToastText, document.getElementById('mylist-toast-action'));

  // One tab for each status. Short names, so that all five fit next to each other
  function fillStatusTabs() {
    mlTabs.replaceChildren(...STATUS_OPTIONS[myList.kind].map(([status, label]) => {
      const tab = document.createElement('button');
      tab.type = 'button';
      tab.className = 'ml-tab';
      tab.dataset.status = status;
      tab.textContent = status.startsWith('plan') ? 'Planned' : label;
      tab.title = label;
      tab.addEventListener('click', () => {
        if (status === myList.status) return;
        myList.status = status;
        markStatusTab();
        myListToast.hide();
        loadMyList();
      });
      return tab;
    }));
    markStatusTab();
    mlSearchInput.placeholder = `Search ${myList.kind} to add to your list…`;
  }

  function markStatusTab() {
    for (const tab of mlTabs.children) {
      const on = tab.dataset.status === myList.status;
      tab.classList.toggle('active', on);
      tab.setAttribute('aria-pressed', String(on));
    }
    renderCounts();
  }

  // Numbers on the site buttons and Anime / Manga: people looked for a title under the wrong one and took
  // it for missing. Known only with AniList connected (that is when both whole lists are loaded)
  function renderCounts() {
    const show = (button, n) => { button.querySelector('span').textContent = n ?? ''; };
    const here = myList.counts[myList.kind];
    for (const btn of mlSource.children) show(btn, here?.[btn.dataset.source]?.[myList.status]);
    for (const btn of document.querySelectorAll('.ml-kind-btn')) show(btn, myList.counts[btn.dataset.kind]?.[myList.source]?.titles);
  }

  // The other kind's numbers, once the list on screen is there
  async function loadOtherCounts(seq) {
    const kind = myList.kind === 'manga' ? 'anime' : 'manga';
    if (myList.counts[kind]) return;
    const res = await chrome.runtime.sendMessage({ type: 'GET_ANILIST_LIST', data: { kind, status: STATUS_OPTIONS[kind][0][0] } }).catch(() => null);
    if (seq !== myList.alSeq || !res?.counts || res.locked) return;
    myList.counts[kind] = res.counts;
    renderCounts();
  }

  // Which list a title is on, on each site (null = not there). Kept on the row, for the numbers after a change
  const listOf = (kind, t) => t?.status ? (t.repeating ? STATUS_OPTIONS[kind][0][0] : t.status) : null;
  function whereIs(item, kind) {
    if (item.where) return item.where;
    const own = item.onList ? listOf(kind, item) : null;
    if (isAniListId(item.id)) return (item.where = { mal: null, al: own });
    const al = myList.al?.both[item.id];
    return (item.where = item.mal ? { mal: listOf(kind, item.mal), al: own } : { mal: own, al: listOf(kind, al) });
  }
  function moveCounts(item, kind, res) {
    const from = whereIs(item, kind), counts = myList.counts[kind];
    const now = res.onList ? listOf(kind, res) : null;
    const to = item.where = isAniListId(item.id) ? { mal: null, al: now } : { mal: now, al: res.anilist?.ok ? now : from.al };
    if (!counts?.mal) return;
    const move = (n, was, is) => { // was, is: the lists it is on
      for (const s of new Set(was)) if (s) n[s]--;
      for (const s of new Set(is)) if (s) n[s]++;
      n.titles += Number(is.some(Boolean)) - Number(was.some(Boolean));
    };
    move(counts.mal, [from.mal], [to.mal]);
    move(counts.al, [from.al], [to.al]);
    move(counts.all, [from.mal, from.al], [to.mal, to.al]);
    renderCounts();
  }

  // Closes the open status menu if it belongs to this part of the page
  function closeMenuIn(container) {
    if (openMenu && container.contains(openMenu.menu)) closeListMenu();
  }

  // Titles were changed since the list was loaded, or are being changed right now
  const listChanged = () => myList.dirty || pendingProgress.size > 0 || changes.size > 0;

  async function loadMyList(more = false) {
    if (!more) flushProgress();
    const seq = ++myList.seq;
    if (!more) myList.alSeq++; // (an answer from AniList that is still to come is for the list before)
    myList.loading = true;
    myList.error = null;
    if (!more) {
      myList.items = [];
      myList.al = null;
      myList.hasMore = false;
      myList.shown = LIST_PAGE;
      myList.dirty = false;
      if (!aniList?.connected) {
        myList.source = 'all';
        myList.counts = {};
      }
    }
    renderMyList();
    // Changes on their way are saved first, so the fresh lists don't show the old state
    for (const until = Date.now() + AL_WAIT_MS; !more && changes.size && Date.now() < until;) {
      await Promise.race([...changes, new Promise(r => setTimeout(r, until - Date.now()))]);
      if (seq !== myList.seq) return;
      myList.dirty = false;
    }
    const fromAniList = more ? null : loadAniListPart(myList.alSeq);
    try {
      const res = await ask({
        type: 'GET_MY_LIST',
        // (titles the user has moved to another list aren't on this one any more: the rest moved up)
        data: { kind: myList.kind, status: myList.status, offset: more ? myList.items.filter(i => i.onList && (i.status === myList.status || i.repeating)).length : 0 }
      });
      if (seq !== myList.seq) return;
      if (!res?.success) throw new Error(res?.error || 'Could not load your list');
      const known = new Set(myList.items.map(i => i.id));
      const items = res.items.filter(i => !known.has(i.id)).map(item => ({ ...item, onList: true }));
      myList.items = myList.items.concat(items);
      myList.hasMore = !!res.hasMore;
      // Both together, so rows don't jump under the mouse
      if (fromAniList) await Promise.race([fromAniList, new Promise(r => setTimeout(r, AL_WAIT_MS))]);
      if (seq !== myList.seq) return;
    } catch (err) {
      if (seq !== myList.seq) return;
      myList.error = err.message || 'Could not load your list';
    }
    myList.loading = false;
    if (myList.source !== 'al') renderMyList(); // (AniList's list doesn't wait for this one)
  }

  async function loadAniListPart(seq, tries = 0) {
    let part;
    try {
      const res = await ask({ type: 'GET_ANILIST_LIST', data: { kind: myList.kind, status: myList.status } });
      if (!res?.success) throw new Error(res?.error || 'Could not load AniList');
      // extra: MAL's list doesn't have it under this status
      const items = (res.items || []).map(i => ({ ...i, onList: true, locked: !!res.locked, extra: i.mal?.status !== myList.status }));
      part = { both: res.both || {}, items, counts: res.counts, locked: !!res.locked, why: res.why, error: res.error || null };
    } catch (err) {
      part = { both: {}, items: [], error: err.message || 'Could not load AniList' };
    }
    if (seq !== myList.alSeq) return;
    if (tries && !part.locked && !part.error && myList.error) return loadMyList(); // it's back: MAL's own rows are missing too
    if (tries && part.error) return; // (what is shown already is better)
    if (tries && part.locked) return retryLocked(seq, tries);
    myList.al = part;
    // (not known: no number, instead of an old one)
    if (part.counts) myList.counts[myList.kind] = part.counts;
    else delete myList.counts[myList.kind];
    showAniListPart(seq);
    if (part.counts && !part.locked) loadOtherCounts(seq);
    if (part.locked) retryLocked(seq, tries);
  }

  // MyAnimeList's list didn't load. Mostly that is over in a moment: ask again by itself a few times
  // (the page stays as it is meanwhile), then the user can
  const RETRY_MS = 5000;
  const RETRIES = 3;
  function retryLocked(seq, tries) {
    if (tries >= RETRIES) return;
    setTimeout(() => {
      if (seq === myList.alSeq && document.body.classList.contains('mylist-open')) loadAniListPart(seq, tries + 1);
    }, RETRY_MS);
  }

  // It can come later than MAL's list: added then, once the user isn't in the middle of something
  function showAniListPart(seq) {
    if (seq !== myList.alSeq) return;
    if (openMenu || mlItems.querySelector('.step-input')) setTimeout(() => showAniListPart(seq), 300);
    else if (!myList.loading || myList.source === 'al') renderMyList();
  }

  const onlyFromAniList = () => {
    const seen = new Set(myList.items.map(i => i.id));
    return (myList.al?.items || []).filter(i => i.extra && !seen.has(i.malId));
  };

  // The rows, most recently updated first. AniList's titles are never held back until all of a long
  // MAL list is loaded: people took them for missing
  function myListRows() {
    if (myList.source === 'al') return (myList.al?.items || []).slice(0, myList.shown);
    if (myList.loading && !myList.items.length) return [];
    if (myList.source === 'mal') return myList.items;
    return [...myList.items, ...onlyFromAniList().slice(0, myList.shown)].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  function renderSource() {
    mlSource.classList.toggle('hidden', !aniList?.connected);
    for (const btn of mlSource.children) {
      const on = btn.dataset.source === myList.source;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-pressed', String(on));
    }
    renderCounts();
  }

  // The status AniList / MAL has for a row's title, if it's another one than the row's own ('' = the same)
  const otherStatus = (item, there, kind) => {
    const label = there && statusLabel(kind, there.status, there.repeating);
    return label && label !== statusLabel(kind, item.status, item.repeating) ? label : '';
  };
  // The same for the count. (Completed: each site has its own total)
  const otherCount = (item, there, kind) =>
    !there || there.progress === (item.saved ?? item.progress) || (item.status === 'completed' && !item.repeating) ? ''
      : `${kind === 'manga' ? 'CH' : 'EP'} ${there.progress}`;

  // After a change: what the lists have now. A new status never lowers AniList's count, − / + sets it
  function noteChange(item, kind, res, counted = false) {
    myList.dirty = true;
    moveCounts(item, kind, res);
    if (!res.onList) return;
    const now = { status: res.status, repeating: !!res.repeating, progress: res.progress ?? item.progress };
    if (item.mal) item.mal = now;
    const there = myList.al?.both[item.id];
    if (there && res.anilist?.ok) Object.assign(there, now, { progress: counted ? now.progress : Math.max(there.progress, now.progress) });
  }

  function renderMyList() {
    closeMenuIn(mlItems);
    mlItems.innerHTML = '';
    renderSource();
    const own = myList.source === 'al'; // only AniList's list
    const loading = own ? !myList.al : myList.loading;
    const error = own ? myList.al?.error : myList.error;
    const unit = myList.kind === 'manga' ? 'CH' : 'EP';
    const ctx = {
      kind: myList.kind,
      showProgress: true,
      showSource: true,
      // The filter's status needs no label on every row
      compactStatus: myList.status,
      meta: (item) => `${unit} ${item.progress} / ${item.total || '?'}${item.score ? ` · ★ ${item.score}` : ''}`
    };
    const rows = myListRows();
    for (const item of rows) mlItems.appendChild(buildTitleRow(item, ctx));

    const note = (text, cls, first = false) => {
      const div = document.createElement('div');
      div.className = cls;
      div.textContent = text;
      if (first) mlItems.prepend(div);
      else mlItems.appendChild(div);
      return div;
    };
    // Without this, a missing AniList badge would look like "not on AniList"
    const warning = loading || error || myList.source === 'mal' ? ''
      : !myList.al ? (aniList?.connected ? 'AniList is still loading…' : '')
      : myList.al.error ? `Only MyAnimeList is shown: ${myList.al.error}.`
      : myList.al.locked ? `${(myList.al.why || 'MyAnimeList did not answer').replace(/\.$/, '')}. Until that works, titles from AniList can't be changed here.` : '';
    const tryAgain = () => {
      const again = document.createElement('button');
      again.type = 'button';
      again.className = 'link-btn';
      again.textContent = 'Try again';
      again.addEventListener('click', () => loadMyList());
      return again;
    };
    if (warning) {
      const box = note(warning, `empty-state-sm ${myList.al ? 'ml-al-error' : 'ml-al-loading'}`, true);
      if (myList.al) box.append(' ', tryAgain());
    }
    if (loading) {
      note('Loading your list…', 'empty-state-sm');
    } else if (error) {
      note(`${error.replace(/\.$/, '')}. `, 'error-msg', true).append(tryAgain());
    } else if (!rows.length) {
      const empty = note(`Nothing on your ${statusLabel(myList.kind, myList.status, false)} list${own ? ' on AniList' : myList.source === 'mal' ? ' on MyAnimeList' : ''}.`, 'empty-state-sm');
      const n = own && myList.counts[myList.kind]?.mal?.[myList.status];
      if (n) {
        empty.append(document.createElement('br'), `MyAnimeList has ${n}. `);
        const copyThere = document.createElement('button');
        copyThere.type = 'button';
        copyThere.className = 'link-btn';
        copyThere.textContent = 'Copy your list to AniList…';
        copyThere.addEventListener('click', () => {
          openCopySettings(); // it says there what copying does
        });
        empty.append(copyThere);
      }
    }
    const more = own ? (myList.al?.items.length || 0) > myList.shown
      : !myList.loading && (myList.hasMore || (myList.source === 'all' && onlyFromAniList().length > myList.shown));
    mlMore.classList.toggle('hidden', !more);
  }

  for (const btn of mlSource.children) {
    btn.addEventListener('click', () => {
      if (btn.dataset.source === myList.source) return;
      myList.source = btn.dataset.source;
      myList.shown = LIST_PAGE;
      myListToast.hide();
      if (listChanged()) loadMyList(); // ...the other one as well
      else renderMyList();
    });
  }

  // ---------- Title rows (My List and the search results) ----------
  //
  // ctx: { kind, meta(item) → the details line, showProgress, compactStatus (a status shown
  // as just the arrow: My List's filter), canAdd (search results: titles that aren't on
  // the list get "+ Add"), onChange() (after a new status, Remove or Undo) }

  // A small MAL / AniList label that opens the title's page there (without an address: only a label)
  function sourceBadge(cls, text, title, href) {
    const a = document.createElement('a');
    a.className = `src-badge ${cls}`;
    a.textContent = text;
    a.title = title;
    if (href) {
      a.href = href;
      a.target = '_blank';
      a.rel = 'noopener';
    }
    return a;
  }

  // Which list(s) a title is on
  function buildSourceBadges(item, ctx) {
    const box = document.createElement('span');
    box.className = 'ml-sources';
    const add = (cls, text, site, href) => box.appendChild(sourceBadge(cls, text, `On your ${site} list (click to open)`, href));
    // Another status or count there than in this row: said on the badge ("MAL: Watching")
    const named = (name, there) => {
      const other = otherStatus(item, there, ctx.kind) || otherCount(item, there, ctx.kind);
      return other ? `${name}: ${other}` : name;
    };
    const own = isAniListId(item.id);
    const there = own ? { id: item.id.slice(2) } : myList.al?.both[item.id];
    if (!own) add('mal', named('MAL', item.mal), 'MyAnimeList', `https://myanimelist.net/${ctx.kind}/${item.id}`);
    if (there) add('al', own ? 'AniList' : named('AniList', there), 'AniList', `https://anilist.co/${ctx.kind}/${there.id}`);
    return box;
  }

  // Copies a title's name
  const COPY_ICON = 'M16 1H4a2 2 0 0 0-2 2v14h2V3h12V1Zm3 4H8a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2Zm0 16H8V7h11v14Z';
  const DONE_ICON = 'M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z';
  function buildCopyButton(name) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'ml-copy';
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    svg.append(icon);
    b.append(svg);
    const show = (copied) => {
      icon.setAttribute('d', copied ? DONE_ICON : COPY_ICON);
      b.classList.toggle('copied', copied);
      b.title = copied ? 'Copied' : 'Copy the name';
      b.setAttribute('aria-label', copied ? `Copied ${name}` : `Copy the name ${name}`);
    };
    show(false);
    let timer = null;
    b.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(name);
      } catch (err) {
        console.warn('Could not copy:', err);
        myListToast.show("Your browser didn't let AniSync copy the name.", { error: true });
        return;
      }
      show(true);
      clearTimeout(timer);
      timer = setTimeout(() => show(false), 1500);
    });
    return b;
  }

  function buildTitleRow(item, ctx) {
    // Search results that were removed and can't be undone just offer "+ Add" again
    const removedView = !!item.removed && (item.canUndo || !ctx.canAdd);
    const row = document.createElement('div');
    row.className = 'ml-item' + (removedView ? ' removed' : '');
    item.row = row;

    const img = document.createElement('img');
    img.className = 'ml-thumb';
    img.loading = 'lazy';
    img.alt = '';
    img.src = item.picture || chrome.runtime.getURL('icons/icon48.png');

    const info = document.createElement('div');
    info.className = 'ml-info';
    const title = document.createElement('a');
    title.className = 'ml-title';
    title.href = isAniListId(item.id) ? `https://anilist.co/${ctx.kind}/${item.id.slice(2)}` : `https://myanimelist.net/${ctx.kind}/${item.id}`;
    title.target = '_blank';
    title.rel = 'noopener';
    title.textContent = item.title;
    title.title = item.mainTitle && item.mainTitle !== item.title ? `${item.title}\n${item.mainTitle}` : item.title;
    const meta = document.createElement('div');
    meta.className = 'ml-meta';
    // −/+ for titles on the list that aren't Completed (a Completed count stays at the total)
    const onList = !!item.onList && !item.removed;
    // (nor for one of AniList's titles where MAL has another status or count: − / + sets both, and would
    // change MAL's count unseen)
    const canStep = ctx.showProgress && onList && !removedView && item.status !== 'completed' && !item.repeating && !item.locked &&
      !otherStatus(item, item.mal, ctx.kind) && !otherCount(item, item.mal, ctx.kind);
    if (canStep) {
      item.kind = ctx.kind;
      if (item.saved == null) item.saved = item.progress;
      item.disabled = !!item.busy;
      meta.classList.add('has-stepper');
      meta.appendChild(buildStepper(item, rowHooks(item, ctx), ctx.kind === 'manga' ? 'CH' : 'EP'));
      if (item.score) {
        const score = document.createElement('span');
        score.textContent = `★ ${item.score}`;
        meta.appendChild(score);
      }
    } else {
      meta.textContent = ctx.meta(item);
    }
    if (ctx.showSource && onList) {
      meta.classList.add('has-source');
      meta.appendChild(buildSourceBadges(item, ctx));
    }
    const name = document.createElement('div');
    name.className = 'ml-name';
    name.append(title, buildCopyButton(item.title));
    info.append(name, meta);
    // Progress bar only when the total is known (airing shows often have none yet)
    item.barFill = null;
    if (ctx.showProgress && item.total > 0) {
      const bar = document.createElement('div');
      bar.className = 'ml-progress';
      const fill = document.createElement('span');
      bar.appendChild(fill);
      info.appendChild(bar);
      item.barFill = fill;
      updateRowBar(item);
    }
    row.append(img, info);
    if (!item.locked) row.append(removedView ? buildRemovedBox(item, ctx) : buildStatusButton(item, ctx));
    return row;
  }

  function updateRowBar(item) {
    if (item.barFill && item.total > 0) {
      item.barFill.style.width = `${Math.min(100, Math.round((item.progress / item.total) * 100))}%`;
    }
  }

  // What the −/+ on a My List row does around saving
  function rowHooks(item, ctx) {
    return {
      changed: () => {
        item.renderStepper?.();
        updateRowBar(item);
      },
      saved: (entry, res) => {
        const before = item.status;
        whereIs(item, ctx.kind); // (before it changes)
        item.onList = !!res.onList;
        if (res.onList) {
          item.status = res.status;
          item.repeating = res.repeating;
        }
        if (res.total > 0) item.total = res.total;
        syncSessionEntry(ctx.kind, item.id, res);
        noteChange(item, ctx.kind, res, true);
        if (item.status !== before) refreshRow(item, ctx); // e.g. Plan to Watch → Watching
        else item.row?.querySelector('.ml-sources')?.replaceWith(buildSourceBadges(item, ctx));
        const offered = offerComplete(res, ctx.kind, myListToast, () =>
          changeTitle(item, ctx, 'SET_LIST_STATUS', { status: 'completed' }, () => myListToast.show(`${item.title}: Completed`)));
        if (!offered && item.status !== before) myListToast.show(`${item.title}: ${statusLabel(ctx.kind, item.status, item.repeating)}`);
        noteAniList(myListToast, res);
      },
      failed: (entry, err) => myListToast.show(err.message || 'Could not save the count', { error: true, ms: 6000 })
    };
  }

  function buildRemovedBox(item, ctx) {
    const box = document.createElement('div');
    box.className = 'ml-removed';
    box.textContent = 'Removed';
    if (item.canUndo) {
      const undo = document.createElement('button');
      undo.type = 'button';
      undo.className = 'link-btn';
      undo.textContent = 'Undo';
      undo.disabled = !!item.busy;
      undo.addEventListener('click', () => changeTitle(item, ctx, 'UNDO_REMOVE', {}, () => myListToast.show(`Restored ${item.title}`)));
      box.appendChild(undo);
    }
    return box;
  }

  // The status button (on the list) or "+ Add" (not on it); both open the status menu
  function buildStatusButton(item, ctx) {
    const onList = !!item.onList && !item.removed;
    const wrap = document.createElement('div');
    wrap.className = 'list-status-wrap';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('aria-haspopup', 'menu');
    btn.setAttribute('aria-expanded', 'false');
    btn.disabled = !!item.busy;
    const text = onList ? statusLabel(ctx.kind, item.status, item.repeating) : '';
    // Same status as My List's filter: no need to repeat it on every row, just the arrow.
    // A changed status (e.g. "Dropped") still shows, so it's clear what moved.
    const compact = onList && !item.busy && item.status === ctx.compactStatus && !item.repeating;
    btn.className = 'list-status-btn' + (compact ? ' compact' : '') + (onList ? '' : ' add');
    const onMal = otherStatus(item, item.mal, ctx.kind);
    btn.title = onList ? `Change status (now: ${text}${onMal ? ` on AniList, ${onMal} on MyAnimeList` : ''})` : 'Add to one of your lists';
    btn.setAttribute('aria-label', btn.title);
    const caret = document.createElement('span');
    caret.className = 'list-status-caret';
    if (compact) {
      btn.append(caret);
    } else {
      const label = document.createElement('span');
      label.textContent = item.busy ? 'Saving…' : onList ? text : '+ Add';
      btn.append(label, caret);
    }
    const menu = document.createElement('div');
    menu.className = 'list-status-menu hidden';
    menu.setAttribute('role', 'menu');
    btn.addEventListener('click', () => {
      if (openMenu?.menu === menu) return closeListMenu();
      showStatusMenu(btn, menu, {
        kind: ctx.kind,
        // (another status on MAL: any can be picked, also the one AniList has already)
        current: onList && !onMal ? item.status : null,
        canRemove: onList,
        onPick: (status, label) => changeTitle(item, ctx, 'SET_LIST_STATUS', { status }, () => {
          myListToast.show(onList ? `${item.title}: ${label}` : `Added ${item.title} to ${label}`);
        }),
        onRemove: () => changeTitle(item, ctx, 'REMOVE_FROM_LIST', {}, () => myListToast.show(`Removed ${item.title} from your list`))
      });
    });
    wrap.append(btn, menu);
    return wrap;
  }

  // Runs one list change for a row; MyAnimeList's reply becomes the row's new state
  async function changeTitle(item, ctx, type, extra, done) {
    item.busy = true;
    refreshRow(item, ctx);
    try {
      const res = await sendChange(type, { kind: ctx.kind, malId: item.id, ...extra });
      if (!res?.success) throw new Error(res?.error || 'MyAnimeList did not accept the change');
      whereIs(item, ctx.kind); // (before it changes)
      item.onList = !!res.onList;
      item.removed = !!res.removed;
      item.canUndo = !!res.canUndo;
      if (res.onList) {
        item.status = res.status;
        item.repeating = res.repeating;
        if (res.total > 0) item.total = res.total;
        // MAL's count after the change (Completed fills in the total); a −/+ change
        // still waiting to be sent keeps the number the user picked
        if (Number.isInteger(res.progress) && !item.timer && !item.saving) {
          // (one of AniList's rows: a new status doesn't lower the count there)
          item.progress = item.saved = item.mal && res.status !== 'completed' ? Math.max(item.progress, res.progress) : res.progress;
        }
        syncSessionEntry(ctx.kind, item.id, res);
      }
      noteChange(item, ctx.kind, res);
      ctx.onChange?.();
      done(res);
      noteAniList(myListToast, res);
    } catch (err) {
      myListToast.show(err.message || 'Something went wrong', { error: true, ms: 6000 });
    }
    item.busy = false;
    refreshRow(item, ctx);
  }

  // Redraws one row in place, so a menu open on another row stays open
  function refreshRow(item, ctx) {
    const old = item.row;
    if (!old?.isConnected) return; // the list was redrawn or left in the meantime
    if (openMenu && old.contains(openMenu.menu)) closeListMenu();
    old.replaceWith(buildTitleRow(item, ctx));
  }

  // ---------- Search box (My List): add any anime / manga to one of your lists ----------

  const MIN_SEARCH = 3; // MyAnimeList refuses shorter searches
  // more: loading the next page of the same search. changed: a result was put on another list
  const search = { query: '', kind: 'anime', items: [], hasMore: false, loading: false, more: false, error: null, changed: false, seq: 0, timer: null };

  const MEDIA_LABELS = {
    tv: 'TV', ova: 'OVA', ona: 'ONA', movie: 'Movie', special: 'Special', tv_special: 'TV Special', music: 'Music', cm: 'CM', pv: 'PV',
    manga: 'Manga', manhwa: 'Manhwa', manhua: 'Manhua', novel: 'Novel', light_novel: 'Light Novel', one_shot: 'One-shot', doujinshi: 'Doujinshi', oel: 'OEL'
  };
  const RELEASE_LABELS = {
    currently_airing: 'Airing', not_yet_aired: 'Upcoming',
    currently_publishing: 'Publishing', not_yet_published: 'Upcoming', on_hiatus: 'On hiatus', discontinued: 'Discontinued'
  };

  // What tells similar titles apart: "TV · 24 eps · 2023", "Movie · 2016", "Manga · Publishing · 1997"
  function searchMeta(item, kind) {
    const parts = [];
    if (MEDIA_LABELS[item.mediaType]) parts.push(MEDIA_LABELS[item.mediaType]);
    if (item.total > 0 && !(item.mediaType === 'movie' && item.total === 1)) {
      parts.push(kind === 'manga' ? `${item.total} ch` : `${item.total} ep${item.total === 1 ? '' : 's'}`);
    }
    if (RELEASE_LABELS[item.release]) parts.push(RELEASE_LABELS[item.release]);
    if (item.year) parts.push(String(item.year));
    return parts.join(' · ');
  }

  // Back to the list: empty box, no results, and the list reloaded if a result changed it
  function clearSearch({ reload = true } = {}) {
    clearTimeout(search.timer);
    search.seq++; // answers still on their way no longer count
    Object.assign(search, { query: '', items: [], hasMore: false, loading: false, more: false, error: null });
    mlSearchInput.value = '';
    mlSearchClear.classList.add('hidden');
    closeMenuIn(mlResults);
    mlResults.innerHTML = '';
    viewMyList.classList.remove('searching');
    // (not for changes made in the list itself: it shows those already, with their Undo)
    const changed = search.changed || changes.size > 0;
    search.changed = false;
    if (changed && reload) loadMyList();
  }

  // Typing searches once the user pauses; Enter (now) searches straight away
  function onSearchInput({ now = false } = {}) {
    const q = mlSearchInput.value.replace(/\s+/g, ' ').trim();
    mlSearchClear.classList.toggle('hidden', !mlSearchInput.value);
    if (!q) return clearSearch();
    viewMyList.classList.add('searching');
    const kindChanged = search.kind !== myList.kind;
    if (q === search.query && !kindChanged && !now) return;
    clearTimeout(search.timer);
    search.seq++;
    search.query = q;
    search.kind = myList.kind;
    search.error = null;
    search.more = false;
    // The old results stay (dimmed) until the new ones arrive, unless they no longer apply
    if (q.length < MIN_SEARCH || kindChanged) {
      search.items = [];
      search.hasMore = false;
    }
    search.loading = q.length >= MIN_SEARCH;
    renderSearch();
    if (search.loading) search.timer = setTimeout(() => runSearch(), now ? 0 : 350);
  }

  async function runSearch(more = false) {
    clearTimeout(search.timer);
    if (search.query.length < MIN_SEARCH) return;
    const seq = ++search.seq;
    search.loading = true;
    search.more = more;
    search.error = null;
    renderSearch();
    try {
      const res = await ask({
        type: 'SEARCH_MAL',
        data: { kind: search.kind, query: search.query, offset: more ? search.items.length : 0 }
      });
      if (seq !== search.seq) return;
      if (!res?.success) throw new Error(res?.error || 'Search failed');
      if (more) {
        const seen = new Set(search.items.map(i => i.id));
        search.items = search.items.concat(res.items.filter(i => !seen.has(i.id)));
      } else {
        search.items = res.items;
      }
      search.hasMore = !!res.hasMore;
    } catch (err) {
      if (seq !== search.seq) return;
      if (!more) search.items = [];
      search.error = err.message || 'Search failed';
    }
    search.loading = false;
    search.more = false;
    renderSearch();
  }

  function renderSearch() {
    closeMenuIn(mlResults);
    mlResults.innerHTML = '';
    const kind = search.kind;
    const ctx = {
      kind,
      canAdd: true,
      showProgress: false,
      compactStatus: null,
      meta: (item) => searchMeta(item, kind),
      onChange: () => { search.changed = true; }
    };
    for (const item of search.items) mlResults.appendChild(buildTitleRow(item, ctx));
    mlResults.classList.toggle('stale', search.loading && !search.more && search.items.length > 0);

    const note = search.query.length < MIN_SEARCH ? `Type at least ${MIN_SEARCH} letters to search MyAnimeList.`
      : search.error ? search.error
      : search.loading ? (search.more ? 'Loading more…' : search.items.length ? '' : 'Searching MyAnimeList…')
      : search.items.length ? ''
      : `No ${kind} found for “${search.query}”.`;
    if (note) {
      const el = document.createElement('div');
      el.className = search.error ? 'error-msg' : 'empty-state-sm';
      el.textContent = note;
      mlResults.appendChild(el);
    }
    mlSearchMore.classList.toggle('hidden', search.loading || !search.hasMore);
  }

  mlSearchInput.addEventListener('input', () => onSearchInput());
  mlSearchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      onSearchInput({ now: true });
    } else if (e.key === 'Escape' && mlSearchInput.value && !openMenu) {
      // First Escape empties the box (an open menu closes first, on the page's own handler)
      e.preventDefault();
      e.stopPropagation();
      clearSearch();
    }
  });
  mlSearchClear.addEventListener('click', () => {
    clearSearch();
    mlSearchInput.focus();
  });
  mlSearchMore.addEventListener('click', () => runSearch(true));

  document.querySelectorAll('.ml-kind-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.dataset.kind === myList.kind) return;
      myList.kind = btn.dataset.kind;
      myList.status = myList.kind === 'manga' ? 'reading' : 'watching';
      document.querySelectorAll('.ml-kind-btn').forEach(b => b.classList.toggle('active', b === btn));
      fillStatusTabs();
      myListToast.hide();
      loadMyList();
      // Searching: the same words, now for manga (or anime)
      if (viewMyList.classList.contains('searching')) onSearchInput();
    });
  });
  mlMore.addEventListener('click', () => {
    myList.shown += LIST_PAGE;
    if (myList.source !== 'al' && myList.hasMore) loadMyList(true);
    else renderMyList();
  });
  fillStatusTabs();

  function renderRecentList(syncs) {
    // Nothing yet: one line instead of a box
    el('recent-section').classList.toggle('is-empty', !syncs?.length);
    if (!syncs || syncs.length === 0) {
      recentList.innerHTML = '<div class="empty-state-sm">Nothing synced yet</div>';
      return;
    }

    recentList.innerHTML = '';
    syncs.slice(0, 5).forEach(item => {
      const isManga = item.kind === 'manga';
      const a = document.createElement('a');
      a.className = 'recent-item';
      a.href = item.aniListId
        ? `https://anilist.co/${isManga ? 'manga' : 'anime'}/${item.aniListId}`
        : isManga
        ? `https://myanimelist.net/manga/${item.mangaId}`
        : `https://myanimelist.net/anime/${item.animeId}`;
      a.target = '_blank';
      a.rel = 'noopener';

      const img = document.createElement('img');
      img.className = 'recent-thumb';
      img.src = item.imageUrl || chrome.runtime.getURL('icons/icon48.png');
      img.alt = item.title;

      const info = document.createElement('div');
      info.className = 'recent-info';

      const title = document.createElement('div');
      title.className = 'recent-title';
      title.textContent = item.title;

      const meta = document.createElement('div');
      meta.className = 'recent-meta';
      const repeatTag = item.repeat ? (isManga ? ' (reread)' : ' (rewatch)') : '';
      meta.textContent = isManga
        ? `Chapter ${item.chapter}${item.totalChapters ? ` / ${item.totalChapters}` : ''}${repeatTag} • ${formatTimeAgo(item.syncedAt)}`
        : `Episode ${item.episode}${item.totalEpisodes ? ` / ${item.totalEpisodes}` : ''}${repeatTag} • ${formatTimeAgo(item.syncedAt)}`;

      info.appendChild(title);
      info.appendChild(meta);
      a.appendChild(img);
      a.appendChild(info);
      recentList.appendChild(a);
    });
  }

  function formatTimeAgo(timestamp) {
    if (!timestamp) return 'Just now';
    const elapsed = Math.floor((Date.now() - timestamp) / 1000);
    if (elapsed < 60) return 'Just now';
    if (elapsed < 3600) return `${Math.floor(elapsed / 60)}m ago`;
    if (elapsed < 86400) return `${Math.floor(elapsed / 3600)}h ago`;
    return `${Math.floor(elapsed / 86400)}d ago`;
  }

  // ---------- Login on a phone ----------
  // There the popup is a page over the whole browser. The background tells it to close, so that the
  // login page can be seen, and opens this same page in a tab (popup.html?login) after the login.
  const loginPage = new URLSearchParams(location.search).has('login');
  let phoneLogin = null; // how the login went: { result: { site, name, error } }

  // The tab under the popup (to go back to after the login), or this page's own tab
  async function loginFrom() {
    const tab = await (loginPage ? chrome.tabs.getCurrent() : chrome.tabs.query({ active: true, currentWindow: true }).then(t => t[0])).catch(() => null);
    return { page: loginPage, tab: tab?.id ?? null };
  }

  function closeForLogin(site, box) {
    window.close();
    setTimeout(() => { // still here: this browser doesn't let it close by itself
      box.textContent = `The ${site} page is open behind this one. Go back (←) to get to it.`;
      box.classList.remove('hidden');
    }, 1500);
  }

  function renderPhoneLogin() {
    const r = loginPage ? phoneLogin?.result : null;
    el('login-done').classList.toggle('hidden', !r);
    if (!r) return;
    const site = r.site === 'anilist' ? 'AniList' : 'MyAnimeList';
    const offered = aniList?.configured && !aniList.connected && !closedAccounts.anilist;
    el('login-done').classList.toggle('warn', !!r.error);
    el('btn-login-done').textContent = r.error ? 'Close' : 'Done';
    el('login-done-title').textContent = r.error ? `${site} login didn't work` : `Logged in to ${site}${r.name ? ` as ${r.name}` : ''}`;
    el('login-done-next').textContent = r.error ? `${r.error.replace(/\.$/, '')}. You can try again below.`
      : malConnected === null || !aniList ? '' // (not known yet)
      : malConnected === false ? 'Now log in to MyAnimeList below: nothing syncs without it.'
      : offered ? 'You can connect AniList too, below. "Done" takes you back.'
      : 'All set: AniSync saves what you watch and read. "Done" takes you back.';
  }

  if (loginPage) {
    const store = chrome.storage.session || chrome.storage.local;
    store.get('phone_login').then((s) => { phoneLogin = s.phone_login || null; renderPhoneLogin(); }).catch(() => {});
    chrome.storage.onChanged.addListener((changes) => {
      if (!changes.phone_login) return;
      phoneLogin = changes.phone_login.newValue || null;
      renderPhoneLogin();
    });
    document.getElementById('btn-login-done').addEventListener('click', async () => {
      chrome.runtime.sendMessage({ type: 'LOGIN_DONE', data: { tab: (await loginFrom()).tab } }).catch(() => {});
    });
  }

  // Logged in to MyAnimeList from another page, or in a tab, while this one is open
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || malConnected !== false || !changes.mal_user_profile?.newValue) return;
    authError.classList.add('hidden');
    init();
  });

  // Login handler
  btnLogin.addEventListener('click', async () => {
    btnLogin.disabled = true;
    el('btn-login-text').textContent = 'Connecting to MyAnimeList…';
    authError.classList.add('hidden');

    try {
      const res = await chrome.runtime.sendMessage({ type: 'LOGIN', data: await loginFrom() });
      if (res && res.success && res.close) {
        closeForLogin('MyAnimeList', authError);
      } else if (res && res.success && res.pending && !loginPage) {
        // Firefox on a computer: login continues in the MyAnimeList tab that just opened
        authError.textContent = 'Finish logging in on the MyAnimeList tab, then open AniSync again.';
        authError.classList.remove('hidden');
      } else if (res && res.success) {
        if (!res.pending) init();
      } else {
        authError.textContent = res?.error || 'Login failed. Please try again.';
        authError.classList.remove('hidden');
      }
    } catch (err) {
      authError.textContent = err.message || 'Login encountered an error.';
      authError.classList.remove('hidden');
    } finally {
      btnLogin.disabled = false;
      el('btn-login-text').textContent = 'Log in with MyAnimeList';
    }
  });

  // Logout handler
  btnLogout.addEventListener('click', async () => {
    if (confirm('Disconnect MyAnimeList account?')) {
      await chrome.runtime.sendMessage({ type: 'LOGOUT' });
      renderLoggedOut();
    }
  });

  // ---------- AniList account ----------
  const ANILIST_ORIGINS = ['https://anilist.co/*', 'https://graphql.anilist.co/*'];
  const el = (id) => document.getElementById(id);
  const btnAniListConnect = el('btn-anilist-connect');
  const aniListError = el('anilist-error');

  // Which account cards show. A login offer can only be closed while the other account is
  // connected. Closing never logs anything out, and connecting an account forgets it.
  function renderAccounts() {
    const alConnected = !!aniList?.connected;
    if (alConnected && closedAccounts.anilist) saveClosed('anilist', false);
    if (malConnected && closedAccounts.mal) saveClosed('mal', false);

    const alKnown = alConnected || !!aniList?.expired;
    const malClosed = malConnected === false && alConnected && !!closedAccounts.mal;
    const alClosed = !alKnown && !!closedAccounts.anilist;
    const showAniList = !!aniList?.configured && !alClosed && (alKnown || malConnected === true || !!aniList.loginPending);

    el('mal-card').classList.toggle('hidden', malConnected !== true);
    el('mal-closed').classList.toggle('hidden', !malClosed);
    el('anilist-card').classList.toggle('hidden', !showAniList);
    // Both connected: side by side, with short texts (.long is hidden)
    el('accounts').classList.toggle('side', malConnected === true && alConnected);
    if (!alClosed || !malConnected) el('anilist-closed').classList.add('hidden');
    viewLoggedOut.classList.toggle('hidden', malConnected !== false || malClosed);
    el('btn-mal-close').classList.toggle('hidden', !alConnected);
    // The log-in page offers both sites, also before the background has answered. MyAnimeList is still
    // needed when AniList came first: say that it's the next step
    el('hero-anilist').classList.toggle('hidden', showAniList || alClosed || aniList?.configured === false);
    el('hero-title').textContent = alConnected ? 'One More Step' : 'Auto-Sync Your Anime & Manga';
    el('hero-text').textContent = alConnected
      ? 'AniList is connected. Now log in with MyAnimeList: AniSync saves there first, then on AniList.'
      : 'Log in once. AniSync then tracks the episodes you watch and the chapters you read.';
    // No empty gap when there is nothing in it
    el('accounts').classList.toggle('hidden', ![...el('accounts').children].some(c => !c.classList.contains('hidden')));

    el('anilist-setting').classList.toggle('hidden', !aniList?.configured || alKnown);
    el('toggle-anilist-card').checked = !closedAccounts.anilist;
    renderPhoneLogin();
    renderCopy();
  }

  function saveClosed(account, closed) {
    closedAccounts = { ...closedAccounts, [account]: closed };
    chrome.storage.local.set({ closed_accounts: closedAccounts }).catch(() => {});
  }

  el('btn-anilist-close').addEventListener('click', () => {
    saveClosed('anilist', true);
    el('anilist-closed').classList.remove('hidden');
    renderAccounts();
    el('btn-anilist-undo').focus();
  });
  el('btn-anilist-undo').addEventListener('click', () => {
    saveClosed('anilist', false);
    renderAccounts();
    btnAniListConnect.focus();
  });
  el('toggle-anilist-card').addEventListener('change', (e) => {
    saveClosed('anilist', !e.target.checked);
    renderAccounts();
  });
  el('btn-mal-close').addEventListener('click', () => {
    saveClosed('mal', true);
    renderAccounts();
    el('btn-mal-reopen').focus();
  });
  // Opens the login box again (it shows any login message) and starts the login
  el('btn-mal-reopen').addEventListener('click', () => {
    saveClosed('mal', false);
    renderAccounts();
    btnLogin.click();
  });

  // ---------- Copying one list to the other ----------
  //
  // AniSync repeats changes on AniList, but doesn't bring over what was on MyAnimeList before that.
  // The background finds out what AniList lacks and does the copying. Here: its state (copy), as a
  // line under the accounts and a row in Settings. The other way (malCopy) is only in Settings: it
  // says how many titles it would add, and adds them after another click.

  const COPY_RUNNING = ['comparing', 'looking', 'copying'];
  const COPY_ABOUT = 'Adds every title AniList is missing, with its status, count, score and dates. ' +
    'Nothing there is lowered or removed. New titles also show in your AniList activity.';
  const MAL_COPY_ABOUT = 'Adds every title MyAnimeList is missing, with its status, count, score and dates. ' +
    'Titles already there stay as they are. You see how many it is first.';
  const countTitles = (n) => `${n} title${n === 1 ? '' : 's'}`;

  function copyText(c) {
    const lacking = c.notThere?.length ? ` AniList doesn't have ${c.notThere.length === 1 ? c.notThere[0].title : countTitles(c.notThere.length)}.` : '';
    const refused = c.failed?.length ? ` AniList refused ${c.failed.length === 1 ? c.failed[0] : countTitles(c.failed.length)}.` : '';
    const why = String(c.problem || c.error || '').replace(/\.$/, '');
    switch (c.state) {
      case 'offer':
        return c.missing ? `${countTitles(c.missing)} on your MyAnimeList list ${c.missing === 1 ? 'isn\'t' : 'aren\'t'} on AniList yet.`
          : `${countTitles(c.behind)} on AniList ${c.behind === 1 ? 'is' : 'are'} behind MyAnimeList.`;
      case 'comparing':
        return why ? `${why}. Trying again soon…` : 'Comparing your lists…';
      case 'copying':
        return `Copying to AniList: ${c.next} of ${c.total}. ` + (why ? `${why}, going on soon…`
          : `About ${Math.max(1, Math.ceil((c.total - c.next) / (c.perMinute || 20)))} min left, you can close this.`);
      case 'done':
        return (c.done ? `Copied ${countTitles(c.done)} to AniList.` : lacking || refused ? 'Nothing else to copy.' : 'AniList has everything on your MyAnimeList list.') + lacking + refused;
      case 'stopped':
        return c.total ? `Stopped: ${c.done} of ${c.total} copied to AniList.` : 'Stopped.';
      case 'failed':
        return `Copying to AniList stopped: ${why}.`;
      default:
        return '';
    }
  }

  function renderCopy() {
    const both = malConnected === true && !!aniList?.connected;
    const c = both && copy && copy.userId === aniList.user?.id ? copy : null;
    const running = COPY_RUNNING.includes(c?.state);
    const text = c ? copyText(c) : '';

    // The line under the accounts. Closed: not offered again; a result shows until the popup closes
    const id = c && `${c.userId}:${c.state === 'offer' ? 'offer' : c.startedAt}`;
    const show = !!text && (running || closedAccounts.copy !== id || copySeen === id);
    if (show && c.state === 'done' && copySeen !== id) {
      copySeen = id;
      saveClosed('copy', id);
    }
    el('copy-card').classList.toggle('hidden', !show);
    el('copy-card').setAttribute('aria-live', running ? 'off' : 'polite'); // not every single title
    el('copy-text').textContent = text;
    el('copy-text').title = c?.notThere?.length > 1 ? `Not on AniList: ${c.notThere.map(t => t.title).join(', ')}` : text;
    el('copy-hint').classList.toggle('hidden', !(c?.state === 'offer' && c.missing));
    el('copy-bar').classList.toggle('hidden', c?.state !== 'copying');
    if (c?.state === 'copying') el('copy-bar').firstElementChild.style.width = `${Math.round((c.next / c.total) * 100)}%`;
    el('btn-copy').classList.toggle('hidden', c?.state === 'done');
    el('btn-copy').textContent = running ? 'Stop' : c?.state === 'stopped' ? 'Continue' : c?.state === 'failed' ? 'Try again' : 'Copy list';
    el('btn-copy').classList.toggle('btn-anilist', !running);
    el('btn-copy').classList.toggle('btn-secondary', running);
    el('btn-copy-close').classList.toggle('hidden', running);
    if (show || !both) el('copy-closed').classList.add('hidden');

    el('copy-group').classList.toggle('hidden', !both);
    renderRoute('copy-setting', c, running);
    const result = text && c.state !== 'offer';
    el('copy-setting-text').textContent = result ? text : COPY_ABOUT;
    renderNames('copy', result && c.state === 'done' && c.notThere?.length > 1 ? c.notThere.map(t => t.title) : []);
    el('btn-copy-setting').textContent = running ? 'Stop' : 'Copy now';
    renderMalCopy(both, running);
  }

  // All the titles the other site doesn't have, on a click: there can be hundreds, and a phone has no
  // mouse to point with
  function renderNames(id, names) {
    const more = el(`btn-${id}-names`);
    const list = el(`${id}-names`);
    if (!names.length) more.setAttribute('aria-expanded', 'false');
    const open = more.getAttribute('aria-expanded') === 'true';
    more.classList.toggle('hidden', !names.length);
    more.textContent = open ? 'Hide the names' : `Show all ${names.length}`;
    list.classList.toggle('hidden', !open);
    list.replaceChildren(...(open ? names : []).map((name) => {
      const li = document.createElement('li');
      li.textContent = name;
      return li;
    }));
  }
  for (const id of ['copy', 'mal-copy']) {
    el(`btn-${id}-names`).addEventListener('click', (e) => {
      e.currentTarget.setAttribute('aria-expanded', String(e.currentTarget.getAttribute('aria-expanded') !== 'true'));
      renderCopy();
    });
  }

  // The line between the two sites fills up while titles go over
  function renderRoute(id, c, running) {
    el(id).classList.toggle('running', running);
    const share = c?.state === 'done' ? 1 : c?.total && c.state !== 'ready' ? c.next / c.total : 0;
    el(id).style.setProperty('--done', `${Math.round(share * 100)}%`);
  }

  function malCopyText(c) {
    const some = (titles) => titles.length > 3 ? `${titles.slice(0, 3).join(', ')} and ${titles.length - 3} more` : titles.join(', ');
    const lacking = c.notThere?.length ? ` MyAnimeList doesn't have ${some(c.notThere)}.` : '';
    const refused = c.failed?.length ? ` MyAnimeList refused ${some(c.failed)}.` : '';
    const why = String(c.problem || c.error || '').replace(/\.$/, '');
    const minutes = Math.max(1, Math.ceil((c.total - c.next) / (c.perMinute || 25)));
    switch (c.state) {
      case 'comparing':
        return why ? `${why}. Trying again soon…` : 'Comparing your lists…';
      case 'looking': // (AniList has no MyAnimeList number for these)
        return why ? `${why}. Trying again soon…` : `Searching MyAnimeList for ${countTitles(c.look)} by name: ${c.looked} done. ` +
          `About ${Math.max(1, Math.ceil((c.look - c.looked) / 16))} min left, you can close this.`;
      case 'ready':
        return `${countTitles(c.total)} on AniList ${c.total === 1 ? 'isn\'t' : 'aren\'t'} on MyAnimeList yet. Adding ${c.total === 1 ? 'it' : 'them'} takes about ${minutes} min.` + lacking;
      case 'copying':
        return `Adding to MyAnimeList: ${c.next} of ${c.total}. ` + (why ? `${why}, going on soon…` : `About ${minutes} min left, you can close this.`);
      case 'done':
        return (c.done ? `Added ${countTitles(c.done)} to MyAnimeList.` : lacking || refused ? 'Nothing else to add.' : 'MyAnimeList has everything on your AniList list.') + lacking + refused;
      case 'stopped':
        return `Stopped: ${c.done} of ${c.total} added to MyAnimeList.`;
      case 'failed':
        return `Stopped: ${why}.`;
      default:
        return '';
    }
  }

  // An old count may be wrong by now: start with a new one
  const READY_MS = 60 * 60 * 1000;
  function malCopyNow() {
    const c = malCopy && malCopy.userId === aniList?.user?.id ? malCopy : null;
    return c?.state === 'ready' && Date.now() - c.comparedAt > READY_MS ? null : c;
  }

  // One copy at a time: the other button waits
  function renderMalCopy(both, copying) {
    const c = both ? malCopyNow() : null;
    const running = COPY_RUNNING.includes(c?.state);
    renderRoute('mal-copy-setting', c, running);
    el('mal-copy-text').textContent = c ? malCopyText(c) : MAL_COPY_ABOUT;
    renderNames('mal-copy', ['ready', 'done'].includes(c?.state) && c.notThere?.length > 3 ? c.notThere : []);
    el('mal-copy-text').setAttribute('aria-live', ['looking', 'copying'].includes(c?.state) ? 'off' : 'polite'); // not every single title
    el('btn-mal-copy').textContent = running ? 'Stop'
      : { ready: `Add ${countTitles(c?.total)}`, stopped: 'Continue', failed: 'Try again' }[c?.state] || 'Copy now';
    el('btn-mal-copy').classList.toggle('btn-primary', c?.state === 'ready');
    el('btn-mal-copy').classList.toggle('btn-secondary', c?.state !== 'ready');
    el('btn-mal-copy-cancel').classList.toggle('hidden', c?.state !== 'ready');
    el('btn-mal-copy').disabled = copying;
    el('btn-copy').disabled = el('btn-copy-setting').disabled = running;
  }

  async function changeMalCopy(step) {
    el('btn-mal-copy').disabled = true;
    try {
      const res = await chrome.runtime.sendMessage({ type: 'MAL_COPY', data: { step } });
      if (!res?.success) throw new Error(res?.error || 'try again');
    } catch (err) {
      malCopy = { userId: aniList?.user?.id, state: 'failed', error: err.message || 'try again' };
    }
    renderCopy();
  }
  el('btn-mal-copy').addEventListener('click', () => {
    const state = malCopyNow()?.state;
    changeMalCopy(COPY_RUNNING.includes(state) ? 'stop' : ['ready', 'stopped', 'failed'].includes(state) ? 'copy' : 'check');
  });
  el('btn-mal-copy-cancel').addEventListener('click', () => changeMalCopy('stop'));

  function openCopySettings() {
    showPage('settings');
    el('copy-group').scrollIntoView({ block: 'center' });
  }
  el('btn-copy-closed').addEventListener('click', openCopySettings);

  async function startOrStopCopy(e) {
    const stop = COPY_RUNNING.includes(copy?.state);
    e.currentTarget.disabled = true;
    const btn = e.currentTarget;
    try {
      const res = await chrome.runtime.sendMessage({ type: 'ANILIST_COPY', data: { stop } });
      if (!res?.success) throw new Error(res?.error || 'try again');
    } catch (err) {
      copy = { userId: aniList?.user?.id, startedAt: Date.now(), state: 'failed', error: err.message || 'try again' };
    }
    btn.disabled = false;
    renderCopy();
  }
  el('btn-copy').addEventListener('click', startOrStopCopy);
  el('btn-copy-setting').addEventListener('click', startOrStopCopy);
  el('btn-copy-close').addEventListener('click', () => {
    copySeen = null;
    saveClosed('copy', `${copy?.userId}:${copy?.state === 'offer' ? 'offer' : copy?.startedAt}`);
    renderCopy();
    // Closed before everything was copied: say where it is
    if (copy?.state !== 'done') {
      el('copy-closed').classList.remove('hidden');
      el('btn-copy-closed').focus();
    }
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !(changes.anilist_copy || changes.mal_copy)) return;
    if (changes.anilist_copy) copy = changes.anilist_copy.newValue || null;
    if (changes.mal_copy) {
      const was = malCopy?.state;
      malCopy = changes.mal_copy.newValue || null;
      if (was === 'copying' && malCopy?.state !== 'copying') { // the title being watched may be on the list now
        listState = null;
        updateSessionUI();
      }
    }
    renderCopy();
  });

  // a: the background's answer ({ configured, connected, expired, user, loginPending, waiting })
  function renderAniList(a) {
    aniList = a || null;
    if (!aniList?.connected) cardAniList = null; // (another account may be connected next)
    renderAccounts();
    renderSource();
    if (currentSession) updateSessionUI(); // names the lists that were searched, or have the title
    if (!a?.configured) return;
    const known = a.connected || a.expired;
    const picture = known ? a.user?.picture : null;
    el('anilist-avatar-wrap').classList.toggle('hidden', !picture);
    el('anilist-logo').classList.toggle('hidden', !!picture);
    if (picture) el('anilist-avatar').src = picture;
    el('anilist-name').textContent = (known && a.user?.name) || 'AniList';

    const state = el('anilist-state');
    const long = (text) => `<span class="long">${text}</span>`;
    const waiting = Number(a.waiting) || 0;
    if (a.connected && !a.expired) {
      state.innerHTML = `<span>${waiting ? `${waiting}${long(` change${waiting === 1 ? '' : 's'}`)} waiting${long(' for AniList')}` : `Connected${long(' to AniList')}`}</span>`;
    } else state.textContent = a.expired ? 'AniList login expired'
      : a.loginPending ? 'Approve it on AniList'
      : 'Update both lists at once';
    state.classList.toggle('warn', !!a.expired || !!(a.connected && a.waiting));
    state.classList.toggle('muted', !known);

    btnAniListConnect.classList.toggle('hidden', !!a.connected);
    el('btn-anilist-close').classList.toggle('hidden', !!known || !!a.loginPending);
    btnAniListConnect.textContent = a.expired ? 'Reconnect' : 'Connect';
    el('btn-anilist-logout').classList.toggle('hidden', !known);
    el('anilist-code-form').classList.toggle('hidden', !!a.connected || !a.loginPending);
    if (a.connected) aniListError.classList.add('hidden');
  }

  async function refreshAniList() {
    const res = await chrome.runtime.sendMessage({ type: 'GET_STATUS' });
    renderAniList(res?.anilist);
  }

  function showAniListError(err, box = aniListError) {
    box.textContent = err.message || 'AniList login failed. Please try again.';
    box.classList.remove('hidden');
  }

  // btn: on AniList's card, or on the log-in page. box: where that one shows what went wrong
  async function connectAniList(btn, box) {
    box.classList.add('hidden');
    btn.disabled = true;
    try {
      // First, while the click still counts: Firefox (and updates) can lack this access
      const granted = await chrome.permissions.request({ origins: ANILIST_ORIGINS });
      if (granted === false) throw new Error('AniSync needs access to anilist.co to connect.');
      const res = await chrome.runtime.sendMessage({ type: 'ANILIST_LOGIN', data: await loginFrom() });
      if (!res?.success) throw new Error(res?.error);
      if (res.close) closeForLogin('AniList', box);
      else await refreshAniList();
    } catch (err) {
      showAniListError(err, box);
    } finally {
      btn.disabled = false;
    }
  }
  btnAniListConnect.addEventListener('click', () => connectAniList(btnAniListConnect, aniListError));
  el('btn-login-anilist').addEventListener('click', () => connectAniList(el('btn-login-anilist'), el('login-anilist-error')));

  el('anilist-code-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    aniListError.classList.add('hidden');
    try {
      const res = await chrome.runtime.sendMessage({ type: 'ANILIST_CODE', data: { code: el('anilist-code').value } });
      if (!res?.success) throw new Error(res?.error);
      el('anilist-code').value = '';
      await refreshAniList();
    } catch (err) {
      showAniListError(err);
    }
  });

  el('btn-anilist-logout').addEventListener('click', async () => {
    if (!confirm('Disconnect AniList? Your AniList list stays as it is.')) return;
    await chrome.runtime.sendMessage({ type: 'ANILIST_LOGOUT' });
    await refreshAniList();
  });

  // The login finishes in another tab, and waiting changes go out in the background
  let aniListRefresh = null;
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !(changes.anilist_auth || changes.anilist_pending)) return;
    clearTimeout(aniListRefresh);
    // Every change is "waiting" for the moment it takes to send: only show it if it stays
    aniListRefresh = setTimeout(() => refreshAniList().catch(() => {}), changes.anilist_auth ? 0 : 1500);
  });

  // Force Sync button
  btnForceSync.addEventListener('click', async () => {
    const session = currentSession;
    if (!session) return;

    btnForceSync.disabled = true;
    btnForceSync.textContent = 'Syncing...';

    try {
      const res = await chrome.runtime.sendMessage(session.kind === 'manga'
        ? {
          type: 'SYNC_CHAPTER',
          data: { mangaTitle: session.title, chapterNumber: session.number, malId: session.malId, force: true }
        }
        : {
          type: 'SYNC_EPISODE',
          data: { animeTitle: session.title, episodeNumber: session.number, malId: session.malId, duration: session.duration, force: true }
        });

      if (res && res.success && (res.removed || res.waiting)) {
        showToast(res.message, { ms: 6000 });
        btnForceSync.disabled = false;
        btnForceSync.textContent = 'Force Sync Now';
      } else if (res && res.success) {
        btnForceSync.textContent = 'Synced ✓';
        if (session.aniListRemoved) {
          if (session.kind === 'manga') latestReading = { ...latestReading, aniListRemoved: false };
          else latestPlayback = { ...latestPlayback, aniListRemoved: false };
          updateSessionUI();
        }
        setTimeout(() => {
          btnForceSync.disabled = false;
          btnForceSync.textContent = 'Force Sync Now';
        }, 2000);
        // Refresh recent
        const status = await chrome.runtime.sendMessage({ type: 'GET_STATUS' });
        if (status?.recentSyncs) renderRecentList(status.recentSyncs);
      } else {
        alert(res?.error || 'Failed to sync.');
        btnForceSync.disabled = false;
        btnForceSync.textContent = 'Force Sync Now';
      }
    } catch (err) {
      alert(`Error: ${err.message}`);
      btnForceSync.disabled = false;
      btnForceSync.textContent = 'Force Sync Now';
    }
  });

  // ---------- "Wrong match?": point this title at the right MAL entry ----------

  btnFixMatch.addEventListener('click', () => {
    const show = matchForm.classList.contains('hidden');
    matchForm.classList.toggle('hidden', !show);
    matchError.classList.add('hidden');
    if (show) {
      matchInput.value = '';
      matchInput.placeholder = `MyAnimeList ${currentSession?.kind === 'manga' ? 'manga' : 'anime'} link or ID`;
      matchInput.focus();
    }
  });

  // Accepts "https://myanimelist.net/manga/2/Berserk", "myanimelist.net/anime/5114" or "5114"
  function parseMalInput(text) {
    const str = (text || '').trim();
    const link = str.match(/myanimelist\.net\/(anime|manga)\/(\d{1,7})/i);
    if (link) return { kind: link[1].toLowerCase(), id: Number(link[2]) };
    if (/^\d{1,7}$/.test(str) && Number(str) > 0) return { kind: null, id: Number(str) };
    return null;
  }

  function showMatchError(text) {
    matchError.textContent = text;
    matchError.classList.remove('hidden');
  }

  matchForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const session = currentSession;
    if (!session) return;
    const parsed = parseMalInput(matchInput.value);
    if (!parsed) return showMatchError('Paste a MyAnimeList link (or just the number in it).');
    if (parsed.kind && parsed.kind !== session.kind) {
      return showMatchError(`That's a MyAnimeList ${parsed.kind} link, but this is ${session.kind === 'manga' ? 'a manga' : 'an anime'}.`);
    }

    const btn = document.getElementById('btn-save-match');
    btn.disabled = true;
    try {
      const res = await chrome.runtime.sendMessage({
        type: 'SET_MATCH_OVERRIDE',
        data: { kind: session.kind, title: session.title, malId: parsed.id }
      });
      if (res?.success) {
        matchForm.classList.add('hidden');
        matchError.classList.add('hidden');
        session.malId = res.entry.id;
        session.listId = res.entry.id;
        session.malTitle = res.entry.title;
        session.aniList = null;
        session.aniListRemoved = false;
        session.aniListPart = null;
        renderMatch(session);
        renderListStatus();
      } else {
        showMatchError(res?.error || 'Could not save the match.');
      }
    } catch (err) {
      showMatchError(err.message || 'Could not save the match.');
    } finally {
      btn.disabled = false;
    }
  });

  // Header buttons: Settings and My List are their own pages, so the main page stays short
  function showPage(page) {
    closeListMenu();
    const body = document.body;
    const wasMyList = body.classList.contains('mylist-open');
    body.classList.toggle('settings-open', page === 'settings');
    body.classList.toggle('mylist-open', page === 'mylist');
    btnSettings.title = page === 'settings' ? 'Close settings' : 'Settings';
    btnMyList.title = page === 'mylist' ? 'Close My List' : 'Open your anime and manga list';
    if (page === 'mylist' && !wasMyList) {
      // Always opens on the list, with an empty search box
      clearSearch({ reload: false });
      loadMyList();
    }
    if (page === 'main' && wasMyList) {
      // The list may have changed on My List: read the session's status again
      listState = null;
      updateSessionUI();
    }
    window.scrollTo(0, 0);
  }
  const currentPage = () => document.body.classList.contains('settings-open') ? 'settings'
    : document.body.classList.contains('mylist-open') ? 'mylist' : 'main';
  btnSettings.addEventListener('click', () => showPage(currentPage() === 'settings' ? 'main' : 'settings'));
  btnSettingsBack.addEventListener('click', () => showPage('main'));
  btnMyList.addEventListener('click', () => showPage(currentPage() === 'mylist' ? 'main' : 'mylist'));
  btnMyListBack.addEventListener('click', () => showPage('main'));

  // ---------- Settings page ----------

  // The switches: element, name in the settings, and whether it is on by itself
  const SWITCHES = [
    ['toggle-aniskip', 'useAniSkip', true],
    ['toggle-short-versions', 'syncShortVersions', true], // episodes the site has cut
    ['toggle-auto-status', 'autoUpdateStatus', true],
    ['toggle-manga', 'trackManga', true],
    ['toggle-dates', 'fillDates', true],
    ['toggle-rewatch', 'trackRewatches', false],
    ['toggle-notifications', 'notificationsEnabled', true]
  ];

  // One after the other: two quick clicks would both read the old settings, and one would be lost
  // (false: it couldn't be saved)
  let settingsSaved = Promise.resolve();
  function saveSetting(key, value) {
    settingsSaved = settingsSaved.then(async () => {
      const { settings = {} } = await chrome.storage.local.get('settings');
      await chrome.storage.local.set({ settings: { ...settings, [key]: value } });
      return true;
    }).catch((err) => {
      console.warn('Could not save the setting:', err.message);
      return false;
    });
    return settingsSaved;
  }
  for (const [id, key] of SWITCHES) document.getElementById(id).addEventListener('change', (e) => saveSetting(key, e.target.checked));

  // The slider is the point on an episode of 24 minutes where it counts, by the rule of the background
  // (buildSyncPlan): at the threshold, or 15 s before the ending if that comes first. The ending is the
  // background's estimate for this length (estimateCreditsSeconds)
  const EPISODE_SECONDS = 24 * 60;
  const LATEST_SECONDS = Math.round(EPISODE_SECONDS - (60 + 0.06 * EPISODE_SECONDS) - 15);
  function renderThreshold() {
    const percent = Number(thresholdSlider.value);
    const at = Math.min(EPISODE_SECONDS * percent / 100, LATEST_SECONDS);
    const clock = `${Math.floor(at / 60)}:${String(Math.floor(at % 60)).padStart(2, '0')}`;
    thresholdVal.textContent = `${percent}%`;
    document.getElementById('threshold-when').textContent = `An episode of 24 minutes counts at ${clock}, ` +
      (at === LATEST_SECONDS ? 'just before the ending starts.' : 'or at the ending if that starts sooner.');
    document.getElementById('threshold-fill').style.width = `${at / EPISODE_SECONDS * 100}%`;
    thresholdSlider.setAttribute('aria-valuetext', `${percent}%, ${clock} into an episode of 24 minutes`);
  }
  thresholdSlider.addEventListener('input', renderThreshold);
  thresholdSlider.addEventListener('change', () => saveSetting('syncThreshold', parseInt(thresholdSlider.value, 10)));
  renderThreshold();

  // ---------- Site list info (stays hidden: the built-in list is fixed) ----------
  const siteListRow = document.getElementById('site-list-row');
  const siteListInfo = document.getElementById('site-list-info');
  const btnRefreshSites = document.getElementById('btn-refresh-sites');

  function renderSiteList(meta, canRefresh) {
    siteListRow.classList.toggle('hidden', !canRefresh);
    if (!meta) {
      siteListInfo.textContent = 'Not loaded yet';
      return;
    }
    let text = `${meta.sites} anime sites · ${meta.mangaSites || 0} manga sites · ${meta.domains + (meta.mangaDomains || 0)} domains · checked ${formatTimeAgo(meta.checkedAt)} (${meta.source})`;
    const ch = meta.lastChange;
    if (ch) text += ` · last change ${formatTimeAgo(ch.at)}: +${ch.added.length} / −${ch.removed.length}`;
    siteListInfo.textContent = text;
    siteListInfo.title = ch ? `Added: ${ch.added.join(', ') || '—'}\nRemoved: ${ch.removed.join(', ') || '—'}` : '';
  }

  chrome.runtime.sendMessage({ type: 'GET_STATUS' }).then((res) => {
    if (res) renderSiteList(res.siteList, res.canRefreshSites);
  }).catch(() => {});

  btnRefreshSites.addEventListener('click', async () => {
    btnRefreshSites.disabled = true;
    btnRefreshSites.textContent = 'Updating...';
    try {
      const res = await chrome.runtime.sendMessage({ type: 'REFRESH_SITES_NOW' });
      renderSiteList(res?.siteList, true);
    } catch (_) {}
    btnRefreshSites.disabled = false;
    btnRefreshSites.textContent = 'Update now';
  });

  // Clear cached title matches so the next sync re-searches MAL
  btnClearCache.addEventListener('click', async () => {
    btnClearCache.disabled = true;
    try {
      const res = await chrome.runtime.sendMessage({ type: 'CLEAR_MATCH_CACHE' });
      btnClearCache.textContent = res?.success ? 'Cleared ✓' : 'Failed';
    } catch (err) {
      btnClearCache.textContent = 'Failed';
    }
    setTimeout(() => {
      btnClearCache.disabled = false;
      btnClearCache.textContent = 'Reset';
    }, 2000);
  });

  // ---------- This site / user-enabled sites ----------

  const siteSection = document.getElementById('site-section');
  const siteHost = document.getElementById('site-host');
  const siteState = document.getElementById('site-state');
  const siteHint = document.getElementById('site-hint');
  const btnSiteToggle = document.getElementById('btn-site-toggle');
  const userSitesList = document.getElementById('user-sites-list');
  const siteAccessBanner = document.getElementById('site-access-banner');
  const siteAccessCount = document.getElementById('site-access-count');
  const btnGrantAll = document.getElementById('btn-grant-all');

  // Embeds that are never the video player (ads, comments, captchas, analytics)
  const IGNORED_FRAME_HOSTS = [
    'google.com', 'googlesyndication.com', 'doubleclick.net', 'googletagmanager.com', 'gstatic.com',
    'facebook.com', 'twitter.com', 'x.com', 'disqus.com', 'recaptcha.net', 'hcaptcha.com',
    'discord.com', 'cloudflare.com', 'amazon-adsystem.com', 'youtube.com'
  ];

  let siteCtx = null;    // { tabId, host, frames }
  let siteStatus = null; // response of SITE_STATUS

  const originsFor = (host) => [`*://${host}/*`, `*://*.${host}/*`];
  const normalizeHost = (h) => (h || '').toLowerCase().replace(/^www\./, '');

  // Player iframes live on other domains; the store edition needs access to them too.
  async function collectFrameHosts(tabId, host) {
    if (!chrome.scripting?.executeScript) return [];
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        func: () => [...document.querySelectorAll('iframe')]
          .map(f => f.src || f.getAttribute('data-src') || '')
          .filter(Boolean)
      });
      const hosts = new Set();
      for (const src of results?.[0]?.result || []) {
        try {
          const h = normalizeHost(new URL(src).hostname);
          const ignored = IGNORED_FRAME_HOSTS.some(i => h === i || h.endsWith('.' + i));
          if (h && h !== host && !h.endsWith('.' + host) && !ignored) hosts.add(h);
        } catch (_) {}
      }
      return [...hosts].slice(0, 6);
    } catch (_) {
      return [];
    }
  }

  function renderUserSites(sites) {
    userSitesList.innerHTML = '';
    if (!sites || sites.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state-sm';
      empty.textContent = 'No sites added yet. Open a site, then press Enable in AniSync.';
      userSitesList.appendChild(empty);
      return;
    }
    for (const site of sites) {
      const row = document.createElement('div');
      row.className = 'user-site-item';
      const name = document.createElement('span');
      name.textContent = site.domain;
      name.title = site.frames?.length ? `Player: ${site.frames.join(', ')}` : site.domain;
      const btn = document.createElement('button');
      btn.className = 'btn-remove';
      btn.title = `Remove ${site.domain}`;
      btn.textContent = '×';
      btn.addEventListener('click', async () => {
        await removeUserSite(site.domain);
        await initSite();
      });
      row.appendChild(name);
      row.appendChild(btn);
      userSitesList.appendChild(row);
    }
  }

  function renderSite() {
    const st = siteStatus;
    renderUserSites(st?.userSites || []);

    const needing = st?.needingAccess || [];
    siteAccessBanner.classList.toggle('hidden', needing.length === 0);
    siteAccessCount.textContent = String(needing.length);

    if (!siteCtx || !st) {
      siteSection.classList.add('hidden');
      return;
    }
    siteSection.classList.remove('hidden');
    siteHost.textContent = siteCtx.host;
    siteState.classList.remove('site-state-on');
    siteHint.classList.add('hidden');
    btnSiteToggle.classList.remove('hidden');
    btnSiteToggle.disabled = false;

    if (st.builtin) {
      const kinds = [st.builtinAnime && 'anime', st.builtinManga && 'manga'].filter(Boolean).join(' + ');
      siteState.textContent = `✓ Supported${kinds ? ` (${kinds})` : ''}`;
      siteState.classList.add('site-state-on');
      btnSiteToggle.classList.add('hidden');
    } else if (st.userSite) {
      siteState.textContent = '✓ Enabled by you';
      siteState.classList.add('site-state-on');
      btnSiteToggle.textContent = 'Disable';
    } else {
      siteState.textContent = 'Not tracked on this site';
      btnSiteToggle.textContent = 'Enable';
      if (!st.staticContentScripts) siteHint.classList.remove('hidden');
    }
  }

  async function initSite() {
    let tab = null;
    try {
      [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    } catch (_) {}

    let host = null;
    try {
      const url = new URL(tab?.url || '');
      if (url.protocol === 'http:' || url.protocol === 'https:') host = normalizeHost(url.hostname);
    } catch (_) {}

    try {
      siteStatus = await chrome.runtime.sendMessage({ type: 'SITE_STATUS', hostname: host || '' });
    } catch (_) {
      siteStatus = null;
    }

    siteCtx = host ? { tabId: tab.id, host, frames: siteCtx?.host === host ? siteCtx.frames : [] } : null;
    renderSite();
    tabHost = host;
    updateSessionUI();

    // Look for the player iframe up front, so the click handler can request
    // permission immediately (permission prompts need a direct user click)
    if (siteCtx && siteStatus && !siteStatus.staticContentScripts && !siteStatus.builtin && !siteStatus.userSite) {
      siteCtx.frames = await collectFrameHosts(siteCtx.tabId, siteCtx.host);
    }
  }

  async function removeUserSite(domain) {
    const { user_sites = [] } = await chrome.storage.sync.get('user_sites');
    const site = user_sites.find(s => s.domain === domain);
    const remaining = user_sites.filter(s => s.domain !== domain);
    await chrome.storage.sync.set({ user_sites: remaining });

    if (site && siteStatus && !siteStatus.staticContentScripts) {
      // Don't revoke a player host another enabled site still uses
      const stillUsed = new Set(remaining.flatMap(s => [s.domain, ...(s.frames || [])]));
      const hosts = [site.domain, ...(site.frames || [])].filter(h => !stillUsed.has(h));
      if (hosts.length) {
        try {
          await chrome.permissions.remove({ origins: hosts.flatMap(originsFor) });
        } catch (_) {}
      }
    }
    await chrome.runtime.sendMessage({ type: 'APPLY_USER_SITES' }).catch(() => {});
  }

  btnSiteToggle.addEventListener('click', async () => {
    if (!siteCtx || !siteStatus) return;
    const { tabId, host, frames } = siteCtx;

    if (siteStatus.userSite) {
      btnSiteToggle.disabled = true;
      await removeUserSite(siteStatus.userSite.domain);
      chrome.tabs.reload(tabId).catch(() => {});
      await initSite();
      return;
    }

    // Store edition: ask the browser for access first (must be the first await after the click)
    if (!siteStatus.staticContentScripts) {
      let granted = false;
      try {
        granted = await chrome.permissions.request({ origins: [host, ...frames].flatMap(originsFor) });
      } catch (err) {
        siteState.textContent = `Could not request access: ${err.message}`;
        return;
      }
      if (!granted) {
        siteState.textContent = 'Access was not granted';
        return;
      }
    }

    btnSiteToggle.disabled = true;
    const { user_sites = [] } = await chrome.storage.sync.get('user_sites');
    const next = user_sites.filter(s => s.domain !== host).concat([{ domain: host, frames }]);
    await chrome.storage.sync.set({ user_sites: next });

    // Make sure the detector is registered before reloading the page
    await chrome.runtime.sendMessage({ type: 'APPLY_USER_SITES' }).catch(() => {});
    chrome.tabs.reload(tabId).catch(() => {});
    await initSite();
  });

  btnGrantAll.addEventListener('click', async () => {
    const needing = new Set(siteStatus?.needingAccess || []);
    const sites = (siteStatus?.userSites || []).filter(s => needing.has(s.domain));
    const origins = sites.flatMap(s => [s.domain, ...(s.frames || [])]).flatMap(originsFor);
    if (origins.length === 0) return;
    try {
      const granted = await chrome.permissions.request({ origins });
      if (granted) await chrome.runtime.sendMessage({ type: 'APPLY_USER_SITES' }).catch(() => {});
    } catch (_) {}
    await initSite();
  });

  initSite();

  // Version from the manifest, so the footer can't fall behind a release
  document.getElementById('app-version').textContent = `AniSync v${chrome.runtime.getManifest().version}`;

  // Initial load
  init();

  // An episode / chapter of the card's title just auto-synced: show MAL's new count
  // (and status) on the card, unless a −/+ change of the user's is still on its way
  chrome.storage.onChanged.addListener((changes) => {
    const newest = changes.recent_syncs?.newValue?.[0];
    const st = listState;
    if (!newest || !st?.key || st.loading || st.busy || !currentSession) return;
    if (Date.now() - (newest.syncedAt || 0) > 30 * 1000) return;
    const id = (newest.kind === 'manga' ? 'manga' : 'anime') !== st.kind ? null
      : newest.aniListId ? `al${newest.aniListId}` : newest.mangaId || newest.animeId;
    if (String(id) !== String(st.malId)) return;
    if (sessionEntry?.key === st.key && (sessionEntry.timer || sessionEntry.saving || sessionEntry.editing)) return;
    loadListStatus(currentSession);
  });

  // Poll for live playback changes while popup is open
  setInterval(async () => {
    const saved = await within(5000, () => chrome.storage.local.get(['current_playback', 'current_reading'])).catch(() => null);
    // Firefox on Android doesn't close this page when AniSync is replaced or removed (Mozilla bug
    // 2015895), and then nothing works in it any more
    setSilent('storage', !saved);
    if (!saved) return;
    latestPlayback = saved.current_playback || null;
    latestReading = saved.current_reading || null;
    updateSessionUI();
  }, 3000);
});
