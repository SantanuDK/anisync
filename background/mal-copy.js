// AniSync - Copying AniList titles to MyAnimeList
//
// For people who used AniList first. MyAnimeList stays the main list, so this only ever ADDS titles
// it doesn't have: one that is on the list, whatever its status or count, is left alone. (The other
// way, and everything that happens afterwards: anilist-client.js.)
//
// Only when the user asks for it (popup → Settings), and in two steps, because hundreds of titles on
// the main list can't be taken back at once: first it counts what is missing ("ready"), then the
// user says yes. Titles go by MAL ID. One that AniList has without it is searched for (findOnMal) before
// it is named as not there: MyAnimeList can have it under another name.
//
// Its state is in storage (MAL_COPY_KEY), for the popup and to go on after a break:
//   { state, userId, startedAt, comparedAt, total, next, done, perMinute, problem, notThere, failed, ... }
//   comparing                 looking for what is missing, then
//   looking                   searching for the ones without a MAL ID: `looked` of `look`, found = their
//                             MAL IDs. Then comparing once more, and
//   ready                     total = how many titles, waiting for the user's yes
//   copying                   at work: title `next` of `total`; problem = why it is waiting
//   done, stopped, failed     done = titles added, notThere = titles MyAnimeList doesn't have

const MAL_COPY_KEY = 'mal_copy';
const MAL_COPY_ITEMS_KEY = 'mal_copy_items'; // the titles it goes through
const MAL_COPY_LOOK_KEY = 'mal_copy_look';   // the ones it searches for first
const MAL_COPY_ALARM = 'MAL_COPY';           // goes on if the browser stopped the background
const MAL_COPY_RUNNING = ['comparing', 'looking', 'copying'];
const MAL_COPY_FRESH_MS = 5 * 60 * 1000;     // longer ago: compare again, AniList may have changed
const MAL_COPY_REQUEST_MS = 1000;            // MAL doesn't publish its limit: one request a second
const MAL_COPY_ANILIST_REQUESTS = 3;         // AniList allows fewer: one request there counts as this many

// retry: worth trying again later. notFound: MyAnimeList doesn't have this title. stop: no use in going
// on with the next title either. None of them: MyAnimeList refused just this one
class MalCopyError extends Error {
  constructor(message, { retry = false, notFound = false, stop = false } = {}) {
    super(message);
    Object.assign(this, { retry, notFound, stop });
  }
}

class MalCopy {
  constructor() {
    this._queue = Promise.resolve();
    this._running = false;
    this._title = null; // the title being added right now (a promise)
    this._others = 0;   // other changes of the list going on right now
  }

  async _get(key) {
    return (await chrome.storage.local.get(key))[key] || null;
  }

  _enqueue(work) {
    const run = this._queue.then(work);
    this._queue = run.catch(() => {});
    return run;
  }

  // Adding a title means: look whether it is on the list, then save it. An episode or a popup change in
  // between would be overwritten, so those wait for the one title, and the copy waits for them.
  async others(work) {
    const done = await this.hold();
    try {
      return await work();
    } finally {
      done();
    }
  }

  // The same in two halves: call what it returns when the change is over
  async hold() {
    while (this._title) await this._title;
    this._others++;
    return () => { this._others--; };
  }

  // ---------- Buttons ----------

  // step: 'check' = count what is missing, 'copy' = add it (also: go on after Stop or an error)
  async start(step) {
    const { connected, user } = await aniListClient.getStatus();
    if (!connected) throw new Error('Connect AniList first.');
    if (!(await malClient.getValidAccessToken())) throw new Error('Log in to MyAnimeList first.');
    if (ANILIST_COPY_RUNNING.includes((await this._get(ANILIST_COPY_KEY))?.state)) {
      throw new Error('Wait until the copy to AniList is finished.');
    }
    await this._enqueue(async () => {
      const copy = await this._get(MAL_COPY_KEY);
      if (MAL_COPY_RUNNING.includes(copy?.state)) return;
      const goOn = step === 'copy' && copy?.total > 0 && ['ready', 'stopped', 'failed'].includes(copy.state);
      await chrome.storage.local.set({ [MAL_COPY_KEY]: goOn
        ? { ...copy, state: 'copying', problem: null, error: null, tries: 0, refused: 0 }
        : { state: 'comparing', userId: user?.id, startedAt: Date.now(), total: 0, next: 0, done: 0, notThere: [], failed: [] } });
    });
    this.run();
  }

  // Before anything was added there is nothing to go on with: like never pressed
  stop() {
    return this._enqueue(async () => {
      const copy = await this._get(MAL_COPY_KEY);
      if (copy?.state === 'copying') await chrome.storage.local.set({ [MAL_COPY_KEY]: { ...copy, state: 'stopped', problem: null, finishedAt: Date.now() } });
      else if (['comparing', 'looking', 'ready'].includes(copy?.state)) await this._clear();
    });
  }

  _clear() {
    return chrome.storage.local.remove([MAL_COPY_KEY, MAL_COPY_ITEMS_KEY, MAL_COPY_LOOK_KEY]);
  }

  // One of the accounts was disconnected: at once, not after the title being added (_set)
  forget() {
    return this._clear();
  }

  // ---------- Working through the list ----------

  // Until it is done, stopped or waiting for the user. Called again by its alarm and when the browser
  // starts, and then goes on where it was. While it waits for a site to be reachable again, a call
  // makes it try right away.
  async run() {
    this._again = true;
    this._wake?.();
    if (this._running) return;
    this._running = true;
    try {
      for (;;) {
        this._again = false;
        const began = Date.now();
        const pause = await this._enqueue(() => this._step());
        if (pause == null) {
          if (this._again) continue; // stopped and started again meanwhile
          break;
        }
        // Also keeps the background awake
        chrome.alarms.create(MAL_COPY_ALARM, { delayInMinutes: Math.max(1, pause / 60000) });
        if (this._again) continue;
        await new Promise((resolve) => {
          this._wake = resolve;
          setTimeout(resolve, Math.max(0, pause - (Date.now() - began)));
        });
      }
    } catch (err) {
      console.warn('[AniSync] Copying to MyAnimeList stopped:', err.message);
    } finally {
      this._running = false;
    }
  }

  // The user opened the popup: don't let them look at "trying again soon"
  async look() {
    if ((await this._get(MAL_COPY_KEY))?.problem) this.run();
  }

  // 15 s, 30 s, 1 min ... up to 5 min while a site can't be reached
  _pause(requests, tries = 0) {
    return tries ? Math.min(15000 * 2 ** (tries - 1), 5 * 60 * 1000) : requests * MAL_COPY_REQUEST_MS;
  }

  // Not if it was forgotten in the meantime
  async _set(copy, change) {
    const mine = (await this._get(MAL_COPY_KEY))?.startedAt === copy.startedAt;
    if (mine) await chrome.storage.local.set({ [MAL_COPY_KEY]: { ...copy, ...change } });
    if (!mine || change.state === 'done') await chrome.storage.local.remove([MAL_COPY_ITEMS_KEY, MAL_COPY_LOOK_KEY]);
    return mine;
  }

  // One step: compare the lists, search for one title, or add one. Returns the pause before the next one,
  // null = nothing to do (now)
  async _step() {
    const copy = await this._get(MAL_COPY_KEY);
    if (!MAL_COPY_RUNNING.includes(copy?.state)) return null;
    try {
      const compare = copy.state === 'comparing' || !(Date.now() - copy.comparedAt < MAL_COPY_FRESH_MS);
      const { requests = 1, ...change } = copy.state === 'looking' ? await this._look(copy)
        : compare ? await this._compare(copy) : await this._next(copy);
      if (!(await this._set(copy, { ...change, problem: null, tries: 0 }))) return null;
      const now = { ...copy, ...change };
      if (MAL_COPY_RUNNING.includes(now.state)) return this._pause(requests);
      if (now.state === 'done' && now.done > 0) {
        await showNotification('AniSync', `Done: ${now.done} title${now.done === 1 ? '' : 's'} added to MyAnimeList.`);
      }
      return null;
    } catch (err) {
      console.warn('[AniSync] Copying to MyAnimeList:', err.message);
      if (!err.retry) {
        await this._set(copy, { state: 'failed', problem: null, error: err.message, finishedAt: Date.now() });
        return null;
      }
      const tries = (copy.tries || 0) + 1;
      return await this._set(copy, { problem: err.message, tries }) ? this._pause(1, tries) : null;
    }
  }

  // Removed in AniSync, but AniList still had it (it couldn't be reached): don't bring it back.
  // One the user has changed on AniList since then is wanted again.
  _wasRemoved(removed, kind, id, changedAt) {
    const entry = removed[`${kind}:${id}`];
    return !!entry && !(changedAt > entry.removedAt);
  }

  // AniList couldn't be asked. Its login ended: the user has to do something about it, no use in trying again
  _fromAniList(err) {
    const retry = err.retry && !/connect anilist/i.test(err.message);
    return new MalCopyError(err.message, { retry, stop: !retry });
  }

  // One title that AniList has without a MAL ID: does MyAnimeList have it after all? (One per step, because
  // it takes up to four requests)
  async _look(copy) {
    const { kind, id, ...there } = (await this._get(MAL_COPY_LOOK_KEY) || [])[copy.looked] || {};
    if (!id) return { state: 'comparing', requests: 0 }; // that was the last one
    const [mal, al] = [malClient.asked, aniListClient._asked];
    const where = await this._findTitle(kind, { id, ...there });
    return {
      looked: copy.looked + 1, found: { ...copy.found, [`${kind}:al${id}`]: where },
      requests: malClient.asked - mal + MAL_COPY_ANILIST_REQUESTS * (aniListClient._asked - al)
    };
  }

  // { id } on MyAnimeList, null = it isn't there. With offset: it is the second part of that entry, whose
  // episodes are counted on from there ("The Final Chapters": 1 + 1 on AniList, 2 on MyAnimeList)
  async _findTitle(kind, there) {
    try {
      const parts = kind === 'anime' && there.total > 0 ? await aniListClient.parts(there.id) : { before: [] };
      for (const before of parts.before.filter(p => p.malId)) {
        malClient.asked++;
        const whole = await malHas('anime', before.malId);
        if (whole?.num_episodes === before.total + there.total) return { id: before.malId, offset: before.total };
      }
      const id = await findOnMal(kind, there);
      if (!id) return null;
      await aniListClient.link(kind, id, there.id); // from now on AniSync knows that they are the same
      return { id };
    } catch (err) {
      if (err instanceof AniListError) {
        if (err.notFound) return null;
        throw this._fromAniList(err);
      }
      if (/authenticated/i.test(err.message)) throw new MalCopyError('Log in to MyAnimeList first', { stop: true });
      const status = Number(/\b(\d{3})$/.exec(err.message)?.[1]) || 0;
      if (status === 401) throw new MalCopyError('MyAnimeList no longer accepts this login. Log in again', { stop: true });
      if (status && status !== 403 && status !== 429 && status < 500) return null; // it can't search for this one
      throw new MalCopyError(status ? `MyAnimeList is busy right now (${status})`
        : /MyAnimeList/.test(err.message) ? err.message : 'Could not reach MyAnimeList', { retry: true });
    }
  }

  // What AniList has and MyAnimeList doesn't. Titles that had their turn aren't tried twice
  async _compare(copy) {
    const over = (await this._get(MAL_COPY_ITEMS_KEY) || []).slice(0, copy.next);
    const had = new Set(over.map(i => `${i.kind}:${i.id}`));
    const removed = await getRemovedEntries();
    const waiting = await this._get(ANILIST_PENDING_KEY) || {};
    aniListClient._lists = {}; // what both sites have right now
    malClient._statuses = {};

    const missing = [];
    const notThere = [];
    const unknown = []; // no MAL ID, and not searched for yet
    for (const kind of ['anime', 'manga']) {
      const theirs = await aniListClient.getList(kind).catch((err) => { throw this._fromAniList(err); });
      const mine = await malClient.getListStatuses(kind).catch((err) => {
        const login = /authenticated/i.test(err.message);
        throw new MalCopyError(login ? 'Log in to MyAnimeList first' : err.message, { retry: !login });
      });
      const withId = new Set(theirs.map(e => e.malId));
      for (const e of theirs) {
        const own = `${kind}:al${e.id}`;
        const { id, offset = 0 } = (e.malId ? { id: e.malId } : copy.found?.[own]) || {};
        if (!id) {
          if (waiting[own]?.job?.type === 'remove') continue;
          if (copy.found?.[own] === null) notThere.push(e.title);
          else unknown.push({ kind, id: e.id, total: e.total, ...e.about });
          continue;
        }
        const key = `${kind}:${id}`;
        if (offset && withId.has(id)) continue; // (goes along with the first part, see _add)
        if (mine.has(id) || had.has(key) || waiting[key]?.job?.type === 'remove' || this._wasRemoved(removed, kind, id, e.updatedAt)) continue;
        had.add(key);
        const again = e.entry.status === 'REPEATING'; // on MyAnimeList: Completed, with "rewatching" ticked
        missing.push({
          kind, id, al: e.id, own: e.total && offset + e.total, title: e.title,
          status: again ? 'completed' : e.status, again, n: e.progress && offset + e.progress,
          score: Math.min(10, Math.round(e.score)), repeats: e.entry.repeat,
          start: this._date(e.entry.startedAt), finish: this._date(e.entry.completedAt), changedAt: e.updatedAt
        });
      }
    }
    // (put on AniList while titles are being added already: the next time)
    if (unknown.length && copy.state === 'comparing') {
      await chrome.storage.local.set({ [MAL_COPY_LOOK_KEY]: unknown });
      return { state: 'looking', look: unknown.length, looked: 0 };
    }
    // The last one changed goes last, so it is on top of My List again
    missing.sort((a, b) => a.changedAt - b.changedAt);
    const items = [...over, ...missing];
    const gone = copy.gone || []; // titles MyAnimeList turned out not to have
    const change = { comparedAt: Date.now(), total: items.length, next: over.length, notThere: [...notThere, ...gone] };
    if (!missing.length) return { ...change, state: 'done', finishedAt: Date.now() };
    await chrome.storage.local.set({ [MAL_COPY_ITEMS_KEY]: items });
    const requests = missing.reduce((sum, i) => sum + (i.start || i.finish ? 3 : 2), 0);
    return { ...change, state: copy.state === 'comparing' ? 'ready' : 'copying', perMinute: Math.round(60000 * missing.length / this._pause(requests)) || 1 };
  }

  // AniList's { year, month, day } → "2026-12-27". Only whole dates
  _date(d) {
    return d?.year && d.month && d.day ? `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}` : null;
  }

  async _next(copy) {
    const items = await this._get(MAL_COPY_ITEMS_KEY) || [];
    const item = items[copy.next];
    const next = copy.next + 1;
    if (!item) return copy.next < copy.total ? { comparedAt: 0, next: 0, requests: 0 } : { state: 'done', finishedAt: Date.now() };
    if (this._others) return { requests: 0.3 }; // (nothing may be awaited between this and _title)
    try {
      const adding = this._add(item, items);
      this._title = adding.catch(() => {});
      const { added, requests } = await adding.finally(() => { this._title = null; });
      return { next, requests, done: copy.done + (added ? 1 : 0), refused: 0 };
    } catch (err) {
      if (err.retry || err.stop) throw err;
      if (err.notFound) return { next, notThere: [...copy.notThere, item.title], gone: [...(copy.gone || []), item.title] };
      // One odd title is left out; several in a row means that MyAnimeList takes none of them
      const refused = (copy.refused || 0) + 1;
      if (refused >= 5) throw err;
      return { next, refused, failed: [...copy.failed, item.title] };
    }
  }

  // AniList has two parts where MyAnimeList has one entry, and the first one is finished: what the user has
  // seen of the second. null = it isn't like that
  async _secondPart(item, total) {
    const { after } = await aniListClient.parts(item.al).catch((err) => {
      if (err.notFound) return { after: [] };
      throw this._fromAniList(err);
    });
    const part = after.find(p => !p.malId && item.own + p.total === total);
    if (!part) return null;
    const { status, progress = 0, completedAt } = part.entry || {};
    if (['COMPLETED', 'REPEATING'].includes(status)) return { status: 'completed', again: item.again, n: total, finish: this._date(completedAt) };
    return { status: ['PAUSED', 'DROPPED'].includes(status) ? malStatusOf('anime', status) : 'watching', again: false, n: item.own + progress, finish: null };
  }

  async _add(item, items) {
    const { kind, id } = item;
    const manga = kind === 'manga';
    const count = manga ? 'num_chapters_read' : 'num_episodes_watched';
    const of = manga ? 'num_chapters' : 'num_episodes';
    const now = await this._ask(`/${kind}/${id}?fields=${of},my_list_status`);
    const total = now[of] || 0;
    const there = now.my_list_status;
    if (there?.status && !item.sent) return { added: false, requests: 1 }; // the user added it meanwhile

    const longer = !manga && item.status === 'completed' && item.own > 0 && total > item.own;
    const both = longer ? await this._secondPart(item, total) : null;
    const { status, again, finish } = both || item;
    const extra = longer ? MAL_COPY_ANILIST_REQUESTS : 0;
    // MyAnimeList has its own number of episodes, and doesn't fill it in for Completed
    const n = both ? both.n : status === 'completed' ? total || item.n : total > 0 ? Math.min(item.n, total) : item.n;

    // It was the copy, and the answer got lost. Or not: then the user added it
    if (there?.status && !(there.status === status && (there[count] || 0) === n)) return { added: false, requests: 1 + extra };
    if (!there?.status) {
      if (this._wasRemoved(await getRemovedEntries(), kind, id, item.changedAt)) return { added: false, requests: 1 + extra };
      item.sent = true;
      await chrome.storage.local.set({ [MAL_COPY_ITEMS_KEY]: items });
      const fields = { status, [manga ? 'num_chapters_read' : 'num_watched_episodes']: n };
      if (item.score > 0) fields.score = item.score;
      if (item.repeats > 0) fields[manga ? 'num_times_reread' : 'num_times_rewatched'] = item.repeats;
      if (again) fields[manga ? 'is_rereading' : 'is_rewatching'] = true;
      await this._ask(`/${kind}/${id}/my_list_status`, fields);
      await forgetRemovedEntry(kind, id);
    }

    const dates = {};
    if (item.start && !there?.start_date) dates.start_date = item.start;
    if (finish && !there?.finish_date) dates.finish_date = finish;
    if (!Object.keys(dates).length) return { added: true, requests: 2 + extra };
    // A request of its own, like everywhere else: a refused date must not cost the title
    await this._ask(`/${kind}/${id}/my_list_status`, dates)
      .catch((err) => console.warn('[AniSync] MAL did not take the dates:', err.message));
    return { added: true, requests: 3 + extra };
  }

  // One request to MyAnimeList. fields = change the list entry
  async _ask(path, fields) {
    const token = await malClient.getValidAccessToken().catch(() => {
      throw new MalCopyError('Could not reach MyAnimeList', { retry: true });
    });
    if (!token) throw new MalCopyError('Log in to MyAnimeList first', { stop: true });
    const { res, data } = await malClient._read(path, token, fields && { method: 'PATCH', body: new URLSearchParams(Object.entries(fields)).toString() })
      .catch((err) => { throw new MalCopyError(err.message, { retry: true }); });
    if (fields) malClient._statuses = {};
    if (res.ok) return data;
    if (res.status === 404) throw new MalCopyError('MyAnimeList does not have this title', { notFound: true });
    if (res.status === 401) throw new MalCopyError('MyAnimeList no longer accepts this login. Log in again', { stop: true });
    // (403 is what MyAnimeList answers for a while when it gets too many requests)
    const busy = res.status === 403 || res.status === 429 || res.status >= 500;
    throw new MalCopyError(busy ? `MyAnimeList is busy right now (${res.status})` : `MyAnimeList refused it (${res.status})`, { retry: busy });
  }
}

// Global instance for background script
const malCopy = new MalCopy();
