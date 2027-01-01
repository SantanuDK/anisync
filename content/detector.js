// AniSync - Streaming Page Content Script & Video Observer
//
// Runs in every frame. Top frames only activate on supported streaming domains.
// Player iframes (which live on arbitrary embed domains) ask the background whether
// their tab is a supported site, then relay progress through the extension.

(() => {
  if (window.__anisyncDetectorLoaded) return;
  window.__anisyncDetectorLoaded = true;

  const isTopFrame = window === window.top;

  // Shorter videos (ads, trailers, previews) never count as an episode
  const MIN_EPISODE_SECONDS = 120;
  // Endings run ~90s. On short episodes that's a big share of the runtime, so reaching
  // the last 90s also counts as watched (with at least half the episode played).
  const OUTRO_SECONDS = 90;
  const OUTRO_MIN_PERCENT = 50;
  // Pages without an episode number are only considered when the video is movie-length
  const MOVIE_MIN_SECONDS = 30 * 60;
  const STATUS_THROTTLE_MS = 3000;
  const IFRAME_THROTTLE_MS = 2000;
  const SYNC_RETRY_MS = 60 * 1000;
  // An episode syncs only after this much of it was actually played on the page
  const MIN_PLAYED_SECONDS = 20;
  // How long after an in-page episode switch the old player's reports are ignored
  const OLD_VIDEO_GUARD_MS = 30 * 1000;

  // ---------- Extension reloaded / updated ----------
  //
  // Reloading or updating the extension leaves this copy running in tabs that were
  // already open, cut off from the extension. Chrome then throws straight away
  // ("Extension context invalidated") instead of rejecting, so .catch() never sees it.
  // send() turns that into a normal rejection, and the first time it happens this
  // copy shuts itself down (the page needs a refresh to be tracked again).
  let orphaned = false;
  const cleanups = [];

  function shutDown() {
    if (orphaned) return;
    orphaned = true;
    for (const fn of cleanups.splice(0)) {
      try { fn(); } catch (_) {}
    }
  }

  function send(message) {
    let alive = false;
    try { alive = !!chrome.runtime?.id; } catch (_) {}
    if (orphaned || !alive) {
      shutDown();
      return Promise.reject(new Error('AniSync was reloaded; refresh the page'));
    }
    try {
      return chrome.runtime.sendMessage(message);
    } catch (err) {
      shutDown();
      return Promise.reject(err);
    }
  }

  // setInterval that stops when this copy shuts down
  function every(ms, fn) {
    const id = setInterval(() => { if (!orphaned) fn(); }, ms);
    cleanups.push(() => clearInterval(id));
    return id;
  }

  // Tracking paused in the popup: the page is still followed (the popup shows what is on), but what is
  // played or read meanwhile doesn't count. The background refuses to save too, whatever a page says.
  let paused = false;
  const onPause = []; // called when it changes
  function setPaused(now) {
    if (now === paused) return;
    paused = now;
    for (const fn of onPause) fn();
  }

  let activeVideo = null;
  let detachVideo = null;
  let customRules = [];
  let syncThreshold = 80;

  // ---------- Domain helpers ----------

  function hostMatches(hostname, domain) {
    const h = hostname.toLowerCase().replace(/^www\./, '');
    const d = (domain || '').toLowerCase().replace(/^www\./, '');
    return !!d && (h === d || h.endsWith('.' + d));
  }

  function isSupportedHost(hostname, domains) {
    return domains.some(d => hostMatches(hostname, d));
  }

  // ---------- Metadata extraction ----------

  // "/episode-12", "-ep12", "/ep/12", "?ep=12", "?episode=12"
  const EP_URL_RE = /(?:^|[\/\-_.?&=])(?:episode|ep)[-_\/=]?(\d{1,4})(?=$|[\/\-_.?&#])/i;
  // "s01e05"
  const SXE_RE = /\bs\d{1,2}e(\d{1,4})\b/i;
  // "Episode 5", "Ep. 5", "Ep5", "S01E05", "E05", and Ani-One style "《Title》#5"
  const EP_TEXT_RE = /\b(?:episode|ep\.?)\s*(\d{1,4})\b|\bS\d{1,2}E(\d{1,4})\b|\bE(\d{1,4})\b|[》」』]\s*#(\d{1,4})(?=[\s(\[【]|$)/i;

  // Videos about an episode rather than the episode itself (matters on YouTube/Bilibili,
  // which are on the supported list because of official anime channels)
  const NOT_EPISODE_RE = /\b(reactions?|reacts?|reacting|review|recap|explained|breakdown|analysis|amv|trailer|teaser|pv|preview|opening|ending|op|ed|ost|soundtrack|clip|scene|edit|shorts|tier list|top \d+|podcast|cosplay|abridged|parody|fan ?made|fan ?dub|live[- ]action|compilation)\b|\bepisodes?\s*\d+\s*(?:to|-|–|~)\s*\d+/i;

  // General video platforms host lots of fan content around anime. There, only
  // episode-length videos count (official uploads are ~20-25 min; double-length
  // specials like Oshi no Ko ep 1 run ~90 min). Longer uploads are compilations.
  const GENERAL_PLATFORMS = ['youtube.com', 'bilibili.com', 'bilibili.tv', 'dailymotion.com'];
  const PLATFORM_MIN_SECONDS = 15 * 60;
  const PLATFORM_MAX_SECONDS = 100 * 60;

  function isEpisodeLength(duration) {
    const onPlatform = GENERAL_PLATFORMS.some(d => hostMatches(window.location.hostname, d));
    if (onPlatform) return duration >= PLATFORM_MIN_SECONDS && duration <= PLATFORM_MAX_SECONDS;
    return duration >= MIN_EPISODE_SECONDS;
  }

  // First visible, non-empty <h1>. SPA sites (e.g. YouTube) keep hidden or stale
  // headings from previous pages in the DOM.
  function mainHeading() {
    for (const h of document.querySelectorAll('h1')) {
      const text = h.textContent.trim();
      if (text.length > 1 && h.getClientRects().length > 0) return text;
    }
    return '';
  }

  function toEpisode(str) {
    const n = parseInt(str, 10);
    return n >= 1 && n <= 5000 ? n : null;
  }

  function extractAnimeMetadata() {
    const hostname = window.location.hostname;
    let title = '';
    let episode = null;

    // 1. Site-specific selectors, if the remote rules provide them
    const matchedRule = customRules.find(r => {
      const list = Array.isArray(r.domains) ? r.domains : [r.domain];
      return list.some(d => hostMatches(hostname, d));
    });

    if (matchedRule) {
      if (matchedRule.titleSelector) {
        const el = document.querySelector(matchedRule.titleSelector);
        if (el) title = el.textContent.trim();
      }
      if (matchedRule.epSelector) {
        const el = document.querySelector(matchedRule.epSelector);
        if (el) {
          const val = el.getAttribute('data-number') || el.textContent;
          const match = val.match(/\b(\d{1,4})\b/);
          if (match) episode = toEpisode(match[1]);
        }
      }
    }

    // 2. Highlighted entry in the episode list (SPA streaming sites)
    const activeEpEl = document.querySelector(
      'a.active[href*="ep"], a[class*="active"][href*="ep"], [class*="active"][data-number], [class*="active"][data-num], .episode-item.active, .ep-item.active, .ssl-item.active, li.active a[href*="ep"]'
    );
    if (!episode) {
      if (activeEpEl) {
        const dataNum = activeEpEl.getAttribute('data-number') || activeEpEl.getAttribute('data-num');
        if (dataNum) {
          episode = toEpisode(dataNum);
        } else {
          const href = activeEpEl.getAttribute('href') || '';
          const hrefMatch = href.match(EP_URL_RE) || href.match(SXE_RE);
          if (hrefMatch) {
            episode = toEpisode(hrefMatch[1]);
          } else {
            const textMatch = activeEpEl.textContent.match(/\b(\d{1,4})\b/);
            if (textMatch) episode = toEpisode(textMatch[1]);
          }
        }
      }
    }

    // 3. URL path / query
    if (!episode) {
      const path = window.location.pathname;
      const urlMatch = path.match(EP_URL_RE) || path.match(SXE_RE) || window.location.search.match(EP_URL_RE);
      if (urlMatch) episode = toEpisode(urlMatch[1]);
    }

    // 4. Main heading
    const h1Text = mainHeading();
    if (!title) {
      if (h1Text) {
        const parsedH1 = parseDocTitle(h1Text);
        if (parsedH1.title) {
          title = parsedH1.title;
          if (!episode && parsedH1.episode) episode = parsedH1.episode;
        } else {
          title = h1Text;
        }
      }
    }

    // 5. Document title
    if (!title || !episode) {
      const parsed = parseDocTitle(document.title);
      if (!title && parsed.title) title = parsed.title;
      if (!episode && parsed.episode) episode = parsed.episode;
    }

    if (NOT_EPISODE_RE.test(document.title) || NOT_EPISODE_RE.test(h1Text)) return null;

    // 6. No episode number anywhere: keep a title-only candidate. It may be a movie;
    //    the background confirms with MyAnimeList (type + length) before anything syncs.
    if (!title && document.title) title = stripSiteSuffix(document.title.trim());

    if (title) title = cleanTitle(title);

    // Many streaming sites put the MyAnimeList ID on their episode links
    // (e.g. <a data-mal="62983">). That's exact, so no title search is needed.
    let malId = null;
    let malRaw = (activeEpEl?.closest('[data-mal]')?.getAttribute('data-mal') || '').trim();
    if (!malRaw) {
      // Page-wide IDs only count if they all agree: "related"/"recommended" lists
      // carry other shows' IDs, and picking one of those would sync the wrong anime.
      const ids = new Set([...document.querySelectorAll('[data-mal]')]
        .map(el => (el.getAttribute('data-mal') || '').trim())
        .filter(Boolean));
      if (ids.size === 1) malRaw = [...ids][0];
    }
    if (/^\d{1,7}$/.test(malRaw) && Number(malRaw) > 0) malId = Number(malRaw);

    if (title && title.length > 1) {
      return { title, episode: episode || null, malId };
    }
    return null;
  }

  // Strip a trailing " - SiteName" / " | SiteName" only when it really looks like a
  // site name, so subtitles like "Re:Zero - Starting Life in Another World" survive.
  function stripSiteSuffix(str) {
    const m = str.match(/^(.+?)\s+[-–|]\s+([^-–|]+)$/);
    if (!m) return str;
    const suffix = m[2].toLowerCase().replace(/[^a-z0-9]/g, '');
    const labels = window.location.hostname.toLowerCase().replace(/^www\./, '').split('.');
    const siteBase = (labels.length > 1 ? labels[labels.length - 2] : labels[0]).replace(/[^a-z0-9]/g, '');
    const looksLikeSite = (siteBase.length > 2 && suffix.includes(siteBase)) ||
      /anime|watch|stream|online|free|\btv$/.test(m[2].toLowerCase());
    return looksLikeSite ? m[1] : str;
  }

  function cleanTitle(str) {
    let out = str
      .replace(/【[^】]*】/g, ' ')        // channel tags like 【Ani-One Asia】
      .replace(/[《》「」『』]/g, ' ')    // title brackets
      .replace(/^\s*(Watch|Stream)\s+/i, '')
      .replace(/\s+(English\s+Sub(?:bed)?|Eng\s+Dub|Sub|Dub|Free\s+Online|HD|1080p|720p)\b.*$/i, '')
      .replace(/\s+/g, ' ')
      .trim();
    out = stripSiteSuffix(out);
    return out.replace(/[-–:|]\s*$/, '').trim();
  }

  // Parse strings like "Watch Jujutsu Kaisen Episode 5 English Sub"
  function parseDocTitle(docTitle) {
    if (!docTitle) return { title: null, episode: null };

    const cleaned = docTitle
      .replace(/^(Watch|Stream)\s+/i, '')
      .replace(/\s+(HD|1080p|720p|Subbed|Dubbed|Online|Free)\b.*$/i, '');

    const epMatch = cleaned.match(EP_TEXT_RE);
    if (!epMatch) return { title: null, episode: null };

    const episode = toEpisode(epMatch[1] || epMatch[2] || epMatch[3] || epMatch[4]);
    const title = cleaned.substring(0, epMatch.index)
      .replace(/[-–:|]\s*$/, '')
      .trim();

    return { title: title || null, episode };
  }

  // ---------- Video observation (shared by top frame and iframes) ----------

  // Prefer the longest video on the page so small preview/ad players are ignored
  function pickVideo() {
    const videos = [...document.querySelectorAll('video')];
    if (videos.length <= 1) return videos[0] || null;
    return videos.reduce((best, v) => ((v.duration || 0) > (best.duration || 0) ? v : best));
  }

  function watchVideos(onProgress) {
    const attach = () => {
      const video = pickVideo();
      if (!video || video === activeVideo) return;

      if (detachVideo) detachVideo();
      activeVideo = video;

      const handler = (isFinished) => () => {
        const duration = video.duration;
        if (!duration || !isFinite(duration)) return;
        onProgress({
          percentage: isFinished ? 100 : Math.round((video.currentTime / duration) * 100),
          currentTime: isFinished ? duration : video.currentTime,
          duration,
          isFinished
        });
      };

      const onTime = handler(false);
      const onEnd = handler(true);
      video.addEventListener('timeupdate', onTime);
      video.addEventListener('ended', onEnd);
      detachVideo = () => {
        video.removeEventListener('timeupdate', onTime);
        video.removeEventListener('ended', onEnd);
      };
    };

    attach();

    // Debounced: some players mutate the DOM many times per second
    let pending = null;
    const observer = new MutationObserver(() => {
      if (pending) return;
      pending = setTimeout(() => {
        pending = null;
        attach();
      }, 1000);
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
    cleanups.push(() => {
      observer.disconnect();
      clearTimeout(pending);
      if (detachVideo) detachVideo();
    });
  }

  // ---------- Player iframe mode ----------

  function startIframe() {
    let lastSent = 0;
    watchVideos((progress) => {
      const now = Date.now();
      if (!progress.isFinished && now - lastSent < IFRAME_THROTTLE_MS) return;
      lastSent = now;
      send({ type: 'IFRAME_PROGRESS', data: progress }).catch(() => {});
    });
  }

  // ---------- Top frame mode ----------

  function startTopFrame() {
    let currentMeta = null;
    let syncState = 'idle'; // idle | pending | done
    let retryAt = 0;
    let lastStatusSent = 0;

    chrome.storage.local.get('settings').then(({ settings }) => {
      if (settings?.syncThreshold) syncThreshold = settings.syncThreshold;
    }).catch(() => {});

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes.settings?.newValue?.syncThreshold) {
        syncThreshold = changes.settings.newValue.syncThreshold;
      }
      if (Array.isArray(changes.dynamic_site_rules?.newValue)) {
        customRules = changes.dynamic_site_rules.newValue;
      }
      // The user fixed the match in the popup, or changed a setting the plan depends on:
      // plan again
      const s = changes.settings;
      const planSettingChanged = !!s && s.oldValue?.syncShortVersions !== s.newValue?.syncShortVersions;
      if (changes.match_overrides || planSettingChanged) {
        resetPlan();
        if (lastProgress) handleProgress(lastProgress);
      }
    });

    function refreshMeta() {
      const meta = extractAnimeMetadata();
      if (!meta) {
        // Navigated to something that isn't an episode: forget the old one so its
        // progress can't be credited with the new video's playback
        currentMeta = null;
      } else if (!currentMeta || currentMeta.episode !== meta.episode || currentMeta.title !== meta.title) {
        currentMeta = meta;
        syncState = 'idle';
        retryAt = 0;
        resetPlan();
        startEpisode(meta);
      } else if (meta.malId && currentMeta.malId !== meta.malId) {
        // Same episode, but the MAL ID only appeared now: many sites load the episode
        // list (which carries data-mal) after the page. Plan again with the exact entry,
        // but keep the sync state so an episode already synced isn't sent again.
        // (Updated in place: a sync in flight checks it's still the same episode object)
        currentMeta.malId = meta.malId;
        resetPlan();
        if (lastProgress) handleProgress(lastProgress);
      }
      return currentMeta;
    }

    // ----- Sync plan from the background (MAL length/type + ending start) -----
    let plan = null;
    let planState = 'none'; // none | pending | ready | unavailable
    let planKey = '';
    let lastProgress = null;
    let lastProgressAt = 0;

    // ----- Switching episodes without a page load -----
    //
    // Many sites change the episode in place. For a moment after the page shows ep N+1,
    // the old player still reports ep N's position (its ending, or its "ended" event),
    // and that position is near the end: credited to ep N+1 it would sync an episode
    // that was only just started. So after a switch, reports that carry on from where
    // the old video was are ignored, and an episode only syncs after it has actually
    // been played for a little while on this page.
    let trackedEpisode = null; // the episode lastProgress / played belong to
    let played = 0;            // seconds of normal playback seen for it
    let held = false;          // tracking was paused during it: it counts again after MIN_PLAYED_SECONDS more
    onPause.push(() => {
      played = 0;
      held = true;
      retryAt = 0;
    });
    let oldVideo = null;       // { episode, currentTime, duration, at, since }: the previous episode's video

    function startEpisode(meta) {
      if (meta.episode === trackedEpisode) return; // same episode, only the title text changed
      if (lastProgress && trackedEpisode != null) {
        const now = Date.now();
        oldVideo = {
          episode: trackedEpisode,
          currentTime: lastProgress.currentTime,
          duration: lastProgress.duration,
          at: lastProgressAt,
          since: now
        };
      }
      // Back on the episode that video belongs to: it's this episode's own video
      if (oldVideo && oldVideo.episode === meta.episode) oldVideo = null;
      trackedEpisode = meta.episode;
      lastProgress = null;
      played = 0;
      held = false;
    }

    // Does this report come from the previous episode's video, still running?
    function fromOldVideo(progress, now) {
      if (!oldVideo) return false;
      // Old players are gone within seconds; anything still going after this is what the
      // user is watching now
      if (now - oldVideo.since > OLD_VIDEO_GUARD_MS) return false;
      if (Math.abs(progress.duration - oldVideo.duration) > 5) return false;
      // A new video doesn't end seconds after it appeared
      if (progress.isFinished) return true;
      // Carrying on from where the old video was (at up to 2x speed)
      const elapsed = Math.max(0, (now - oldVideo.at) / 1000);
      return progress.currentTime >= oldVideo.currentTime - 2 &&
        progress.currentTime <= oldVideo.currentTime + elapsed * 2 + 5;
    }

    function resetPlan() {
      plan = null;
      planState = 'none';
      planKey = '';
    }

    function requestPlan(meta, duration) {
      // Re-plan if the duration changes a lot (e.g. a pre-roll ad, then the episode)
      const key = `${meta.title}#${meta.episode}#${meta.malId}#${Math.round(duration / 30)}`;
      if (key === planKey) return;
      planKey = key;
      planState = 'pending';
      plan = null;

      send({
        type: 'GET_SYNC_PLAN',
        data: { animeTitle: meta.title, episodeNumber: meta.episode, malId: meta.malId, duration }
      }).then((res) => {
        if (planKey !== key) return;
        if (res?.success && res.plan?.available) {
          plan = res.plan;
          planState = 'ready';
          if (!plan.eligible) console.log(`[AniSync] Not syncing "${meta.title}": ${plan.reason}`);
        } else {
          planState = 'unavailable';
        }
        // Re-evaluate right away (the user may already be past the sync point and paused)
        if (lastProgress) handleProgress(lastProgress);
      }).catch(() => {
        if (planKey !== key) return;
        planState = 'unavailable';
        if (lastProgress) handleProgress(lastProgress);
      });
    }

    function handleProgress(progress) {
      if (orphaned) return;
      const { percentage, currentTime, duration, isFinished } = progress;
      const now = Date.now();
      // A different video (next episode): re-read the page now instead of waiting for the
      // 2.5s refresh, so the new video's progress isn't credited to the old episode.
      // Episodes often have the same length, so a jump back to near the start counts too.
      const sameLength = !!lastProgress && Math.abs(lastProgress.duration - duration) <= 5;
      const videoChanged = !!lastProgress &&
        (!sameLength || (!isFinished && currentTime < lastProgress.currentTime - 30));
      const meta = currentMeta && !videoChanged ? currentMeta : refreshMeta();

      // Leftovers from the previous episode's player: not this episode's progress
      if (oldVideo) {
        if (fromOldVideo(progress, now)) {
          oldVideo.currentTime = currentTime;
          oldVideo.at = now;
          return;
        }
        oldVideo = null;
      }

      // Count normal playback (small forward steps; seeks and "ended" don't count)
      if (lastProgress && Math.abs(lastProgress.duration - duration) <= 5) {
        const step = currentTime - lastProgress.currentTime;
        if (!isFinished && step > 0 && step <= 10) played += step;
      }
      if (paused) played = 0;
      else if (played >= MIN_PLAYED_SECONDS) held = false;
      lastProgress = progress;
      lastProgressAt = now;
      if (!meta) return;

      // A page without an episode number only matters for movie-length videos
      const titleOnly = !meta.episode;
      if (titleOnly && !(duration >= MOVIE_MIN_SECONDS)) return;

      requestPlan(meta, duration);
      const ready = planState === 'ready';

      // MAL-based length check when available, fixed rules if MAL is unreachable,
      // and "not yet" while the plan is still loading
      const eligible = ready
        ? plan.eligible && (plan.lengthChecked || isEpisodeLength(duration))
        : planState === 'unavailable' && !titleOnly && isEpisodeLength(duration);
      const episode = ready && plan.eligible ? plan.episode : meta.episode;

      const showStatus = !titleOnly || (ready && plan.eligible);
      if (showStatus && (isFinished || now - lastStatusSent >= STATUS_THROTTLE_MS)) {
        lastStatusSent = now;
        send({
          type: 'UPDATE_PLAYBACK_STATUS',
          data: {
            animeTitle: meta.title,
            episodeNumber: episode,
            malId: meta.malId,
            // Shown even when the episode is refused, so the popup doesn't claim "not matched"
            malTitle: ready && plan.malTitle ? plan.malTitle : null,
            // The entry that was matched (most sites don't name one): the popup's list status button
            matchedMalId: ready && plan.malId ? plan.malId : null,
            aniList: ready && plan.aniList ? plan.aniList : null, // only AniList has it: { id, title }
            aniListPart: ready && plan.aniListPart ? plan.aniListPart : null, // its second part there: { id, offset }
            reason: ready && !plan.eligible ? plan.reason || null : null,
            shortVersion: ready && plan.eligible ? plan.shortVersion || null : null,
            percentage,
            currentTime,
            duration,
            // Lets the background apply the "moved on to the next episode" rule.
            // null while the plan is loading: "don't know yet", not "not eligible"
            eligible: planState === 'pending' ? null : eligible,
            held: paused || held,
            site: window.location.hostname
          }
        }).catch(() => {});
      }

      if (paused || syncState !== 'idle' || now < retryAt) return;
      if (planState === 'pending') return; // decide once the plan arrives
      if (!eligible) return;
      // Only after this episode has really been played here for a bit
      if (played < MIN_PLAYED_SECONDS) return;

      let due;
      if (ready) {
        // Universal rule: threshold or start of the ending, whichever comes first
        due = isFinished || currentTime >= plan.syncAt;
      } else {
        // Fallback (MAL unreachable): fixed threshold, or the last 90s of the video
        const inOutro = duration - currentTime <= OUTRO_SECONDS && percentage >= OUTRO_MIN_PERCENT;
        due = isFinished || percentage >= syncThreshold || inOutro;
      }
      if (!due) return;

      // Mark pending synchronously so rapid timeupdate events cannot double-send
      syncState = 'pending';
      const syncedMeta = meta;
      const why = ready ? `reached ${plan.endingSource === 'aniskip' ? 'ending (AniSkip)' : 'sync point'} at ${Math.round(currentTime)}s` : `${percentage}%`;
      console.log(`[AniSync] Syncing "${meta.title}" Episode ${episode} (${why})...`);

      send({
        type: 'SYNC_EPISODE',
        data: { animeTitle: meta.title, episodeNumber: episode, malId: meta.malId, duration }
      }).then((res) => {
        if (currentMeta !== syncedMeta) return; // Episode changed meanwhile
        if (res?.success) {
          syncState = 'done';
          console.log('[AniSync] Synced:', res.message || res.anime?.title);
        } else {
          syncState = 'idle';
          retryAt = Date.now() + SYNC_RETRY_MS;
          console.warn('[AniSync] Sync failed:', res?.error);
        }
      }).catch((err) => {
        if (currentMeta !== syncedMeta) return;
        syncState = 'idle';
        retryAt = Date.now() + SYNC_RETRY_MS;
        console.warn('[AniSync] Sync error:', err?.message);
      });
    }

    refreshMeta();
    every(2500, refreshMeta);

    // Progress relayed by the background from this tab's player iframes
    chrome.runtime.onMessage.addListener((message) => {
      if (message?.type === 'FRAME_PROGRESS' && message.data) {
        handleProgress(message.data);
      }
    });

    // Many embedded video players post their own progress to the page, e.g.
    // {"event":"time","time":..,"duration":..} or
    // {"type":"watching-log","currentTime":..,"duration":..}. Reading those works even
    // when our script can't see the video inside the player iframe. Only messages from
    // this page's own iframes are accepted, and they can only advance the episode the
    // page itself shows.
    let lastPlayerMsg = 0;
    window.addEventListener('message', (event) => {
      // Never let a strange message break tracking (Firefox can also throw when a
      // content script reads some page-owned message data)
      try {
        if (event.source === window) return;
        const progress = parsePlayerMessage(event.data);
        if (!progress || !acceptPlayerSource(event.source, progress)) return;
        const now = Date.now();
        if (!progress.isFinished && now - lastPlayerMsg < 1000) return;
        lastPlayerMsg = now;
        handleProgress(progress);
      } catch (_) {}
    });

    console.info(`[AniSync] Tracking active on ${window.location.hostname}`);
    watchVideos(handleProgress);
  }

  // Which iframe is the video player? The first sizeable iframe on this page that reports
  // a real video (>= 60s; ads are shorter) becomes "the player", and from then on only
  // its messages count, as long as it is still on the page. Overlay ads, comment widgets
  // and other frames can't feed or disturb the progress.
  const PLAYER_MIN_WIDTH = 200;
  const PLAYER_MIN_HEIGHT = 120;
  const PLAYER_MIN_DURATION = 60;
  let playerSource = null;

  function acceptPlayerSource(source, progress) {
    if (!source) return false;
    const frames = [...document.querySelectorAll('iframe')];
    const frame = frames.find(f => f.contentWindow === source);
    if (!frame) return false; // not one of this page's own iframes

    if (playerSource && frames.some(f => f.contentWindow === playerSource)) {
      return source === playerSource;
    }
    const sizeable = frame.offsetWidth >= PLAYER_MIN_WIDTH && frame.offsetHeight >= PLAYER_MIN_HEIGHT;
    if (sizeable && progress.duration >= PLAYER_MIN_DURATION) {
      playerSource = source;
      return true;
    }
    return false;
  }

  function parsePlayerMessage(raw) {
    let data = raw;
    if (typeof raw === 'string') {
      if (raw.length > 2000 || raw[0] !== '{') return null;
      try { data = JSON.parse(raw); } catch (_) { return null; }
    }
    if (!data || typeof data !== 'object') return null;

    const event = String(data.event || data.type || '').toLowerCase();
    const isFinished = event === 'complete' || event === 'ended' || event === 'end';
    const currentTime = Number(data.time ?? data.currentTime ?? data.position);
    const duration = Number(data.duration);
    if (!(duration > 0) || !Number.isFinite(duration)) return null;
    if (!isFinished && !(currentTime >= 0 && currentTime <= duration + 5)) return null;

    const time = isFinished ? duration : Math.min(currentTime, duration);
    return {
      percentage: Math.round((time / duration) * 100),
      currentTime: time,
      duration,
      isFinished
    };
  }

  // ---------- Manga reader mode ----------
  //
  // On manga / manhwa readers there is no video. The chapter number comes from the URL
  // or the page title, the title from the page title / heading / URL slug. A chapter
  // counts as read when you scroll to the end of its pages after reading for a while (fast
  // readers: after most of its pages really passed the screen);
  // moving on to the next chapter is handled by the background ("next chapter" rule),
  // which also covers page-by-page readers that have no scrollable end.

  // At least this much active reading before a chapter can count...
  const MIN_READ_SECONDS = 20;
  // ...or this much for fast readers, when most of the chapter really passed the screen
  // (scrolled through, not jumped over) or, page by page, this many pages were turned
  const FAST_READ_SECONDS = 3;
  const FAST_READ_SHARE = 0.5;
  const FAST_READ_PAGES = 8; // (the background has the same number: page loads add up there)
  // What passed the screen is remembered in steps of this many pixels
  const SEEN_STEP_PX = 250;
  // No scroll / key / touch for this long = not reading (tab left open)
  const IDLE_AFTER_MS = 60 * 1000;
  const READING_STATUS_MS = 5000;
  const PLAN_RETRY_MS = 30 * 1000;

  // "/chapter-12", "/chapter/12", "/ch-12.5", "/chap_3", "?chapter=12"
  const CH_URL_RE = /(?:^|[\/\-_.?&=])(?:chapter|chap|ch)[-_\/=.]?(\d{1,4})(?:[.](\d{1,2})|-(\d{1,2})(?=$|[\/?#]))?(?=$|[\/\-_.?&#])/i;
  // "/c12" (short chapter paths used by some readers)
  const CH_SHORT_URL_RE = /\/c(\d{1,4})(?:\.(\d{1,2}))?(?=$|[\/?#])/i;
  // "Chapter 12", "Ch. 12.5", "Chap 3", "Vol.2 Ch.10"
  const CH_TEXT_RE = /\b(?:chapter|chap\.?|ch\.?)\s*#?\s*(\d{1,4})(?:\.(\d{1,2}))?\b/i;
  // Webtoon / manhwa readers often say "Episode 129" instead of "Chapter 129". Only used
  // when the page clearly shows comic pages and no video player (see looksLikeComicPage)
  const EP_WORD_TEXT_RE = /\b(?:episode|ep\.?)\s*#?\s*(\d{1,4})(?:\.(\d{1,2}))?\b/i;
  const EP_WORD_URL_RE = /(?:^|[\/\-_.?&=])(?:episode|ep)[-_\/=.]?(\d{1,4})(?=$|[\/\-_.?&#])/i;
  // "[#004] Title | MANGA Plus" (same comic-page-only rule as "Episode N")
  const HASH_TEXT_RE = /(?:^|[\s\[(])\[?#(\d{1,4})(?:\.(\d{1,2}))?\]?(?=[\s)\]|:\-–]|$)/;
  // Separators between title, chapter and site name in page titles
  const TITLE_SEP_RE = /\s+[-–|•»·]\s+|\s*[|•»·]\s*/;

  // Words around titles that are about the site, not the manga
  const MANGA_NOISE_RE = /\b(?:read(?:ing)?|online|free|english|eng|raw|scans?|manga|manhwa|manhua|webtoon|comics?)\b/gi;
  const SLUG_STOP_WORDS = new Set(['read', 'manga', 'manhwa', 'manhua', 'comic', 'comics', 'series', 'title', 'webtoon', 'chapter', 'chapters', 'reader', 'viewer', 'en', 'v', 'g', 'r']);

  const PART_LABEL_RE = /^(?:season|part|arc|volume|vol|s|v)\.?\s*\d+\b/i;

  function toChapter(intPart, fracPart) {
    const n = parseInt(intPart, 10);
    if (!(n >= 0 && n <= 5000)) return null;
    return fracPart ? Number(`${n}.${fracPart}`) : n;
  }

  function chapterFromUrl() {
    const path = decodeURIComponent(window.location.pathname);
    const m = path.match(CH_URL_RE) || window.location.search.match(CH_URL_RE);
    if (m) return toChapter(m[1], m[2] || m[3]);
    const s = path.match(CH_SHORT_URL_RE);
    if (s) return toChapter(s[1], s[2]);
    return null;
  }

  function cleanMangaTitle(str) {
    return (str || '')
      .replace(/\b(?:vol(?:ume)?\.?\s*\d+)\b/gi, ' ')
      .replace(MANGA_NOISE_RE, ' ')
      .replace(/[\[(【][^\])】]*[\])】]/g, ' ') // "(Official)", "[Scanlator]"
      .replace(/\s+/g, ' ')
      .replace(/^[\s\-–|:#,.·•]+|[\s\-–|:#,.·•]+$/g, '')
      .trim();
  }

  function looksLikeSiteName(segment) {
    const s = segment.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!s) return true;
    const labels = window.location.hostname.toLowerCase().replace(/^www\./, '').split('.');
    // "mangaplus.shueisha.co.jp" -> "shueisha", not "co"
    if (labels.length > 2 && /^(?:co|com|net|org|ne|or|ac|go)$/.test(labels[labels.length - 2])) labels.pop();
    const siteBase = (labels.length > 1 ? labels[labels.length - 2] : labels[0]).replace(/[^a-z0-9]/g, '');
    return (siteBase.length > 2 && (s.includes(siteBase) || siteBase.includes(s))) ||
      /^(?:read)?(?:manga|manhwa|manhua|webtoons?|comics?|scans?)?(?:online|reader|free|english)?$/.test(s) ||
      /^page\d+$/.test(s);
  }

  // "One Piece Chapter 1100 - MangaSite"        -> One Piece
  // "Chapter 1100: The Dawn | One Piece | Site"  -> One Piece
  // "MangaSite - Read One Piece Chapter 1100"    -> One Piece
  function parseMangaText(text, allowEpisode = false) {
    if (!text) return { title: null, chapter: null };
    const m = text.match(CH_TEXT_RE) ||
      (allowEpisode ? (text.match(EP_WORD_TEXT_RE) || text.match(HASH_TEXT_RE)) : null);
    if (!m) return { title: null, chapter: null };
    const chapter = toChapter(m[1], m[2]);

    // Real title candidates: cleaned, without the site name, page numbers ("1 | ...")
    // or volume labels ("Vol. 1"), which clean down to nothing or a bare number
    const segments = (str) => str.split(TITLE_SEP_RE)
      .map(x => x.trim())
      .filter(x => x && !looksLikeSiteName(x))
      .map(cleanMangaTitle)
      .filter(x => x.length > 1 && !/^\d+$/.test(x))
      // "Title - Season 4 Start - Chapter 170": a season / part label isn't the title
      .filter((x, _, all) => !PART_LABEL_RE.test(x) || all.every(y => PART_LABEL_RE.test(y)));
    // Text before "Chapter N": the title is its last real segment
    const before = segments(text.slice(0, m.index));
    let title = before.length ? before[before.length - 1] : '';
    if (!title) {
      // Title after the chapter: skip the chapter's own name (": The Dawn") and the site
      const after = segments(text.slice(m.index + m[0].length).replace(/^\s*:[^-–|•»·]*/, ''));
      title = after.length ? after[0] : '';
    }
    return { title: title.length > 1 ? title : null, chapter };
  }

  // "/manga/one-piece/chapter-1100" -> "one piece" (last resort)
  function titleFromSlug() {
    const parts = decodeURIComponent(window.location.pathname).split('/').filter(Boolean);
    const chIdx = parts.findIndex(p => CH_URL_RE.test('/' + p) || CH_SHORT_URL_RE.test('/' + p));
    const candidates = (chIdx > 0 ? parts.slice(0, chIdx) : parts).reverse();
    for (const raw of candidates) {
      if (/^v(?:ol(?:ume)?)?[-_.]?(?:\d+(?:\.\d+)?|tbd|na)$/i.test(raw)) continue; // "/title/v05/c021/"
      const slug = raw
        .replace(/\.html?$/i, '')
        .replace(/(?:[-_.](?:chapter|chap|ch)[-_.]?\d.*)$/i, '')
        .replace(/[-_.][a-z0-9]{0,4}\d[a-z0-9]*$/i, ''); // trailing ids like "-x1y2" / ".12345"
      const words = slug.split(/[-_+.]+/).filter(Boolean);
      if (words.length === 0 || words.every(w => SLUG_STOP_WORDS.has(w.toLowerCase()) || /^\d+$/.test(w))) continue;
      if (/^[0-9a-f-]{16,}$/i.test(raw)) continue; // UUIDs
      const title = words.join(' ');
      if (title.length > 1) return title;
    }
    return null;
  }

  // Comic pages on screen and no video player: "Episode N" then means a chapter
  function looksLikeComicPage() {
    if (document.readyState === 'loading') return false; // a player may still come
    if (document.querySelector('video')) return false;
    const player = [...document.querySelectorAll('iframe')].some(f => {
      const r = f.getBoundingClientRect();
      return r.width >= 400 && r.height >= 225;
    });
    return !player && readerPages().length >= 3;
  }

  function extractMangaMetadata() {
    // The chapter number the page shows wins over the URL: many readers put internal
    // IDs in the URL (/chapter/9583733), and a short ID would look like a chapter
    const urlChapter = chapterFromUrl();
    let chapter = null;
    let title = null;

    const ogTitle = document.querySelector('meta[property="og:title"]')?.getAttribute('content') || '';
    const texts = [mainHeading(), document.title, ogTitle];
    const scan = (allowEpisode) => {
      for (const text of texts) {
        const parsed = parseMangaText(text, allowEpisode);
        if (parsed.chapter == null) continue;
        if (chapter == null) chapter = parsed.chapter;
        if (!title && parsed.title) title = parsed.title;
        if (title && chapter != null) break;
      }
    };
    scan(false);
    if (chapter == null && urlChapter == null && looksLikeComicPage()) {
      scan(true);
      if (chapter == null) {
        const m = decodeURIComponent(window.location.pathname).match(EP_WORD_URL_RE);
        if (m) chapter = toChapter(m[1]);
      }
    }
    if (chapter == null) chapter = urlChapter;
    if (chapter == null) return null; // not a chapter page (home, series page, search...)
    if (!title) title = titleFromSlug();
    if (!title) return null;

    // A link to the series' MyAnimeList page is exact (only if every link agrees)
    let malId = null;
    const ids = new Set([...document.querySelectorAll('a[href*="myanimelist.net/manga/"]')]
      .map(a => (a.getAttribute('href') || '').match(/myanimelist\.net\/manga\/(\d{1,7})/)?.[1])
      .filter(Boolean));
    if (ids.size === 1) malId = Number([...ids][0]);

    return { title, chapter, malId };
  }

  // The chapter's pages: big images / canvases in the reader (elements, in page order)
  function readerPageElements() {
    const minWidth = Math.min(300, window.innerWidth * 0.4);
    const els = [...document.querySelectorAll('img, canvas')].filter(el => {
      const r = el.getBoundingClientRect();
      return r.width >= minWidth && r.height >= 150;
    });
    // A big picture in the comments isn't a page
    return els.filter(el => {
      const comments = el.closest('[class*="comment" i], [id*="comment" i], #disqus_thread');
      return !comments || comments.contains(els[0]);
    });
  }

  function readerPages() {
    return readerPageElements().map(el => el.getBoundingClientRect());
  }

  function commonAncestor(a, b) {
    const seen = new Set();
    for (let n = a; n; n = n.parentElement) seen.add(n);
    for (let n = b; n; n = n.parentElement) if (seen.has(n)) return n;
    return null;
  }

  // Where the pages end inside the element holding them. Some readers put the
  // comments in there too: the last page was then only "92%". What comes after the pages is
  // left out if it is small or clearly something else (text, links, a form); empty room stays,
  // because it can be for pages that haven't loaded yet
  function pagesBottom(container, lastPage) {
    let last = lastPage;
    while (last.parentElement !== container) last = last.parentElement;
    const classes = (el) => (el.getAttribute('class') || '').split(/\s+/).filter(Boolean);
    const lastClasses = classes(last);
    const likePage = (el) => el.tagName === last.tagName &&
      (lastClasses.length ? classes(el).some(c => lastClasses.includes(c)) : !classes(el).length);
    const otherContent = (el) => !!el.querySelector('a[href], textarea, form, iframe') || el.textContent.trim().length >= 40;
    let end = container.lastElementChild;
    while (end && end !== last && !likePage(end) && (end.getBoundingClientRect().height < 150 || otherContent(end))) {
      end = end.previousElementSibling;
    }
    return (end || last).getBoundingClientRect().bottom;
  }

  // How far through the chapter the bottom of the screen is (0-100). Measured against
  // the element holding all the pages: readers that load pages while you scroll keep
  // room for the pages that haven't loaded yet, so this stays accurate (measuring only
  // the loaded images said 94% at the middle of a chapter).
  function readingProgress() {
    const els = readerPageElements();
    const viewBottom = window.innerHeight;
    if (els.length >= 2) {
      const container = commonAncestor(els[0], els[els.length - 1]);
      let top, bottom, full; // full: with everything else in the pages' element
      if (container && container !== document.body && container !== document.documentElement) {
        const r = container.getBoundingClientRect();
        top = r.top;
        bottom = Math.min(r.bottom, pagesBottom(container, els[els.length - 1]));
        full = r.height;
      } else {
        const rects = els.map(el => el.getBoundingClientRect());
        top = Math.min(...rects.map(r => r.top));
        bottom = Math.max(...rects.map(r => r.bottom));
        full = bottom - top;
      }
      const span = bottom - top;
      if (span > 0) {
        // area: what top / span were measured on (another area = start measuring again)
        const wrapped = container && container !== document.body && container !== document.documentElement;
        return { pages: els.length, pct: Math.max(0, Math.min(100, ((viewBottom - top) / span) * 100)), top, span, full, els, area: wrapped ? container : els[0] };
      }
    }
    const doc = document.documentElement;
    const max = Math.max(1, doc.scrollHeight - window.innerHeight);
    return { pages: els.length, pct: Math.max(0, Math.min(100, (window.scrollY / max) * 100)), els };
  }

  // Pages of this chapter that are still loading: the end on screen isn't the real end yet
  function pagesStillLoading({ els, area }) {
    const last = els[els.length - 1];
    const wrapped = area && area !== els[0];
    return [...(wrapped ? area : document).querySelectorAll('img')].some(img => {
      // A page that already has its full size on screen can't push the end down any more
      if (els.includes(img)) return false;
      // Not loaded, or waiting for a lazy loader (tracking pixels and broken images aren't)
      const waiting = !img.complete ||
        (img.naturalWidth <= 1 && ['data-src', 'data-lazy-src', 'data-original', 'data-url'].some(a => img.getAttribute(a)));
      return waiting &&
        (wrapped || img.parentElement === last.parentElement || (!!img.className && img.className === last.className));
    });
  }

  function startMangaReader() {
    let meta = null;
    let plan = null;
    let planState = 'none'; // none | pending | ready | unavailable
    let syncState = 'idle'; // idle | pending | done
    let retryAt = 0;
    let activeSeconds = 0;
    let maxProgress = 0;
    let scrolled = 0;
    // Last scroll position per scrolling element: some readers scroll the page, others
    // a box inside it (e.g. <main class="rpage-main">), and the page then never moves
    let scrollPositions = new WeakMap();
    let lastActivity = Date.now();
    let lastStatusSent = 0;
    let planAskedAt = 0;
    let lastTick = Date.now();
    let lastSample = 0;
    let lastScroll = 0;
    let lastPress = 0;
    let lastWheel = 0;
    let passedBefore = false; // most of this chapter passed the screen before the page was rebuilt
    // The parts of the chapter that were on screen (pixels from the top of the pages)
    let seen = newSeen();
    // Page-by-page readers: the pages shown so far
    let shownPages = new Set();
    // One visit to one chapter. Readers that load a new web page for every comic page make
    // many visits to the same chapter; the background adds them up
    let visit = newVisit();
    let metaPage = '';

    // While tracking is paused: what was read so far doesn't count, only what comes after this place
    function startOver() {
      activeSeconds = 0;
      scrolled = 0;
      passedBefore = false;
      shownPages = new Set();
      seen = Object.assign(newSeen(seen.area), { start: Math.max(0, seen.from || 0) });
      retryAt = 0;
    }
    onPause.push(startOver);

    function newVisit() {
      return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    }

    function newSeen(area = null) {
      return { area, steps: new Set(), start: 0, from: null, bottom: 0, endAt: 0, span: 0, full: 0, spanAt: 0, page: null, pageSrc: '' };
    }

    // Looks at what is on screen now. Called while scrolling too, so nothing a fast
    // reader passes between two seconds is missed.
    function sample() {
      const now = Date.now();
      lastSample = now;
      const p = readingProgress();
      maxProgress = Math.max(maxProgress, Math.round(p.pct));
      if (p.els.length > 0 && p.els.length <= 2) {
        for (const el of p.els) if (el.currentSrc || el.src) shownPages.add(el.currentSrc || el.src);
      }
      if (!(p.span > 0)) return p;

      if (seen.area !== p.area || p.full < seen.full * 0.9) remeasure(p);
      seen.full = p.full;
      if (p.span !== seen.span) seen.spanAt = now;
      seen.span = p.span;
      const height = window.innerHeight;
      const from = -p.top;
      // Between two looks the reader passed everything in between, unless it was a jump (End
      // key, a link). Scrolling by wheel or finger never jumps: a heavy page freezes for a
      // moment and then moves many screens at once
      const byHand = now - lastWheel < 2000;
      const jumped = seen.from == null || (!byHand && Math.abs(from - seen.from) > height * 6);
      const top = Math.max(0, jumped ? from : Math.min(from, seen.from));
      const bottom = Math.min(p.span, (jumped ? from : Math.max(from, seen.from)) + height);
      for (let step = Math.floor(top / SEEN_STEP_PX); step * SEEN_STEP_PX < bottom; step++) seen.steps.add(step);
      seen.from = from;
      seen.bottom = Math.max(seen.bottom, from + height);
      // When the end came on screen (again: the chapter may have grown since)
      if (seen.bottom < seen.span * 0.95) seen.endAt = 0;
      else if (!seen.endAt) seen.endAt = now;
      seen.page = p.els.find(el => el.getBoundingClientRect().bottom > 0) || null;
      seen.pageSrc = seen.page?.src || '';
      return p;
    }

    // The pages now sit in another element, or some were taken away (readers rebuild the page
    // near the end of a chapter): keep what was seen
    function remeasure(p) {
      const old = seen;
      if (old.endAt && passedMost()) passedBefore = true;
      seen = newSeen(p.area);
      if (!old.area?.isConnected || old.area === p.area) return;
      const shared = commonAncestor(old.area, p.area);
      if (shared !== old.area && shared !== p.area) return;
      const shift = old.area.getBoundingClientRect().top - p.top;
      for (const step of old.steps) seen.steps.add(Math.round(step + shift / SEEN_STEP_PX));
      seen.start = Math.max(0, old.start + shift);
      seen.from = old.from + shift;
      seen.bottom = old.bottom + shift;
    }

    // Did most of the chapter (up to `end`) really pass the screen?
    function passedMost(end = seen.span) {
      const first = Math.floor(seen.start / SEEN_STEP_PX);
      const count = Math.ceil(end / SEEN_STEP_PX) - first;
      if (count <= 0 || end - seen.start < window.innerHeight) return false;
      let passed = 0;
      for (const step of seen.steps) if (step >= first && step < first + count) passed++;
      return passed / count >= FAST_READ_SHARE;
    }

    function readFast() {
      return activeSeconds >= FAST_READ_SECONDS && (passedMost() || passedBefore || shownPages.size >= FAST_READ_PAGES);
    }

    // Endless readers put the next chapter under this one: the chapter number then changes
    // by scrolling (no click or key), with the same page still on screen
    function scrolledIntoNext() {
      const now = Date.now();
      return now - lastScroll < 1500 && now - lastPress > 5000 &&
        !!seen.page?.isConnected && (seen.page.src || '') === seen.pageSrc;
    }

    // Real time since the last look: a busy page can hold the timer up
    function countTime() {
      const now = Date.now();
      const visible = document.visibilityState === 'visible';
      if (visible && now - lastActivity < IDLE_AFTER_MS) activeSeconds += Math.min(3, (now - lastTick) / 1000);
      lastTick = now;
    }

    for (const ev of ['click', 'keydown']) {
      window.addEventListener(ev, () => { lastPress = Date.now(); lastWheel = 0; }, { passive: true, capture: true });
    }
    for (const ev of ['wheel', 'touchmove']) {
      window.addEventListener(ev, () => { lastWheel = Date.now(); }, { passive: true, capture: true });
    }

    const markActive = () => { lastActivity = Date.now(); };
    for (const ev of ['keydown', 'pointerdown', 'wheel', 'touchmove', 'mousemove']) {
      window.addEventListener(ev, markActive, { passive: true, capture: true });
    }
    window.addEventListener('scroll', (event) => {
      markActive();
      const el = event.target instanceof Element ? event.target : document.scrollingElement;
      if (!el) return;
      const y = el.scrollTop;
      const prev = scrollPositions.has(el) ? scrollPositions.get(el) : y;
      scrolled += Math.abs(y - prev);
      scrollPositions.set(el, y);
      lastScroll = Date.now();
      if (meta && lastScroll - lastSample >= 100) sample();
    }, { passive: true, capture: true });

    // Leaving the page (usually for the next chapter): hand over the last seconds, or the
    // background would judge this chapter by a report that is up to 5 s old
    const leave = () => {
      if (!meta) return;
      if (Date.now() - lastTick < 5000 && Date.now() - lastActivity < IDLE_AFTER_MS) {
        activeSeconds += (Date.now() - lastTick) / 1000;
        lastTick = Date.now();
      }
      sendStatus(true);
    };
    window.addEventListener('pagehide', leave);

    function requestPlan() {
      const forMeta = meta;
      planState = 'pending';
      planAskedAt = Date.now();
      plan = null;
      send({
        type: 'GET_MANGA_PLAN',
        data: { mangaTitle: forMeta.title, chapterNumber: forMeta.chapter, malId: forMeta.malId }
      }).then((res) => {
        if (meta !== forMeta) return;
        if (res?.success && res.plan?.available) {
          plan = res.plan;
          planState = 'ready';
          if (!plan.eligible) console.log(`[AniSync] Not syncing "${forMeta.title}" chapter ${forMeta.chapter}: ${plan.reason}`);
        } else {
          planState = 'unavailable';
          console.log(`[AniSync] Could not look up "${forMeta.title}" yet, trying again soon: ${res?.plan?.reason || res?.error || 'no answer'}`);
        }
        sendStatus(true);
      }).catch(() => {
        if (meta === forMeta) planState = 'unavailable';
      });
    }

    function refresh() {
      const next = extractMangaMetadata();
      if (!next) {
        if (meta) sendStatus(true);
        meta = null;
        return;
      }
      const page = window.location.pathname + window.location.search;
      if (meta && meta.chapter === next.chapter && meta.title !== next.title && page === metaPage) {
        // Same chapter, better title (the heading loaded later): what was read still counts
        meta = next;
        syncState = 'idle';
        requestPlan();
        return;
      }
      if (!meta || meta.title !== next.title || meta.chapter !== next.chapter) {
        // The chapter being left gets a last report, before the new one's first
        const endless = !!meta && meta.title === next.title && scrolledIntoNext();
        if (meta) sendStatus(true, endless && activeSeconds >= FAST_READ_SECONDS && passedMost(seen.from));
        if (endless) seen.start = Math.max(0, seen.from);
        else seen = newSeen();
        passedBefore = false;
        shownPages = new Set();
        metaPage = page;
        visit = newVisit();
        meta = next;
        syncState = 'idle';
        retryAt = 0;
        activeSeconds = 0;
        maxProgress = 0;
        scrolled = 0;
        scrollPositions = new WeakMap();
        console.info(`[AniSync] Reading "${meta.title}" chapter ${meta.chapter}`);
        requestPlan();
        sendStatus(true);
      }
    }

    function sendStatus(force = false, readThrough = readFast()) {
      if (!meta) return;
      const now = Date.now();
      if (!force && now - lastStatusSent < READING_STATUS_MS) return;
      lastStatusSent = now;
      send({
        type: 'UPDATE_READING_STATUS',
        data: {
          mangaTitle: meta.title,
          chapterNumber: meta.chapter,
          // Once looked up, only the found entry counts (the page's own link can be wrong)
          malId: planState === 'ready' ? plan.malId || null : meta.malId,
          malTitle: plan?.malTitle || null,
          aniList: plan?.aniList || null,
          reason: planState === 'ready' && !plan.eligible ? plan.reason || null : null,
          progress: maxProgress,
          activeSeconds,
          readThrough: readThrough && !paused,
          visit,
          pagesShown: shownPages.size,
          // null = not known (yet): the background checks it itself when it matters
          eligible: planState === 'ready' ? !!plan.eligible : null,
          site: window.location.hostname
        }
      }).catch(() => {});
    }

    function maybeSync(progress) {
      if (paused || syncState !== 'idle' || Date.now() < retryAt) return;
      if (planState !== 'ready' || !plan.eligible) return;
      // Reached the end of a scrolling chapter after actually reading it
      // (a few very long images are a chapter too)
      if ((progress.pages < 3 && !(progress.pages > 0 && progress.span >= window.innerHeight * 3))) return;
      // (a page that froze reports one big scroll at most, so what was seen counts too)
      if (scrolled < window.innerHeight && seen.steps.size * SEEN_STEP_PX < window.innerHeight * 2) return;
      const slowRead = progress.pct >= 95 && activeSeconds >= MIN_READ_SECONDS;
      // A fast reader may be back at the top already. The end must be the real one: pages
      // that load while scrolling can leave a short chapter on screen for a moment
      const atEndFor = seen.endAt ? Date.now() - Math.max(seen.endAt, seen.spanAt) : 0;
      const fastRead = () => seen.endAt > 0 && readFast() && Date.now() - seen.spanAt >= 1500 &&
        // Images that never load must not hold it up: 5 s at the end and nothing grew = this is it
        (atEndFor >= 5000 || !pagesStillLoading(progress));
      if (!slowRead && !fastRead()) return;

      syncState = 'pending';
      const syncedMeta = meta;
      console.log(`[AniSync] Syncing "${meta.title}" chapter ${meta.chapter} (reached the end)...`);
      send({
        type: 'SYNC_CHAPTER',
        data: { mangaTitle: meta.title, chapterNumber: meta.chapter, malId: plan.malId || meta.malId }
      }).then((res) => {
        if (meta !== syncedMeta) return;
        if (res?.success) {
          syncState = 'done';
          console.log('[AniSync] Synced with MyAnimeList:', res.message || res.manga?.title);
        } else {
          syncState = 'idle';
          retryAt = Date.now() + SYNC_RETRY_MS;
          console.warn('[AniSync] Chapter sync failed:', res?.error);
        }
      }).catch((err) => {
        if (meta !== syncedMeta) return;
        syncState = 'idle';
        retryAt = Date.now() + SYNC_RETRY_MS;
        console.warn('[AniSync] Chapter sync error:', err?.message);
      });
    }

    // Once a second: count active reading time, track progress, maybe sync
    every(1000, () => {
      countTime();
      refresh();
      if (!meta) return;
      // The lookup failed (MyAnimeList or the background didn't answer): ask again
      if (planState === 'unavailable' && Date.now() - planAskedAt > PLAN_RETRY_MS) requestPlan();
      const progress = sample();
      if (paused) startOver();
      sendStatus();
      maybeSync(progress);
    }, 1000);

    // A hand-made match or the manga setting changed, or AniList was (dis)connected: ask again
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !meta) return;
      if (changes.match_overrides || changes.settings || changes.anilist_auth) requestPlan();
    });

    refresh();
    console.info(`[AniSync] Manga tracking active on ${window.location.hostname}`);
  }

  // ---------- Boot ----------

  // This script starts with the page (document_start), because ads can keep a page "loading"
  // for longer than a fast reader stays. Videos still wait for the finished page.
  function whenLoaded(fn) {
    if (document.readyState !== 'loading') fn();
    else document.addEventListener('DOMContentLoaded', () => { if (!orphaned) fn(); }, { once: true });
  }
  function whenBody(fn) {
    if (document.body || document.readyState !== 'loading') { fn(); return; }
    const id = every(200, () => {
      if (!document.body) return;
      clearInterval(id);
      fn();
    });
  }

  if (isTopFrame) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes.settings) setPaused(changes.settings.newValue?.paused === true);
    });
    // Sites the user enabled themselves live in sync storage (follows their browser account)
    const userSitesPromise = chrome.storage.sync
      ? chrome.storage.sync.get('user_sites').then(r => r.user_sites).catch(() => [])
      : Promise.resolve([]);

    Promise.all([
      chrome.storage.local.get(['supported_domains', 'supported_manga_domains', 'dynamic_site_rules', 'settings']),
      userSitesPromise
    ]).then(([{ supported_domains, supported_manga_domains, dynamic_site_rules, settings }, user_sites]) => {
      if (Array.isArray(dynamic_site_rules)) customRules = dynamic_site_rules;
      setPaused(settings?.paused === true);
      const host = window.location.hostname;
      // Sites the user enabled get both modes: each only acts on its own kind of page
      // (a video for anime, a chapter number for manga)
      const userDomains = Array.isArray(user_sites) ? user_sites.map(s => s?.domain).filter(Boolean) : [];
      const animeDomains = [...(Array.isArray(supported_domains) ? supported_domains : []), ...userDomains];
      const mangaDomains = [...(Array.isArray(supported_manga_domains) ? supported_manga_domains : []), ...userDomains];

      if (isSupportedHost(host, animeDomains)) whenLoaded(startTopFrame);
      if (settings?.trackManga !== false && isSupportedHost(host, mangaDomains)) whenBody(startMangaReader);
    }).catch(() => {});
  } else {
    send({ type: 'FRAME_HELLO' }).then((res) => {
      if (res?.active) whenLoaded(startIframe);
    }).catch(() => {});
  }
})();
