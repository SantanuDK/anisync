# 🎬 AniSync — Anime Tracker for MyAnimeList

> Chrome extension that keeps your **MyAnimeList** up to date while you watch: it detects the anime and episode you're watching and marks it as watched in the background.

---

## ✨ Features

- **🚀 Set-and-Forget Background Sync**: AniSync detects the show, follows playback progress, and updates your MyAnimeList account automatically when you cross the watch threshold (default 80%).
- **📺 Official Streaming Services Built In**: Crunchyroll, YouTube (official channels), Netflix, HIDIVE, Bilibili, RetroCrush and Hulu work out of the box (`data/official-sites.json`).
- **➕ Any Other Site, Your Choice**: open a site and click **Enable on this site** in the popup. Chrome asks for access to that one site (and its video player); AniSync never gets access to sites you didn't enable.
- **🔒 Client-Side & Private**: No backend server or database. Uses the official MyAnimeList OAuth 2.0 PKCE login; tokens and settings stay in your browser.
- **⚡ Embedded Players**: Follows videos inside player iframes on the sites you enabled, via cross-frame messages.
- **📊 Popup**:
  - Live episode progress bar and a **Force Sync Now** button.
  - **Pause tracking**: press the green **Tracking Active** label at the top. It turns into an amber **Tracking Paused**, and nothing is saved by itself until you press it again. See [Pausing](#-pausing).
  - Change your MyAnimeList status (Watching, Completed, On-Hold, Dropped, Plan to Watch) or remove the title from your list, right from the Current Session card.
  - The card shows where the title is: **MAL** and **AniList** labels (click one to open its page there). If AniList has another episode or status than MyAnimeList, the label says which, for example **AniList: EP 5**; **AniList: not added** means it isn't on your AniList list yet.
  - **Copy a title's name** with the small button next to it in My List.
  - **My List** page (**My List** button in the header): your anime or manga list with a tab for each status, most recently updated first, where you can change the status of any title or remove it. Small **MAL** / **AniList** labels show which list each title is on (click one to open its page there).
  - **Every AniList list is in My List too**, once AniList is connected: Watching, Completed, On-Hold, Dropped and Planning, anime and manga. **All** shows both sites together, **MyAnimeList** and **AniList** just one of them. Numbers on these buttons and on **Anime** / **Manga** show where your titles are. A label like **MAL: Watching** or **AniList: EP 5** means that this site has another status or count for the title; picking a status sets it on both. Titles that are only on AniList are changed on AniList only.
  - **Copy your whole list**: titles that were on your MyAnimeList list before you connected AniList go over with **Copy list** in the popup (also under **Settings (⚙) → Copy between your lists**): every list, anime and manga, with status, episode / chapter count, score, start and finish dates and rewatches. It takes about 5 minutes for 100 titles, because AniList allows only 30 requests a minute; you can close the popup, and after a break it goes on by itself. Nothing on AniList is lowered or removed, scores and dates you have there are kept, and pressing it again only sends what is still missing. New titles also show in your AniList activity.
  - **Copy from AniList**: used AniList first? **Settings (⚙) → Copy between your lists → AniList to MyAnimeList** adds the titles MyAnimeList is missing, with status, episode / chapter count, score, dates and rewatches. It says how many there are before anything is saved, and only starts after you confirm. Titles already on MyAnimeList are left exactly as they are. A title that AniList has no MyAnimeList number for is first searched for on MyAnimeList by its names; that takes about 4 seconds per title. Titles MyAnimeList doesn't have can't be copied: they stay on AniList, and AniSync shows their names. Scores become whole numbers.
  - **Add any title** from the search box at the top of My List: type at least 3 letters, then **+ Add** puts the anime (or manga, on the Manga tab) straight on Watching, Completed, On-Hold, Dropped or Plan to Watch. Titles already on your list show their status instead. Completed also sets the episode / chapter count to the total.
  - **Episode count with − / +**, like on MyAnimeList: on the Current Session card and on every My List row. Quick clicks are saved as one change; click the number to type one (Enter saves, Escape cancels). Planned titles move to Watching / Reading with the first episode or chapter, and reaching the last one offers **Mark completed**. Completed titles keep their full count (change the status first to edit it). Lowering the count by hand never blocks a later auto-sync.
  - **Says when something doesn't answer**: if MyAnimeList is down, My List says so after 20 seconds, offers **Try again** and still shows your AniList titles. If MyAnimeList has ended your login, you are asked to log in again.
  - Recent sync history with links to the MAL entries.
  - Settings on their own page behind the ⚙ icon: the watch threshold (50% - 95%) as a slider on an episode, so you see at which minute it counts, and a tile for each thing AniSync does for you.
  - **Notifications name the sites** a change was saved on ("… on MyAnimeList and AniList"), and say so when AniList gets it later or needs a new login.
- **📖 Manga Too**: chapters are tracked on manga readers you enable.
- **📅 Start and finish dates**: watching episode 1 (or reading chapter 1) fills in today as the start date, and finishing the last one fills in the finish date, on MyAnimeList and AniList. Start in the middle and the start date stays empty, because the real day isn't known. Dates you already have are never changed, and changes made by hand in the popup or rewatches don't get any. Turn it off in **Settings (⚙) → Fill In Start & Finish Dates**.
- **🔁 AniList too (optional)**: log in to AniList on the first page or later in the popup (either site can come first), and every change AniSync makes on MyAnimeList is repeated there: episodes, chapters, status, − / +, rewatches, remove and undo. MyAnimeList stays the main list (you need it logged in). Auto-sync never moves AniList backwards, and if AniList can't be reached the change waits and is sent later; MyAnimeList syncing is never held up by it. Anime and manga that MyAnimeList doesn't have (common for Chinese and Korean ones, and their later seasons) are found by title and saved on AniList alone. The other way round, AniList helps when MyAnimeList's search doesn't know the name a site uses: the title is then saved on both. (A manga is also looked for on MyAnimeList by its original Korean, Chinese or Japanese name.) Not using AniList? Close its card with ✕; Settings brings it back.

---

## 🔑 Setup: Your Own MyAnimeList App (required)

AniSync needs a MyAnimeList API Client ID. **Please register your own**: everything sent with a Client ID counts against that app, and misuse can get it disabled for everyone using it.

1. Go to [myanimelist.net/apiconfig](https://myanimelist.net/apiconfig) → **Create ID**. App Type: **other** (public PKCE client, no secret needed).
2. Copy `background/private-config.example.js` to `background/private-config.js` and put your Client ID in `malClientId`.
3. Add `https://<extension-id>.chromiumapp.org/` to the MAL app's **App Redirect URLs** (the popup shows the exact address if MAL refuses the login).

**Optional, for AniList:** go to [anilist.co/settings/developer](https://anilist.co/settings/developer) → **Create New Client**, any name, Redirect URL exactly `https://anilist.co/api/v2/oauth/pin`. Put its ID (a number) in `anilistClientId`; the secret isn't needed. Without it the popup doesn't offer AniList. AniList logins last one year, then the popup asks to reconnect.

`private-config.js` is git-ignored, so your Client ID never ends up in the repository. Any *built* extension still contains its Client ID (the browser needs it to log in); that's normal for public PKCE clients and gives no access to your MAL account.

---

## 🛠️ Load and Test in Chrome

1. Open `chrome://extensions/`.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and select this folder (the one containing `manifest.json`).
4. Click the AniSync icon in the toolbar → **Log in with MyAnimeList**, and authorize your account. Using AniList too? **Log in with AniList** is on the same page. MyAnimeList is the one AniSync can't do without.

Works in Chrome and other Chromium browsers (Edge, Brave).

## 🔄 Update to a New Version

A folder you loaded yourself doesn't update by itself:

1. Download the new version and copy it over your AniSync folder: same place, replacing the old files. Your own `background/private-config.js` stays.
2. Open `chrome://extensions/` and press ↻ on the AniSync card. Don't remove AniSync there, or you lose your logins and settings.

## 📦 Build the Chrome Web Store Package

```bash
node scripts/build.js
```

Creates `dist/anisync-chrome-store-<version>.zip` (with your `private-config.js` included), ready to upload. Bump `version` in `manifest.json` before each upload. The store listing text and permission justifications are in `CHROMEWEBSTORE.md`.

---

## ⏱️ When an Episode Counts as Watched

One rule for every length, from 2-minute shorts to 2-hour movies:

1. **Is it really the episode?** The video length is compared with MyAnimeList's average episode length for that show (60%–400%). Fan edits, reactions and compilations fail this; double-length specials pass. When the site names the exact MyAnimeList entry (or you fixed the match by hand), only clips under 30% are refused, because sites sometimes stream a shorter cut of the episode, and watching that cut still counts. The popup then notes that the site's version is shorter than MyAnimeList's (under 75% of its length). Turn off **Settings (⚙) → Sync Shortened Episodes** to only sync full-length episodes. If an episode is refused, the popup says why.
2. **Where does the ending start?** From [AniSkip](https://aniskip.com) community timestamps when available, otherwise estimated from the length (≈70 s for shorts, ≈2.5 min for TV, up to 10 min for movies).
3. **Sync** at whichever comes first: your threshold (default 80%) or a few seconds before the ending starts (3% of the video, 5–15 s), so stopping as the credits begin still counts — never before half the video.
4. **Moved on early?** Going from episode N to N+1 of the same show after watching at least half of N also counts.
5. **Just started?** An episode only syncs after it has played for at least 20 seconds on the page. When a site switches episodes without reloading, the previous player's last moments (its ending, or "video ended") don't count for the new episode.
6. **Movies:** pages without an episode number sync as episode 1 when MyAnimeList says it's a movie (or a single-episode special) and the length matches.

If MyAnimeList can't be reached, simpler fixed rules are used as a fallback.

**Rewatching a Completed show** leaves MAL untouched by default. With **Settings (⚙) → Track Rewatches & Rereads** on, the first episode turns on MAL's *Rewatching* flag; reaching the last episode adds 1 to *times rewatched* and turns the flag off. Manga works the same way with *Rereading* / *times reread*. A **new** episode or chapter of a Completed title that goes on (beyond the count on your list) is never a rewatch: it is saved on MyAnimeList and AniList like any other, and the title stays Completed.

## 📖 When a Manga Chapter Counts as Read

On manga readers you enable, AniSync tracks chapters:

1. **Which chapter?** From the URL (`/chapter-12`, `/ch-12.5`, `/c12`, `?chapter=12`) or the page title / heading (`One Piece Chapter 1100`).
2. **Reached the end:** scrolling to the end of the chapter after at least 20 seconds of active reading (idle tabs don't count). Fast readers: 3 seconds is enough when at least half of the chapter really scrolled past; jumping straight to the end still needs the 20 seconds.
3. **Moved on:** going from chapter N to N+1 (or N.5) of the same manga after at least 20 seconds on N counts N, or after 3 seconds if at least half of it scrolled past (page by page: 8 pages turned). Jumping ahead (13 → 20) does not.
4. **MyAnimeList rules:** decimal chapters count as the whole chapter before them (10.5 → 10), progress never moves backwards, chapters past MAL's chapter count are refused, and the status becomes Reading / Completed. On a tie, a manga beats a light novel with the same title. If MyAnimeList seems to have only the novel, a comic's chapter isn't saved on it (AniList gets it, if it has the comic).
5. **Wrong match?** The popup shows which MAL entry was matched; **Wrong match?** lets you paste the correct MAL link, and that title then always uses it (works for anime too).

Turn it off with **Settings (⚙) → Track Manga**.

## ⏸ Pausing

Press **Tracking Active** at the top of the popup to pause, and **Tracking Paused** to go on. It stays paused until you press it again, also after closing the browser; the AniSync icon shows a small **II** meanwhile.

- While paused, no episode or chapter is saved by itself, on MyAnimeList or AniList. What you change yourself still works: **Force Sync Now**, − / +, the status, My List and copying your lists.
- What you watch or read while paused isn't added afterwards either. If you turn tracking on again in the middle of an episode, it counts once 20 more seconds have played; a chapter counts when you read on to its end.

## 🎯 How Detection Works

- The detector runs only on the built-in official services and on sites you enabled yourself.
- Player iframes report progress only when their tab is one of those sites, relayed through the extension so pages can't fake it.
- Videos shorter than 2 minutes (ads, previews) never trigger a sync.
- A title is only synced if a MyAnimeList result (or, with AniList connected, one there) is a confident match; otherwise nothing is written. AniList's must have the same name, season or part, enough episodes and about the same length, and two equally good results are never guessed between. **Settings (⚙) → Wrong Title Matched? → Reset** clears saved automatic matches (matches you fixed by hand are kept).
- **Recently Synced** only covers the current browser session (session storage, cleared when the browser closes).
- The **Current Session** card shows the episode or chapter from the site in your active tab.
- The button next to **Force Sync Now** shows and changes your status on MyAnimeList (on AniList, for a title only AniList has). **Completed** also sets the episode / chapter count to the total. **Remove from list** needs two taps and can be undone for a few seconds. A removed title isn't synced again for the rest of the browser session; picking a status for it turns syncing back on. A title you removed on the MyAnimeList or AniList website is saved again when you watch or read it again. Auto-sync moves Dropped / On-Hold / Plan to Watch back to Watching when you watch a new episode (turn off **Settings (⚙) → Update List Status** to keep your status as it is).

---

## 📂 Project Structure

```
├── manifest.json                  # Manifest V3 configuration
├── CHROMEWEBSTORE.md              # Store listing & permission justifications
├── data/
│   └── official-sites.json        # Built-in official streaming services
├── icons/                         # Extension icons
├── background/
│   ├── edition.js                 # Built-in site list and content-script mode
│   ├── private-config.example.js  # Template for your git-ignored private-config.js
│   ├── mal-client.js              # MyAnimeList API client (OAuth 2.0 PKCE)
│   ├── anilist-client.js          # AniList login, repeating MyAnimeList changes there, copying the whole list
│   ├── mal-copy.js                # Adding AniList's titles to MyAnimeList (Settings)
│   └── service-worker.js          # Syncs, enabled sites, notifications
├── content/
│   └── detector.js                # Video / manga reader observer and title detection
├── popup/
│   ├── popup.html
│   ├── popup.css
│   └── popup.js
└── scripts/
    └── build.js                   # Builds the Chrome Web Store zip
```
