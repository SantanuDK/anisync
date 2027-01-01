# Chrome Web Store Listing — AniSync

> Last Updated: 2026-12-29 — describes the package built by `node scripts/build.js` (`dist/anisync-chrome-store-*.zip`).

## Store Listing

**Extension Name** [REQUIRED]
AniSync - Anime Tracker for MyAnimeList

**Short Description** [REQUIRED]
Automatically detects anime episodes as you watch on streaming websites and syncs your progress to MyAnimeList and AniList.

**Detailed Description** [REQUIRED]
AniSync is a seamless, set-it-and-forget-it anime tracker for MyAnimeList (MAL).

Tired of forgetting to update your episode list after a binge session? With AniSync, you only need to connect your MyAnimeList account once. As you stream anime across supported platforms, AniSync quietly detects the show and episode number, observes your playback progress, and automatically marks the episode as watched on your MAL profile once you reach your chosen threshold (default 80%).

Key Features:
- Automatic Episode Tracking: Detects the anime title and episode directly from video players.
- Smart Sync Threshold: Updates your list only when you've actually watched the episode.
- No Account Server or Database: Your data stays client-side in your browser using official MyAnimeList OAuth 2.0 PKCE.
- Live Status Popup: See the currently playing episode and real-time watch percentage at a glance.
- Pause Any Time: One click on "Tracking Active" and nothing is saved until you turn it on again.
- AniList Too (Optional): Connect AniList and every change is repeated there. Copy the list you already have from one site to the other; MyAnimeList stays the main list.
- Start and Finish Dates: Filled in when you watch episode 1 and the last one; dates you already have are never changed.
- Manga Chapters: Tracked on reader sites you enable.
- My List: See every list of your MyAnimeList and AniList in the popup, change the status of any title or remove it, and copy its name.
- Works on Official Services: Crunchyroll, YouTube, Netflix, HIDIVE, Bilibili, RetroCrush and Hulu out of the box; other sites only when you enable them.

How to Use:
1. Click the AniSync icon in your browser toolbar and click "Log in with MyAnimeList" (AniList is optional and has its own button there).
2. Authorize the extension via the official MyAnimeList prompt.
3. Open a supported streaming service (or enable AniSync on another site from the popup) and start watching! AniSync takes care of the rest.

Privacy Notice:
The developer receives none of your data, and nothing is sold. AniSync sends what you watch and read only to the list accounts you connect (MyAnimeList and, if you want, AniList). Names of anime and manga MyAnimeList has no sure match for are looked up on AniList, if you connected it. The list you already have on one site goes to the other only if you start the copy. It also sends the anime ID, episode number and video length to AniSkip, which you can turn off. Login tokens and settings stay in your browser.

**Category** [REQUIRED]
Fun

**Single Purpose** [REQUIRED]
Automatically syncs watched anime episode and manga chapter progress from the sites the user watches or reads on to the user's MyAnimeList account and, if connected, their AniList account.

**Primary Language** [REQUIRED]
English

---

## Graphics & Assets

| Asset | Dimensions | Status | Filename |
|-------|-----------|--------|----------|
| Store Icon [REQUIRED] | 128×128 PNG | ✅ Ready | `icons/icon128.png` |
| Screenshot 1 [REQUIRED] | 1280×800 | ✅ Ready | `screenshots/screenshot1.png` |
| Screenshot 2 [RECOMMENDED] | 1280×800 | ✅ Ready | `screenshots/screenshot2.png` |
| Screenshot 3 [RECOMMENDED] | 1280×800 | ✅ Ready | `screenshots/screenshot3.png` |
| Small Promo Tile [RECOMMENDED] | 440×280 | ✅ Ready | `promo/small-tile.png` |

---

## Permissions Justification

| Permission | Type | Justification |
|------------|------|---------------|
| `storage` | permissions | Stores OAuth tokens, preferences and sync history locally; the list of sites the user enabled is kept in the user's own browser sync storage. |
| `identity` | permissions | Opens the official MyAnimeList OAuth 2.0 login via `launchWebAuthFlow`. |
| `notifications` | permissions | Tells the user when an episode or chapter was synced, and to which of their lists. |
| `alarms` | permissions | Clears the toolbar badge shortly after a sync, retries AniList changes that could not be sent, and goes on copying a list from one site to the other when the user started that. |
| `activeTab` | permissions | When the user opens the popup, reads the current tab's address to show whether AniSync works on that site and offer to enable it. |
| `scripting` | permissions | Registers the episode detector on sites the user explicitly enabled, and (on click) lists the page's video-player iframes so they can be included in the permission request. |
| `https://api.myanimelist.net/*`, `https://myanimelist.net/*` | host_permissions | MyAnimeList API calls (search, update the user's list) and token exchange. |
| `https://anilist.co/*`, `https://graphql.anilist.co/*` | host_permissions | Optional AniList account: `anilist.co` to read the login result from the tab AniSync opened, `graphql.anilist.co` for AniList's API (search, update the user's list). Only used if the user connects AniList. |
| `https://api.aniskip.com/*` | host_permissions | Looks up when an episode's ending starts (public community timestamps) so short episodes sync even if the user skips the ending. Only the MyAnimeList anime ID, episode number and video length are sent. Can be turned off in Settings. |
| Crunchyroll, YouTube, Netflix, HIDIVE, Bilibili, RetroCrush, Hulu | host_permissions + content_scripts | Official streaming services supported out of the box: reads the page title, episode number and `<video>` playback position. |
| `*://*/*` | optional_host_permissions | Never granted automatically. Requested per site only when the user clicks **Enable** in the popup, through Chrome's own permission prompt; the user can revoke it at any time. |

---

## Privacy & Data Use

**Privacy Policy URL** [REQUIRED]
https://github.com/SantanuDK/anisync/blob/main/PRIVACY.md

### Data Collection
- Website Content: Only on the official services above and on sites the user explicitly enabled, the page title, episode or chapter number, video playback position and reading progress are read locally to detect what is being watched or read.
- User Activity: Episode watch count and anime title or manga chapter and title, plus start / finish dates (transmitted to `api.myanimelist.net` and, only if the user connected AniList, `graphql.anilist.co`, to update the user's own lists). Only if the user presses Copy list: every title on their MyAnimeList with its status, count, score, dates and rewatches (transmitted to `graphql.anilist.co`). Only if the user starts AniList to MyAnimeList: the names of their AniList titles that have no MyAnimeList ID, to search for them, and after the user confirms the AniList titles missing on MyAnimeList, with the same details (transmitted to `api.myanimelist.net`). If AniList is connected, names of anime and manga MyAnimeList has no sure match for are searched for on `graphql.anilist.co`, and the names AniList has for them on `api.myanimelist.net`.
- Enabled Sites: The domains a user enables are stored in their own browser sync storage (Chrome/Google account sync) and never sent to the developer.
- Remote Config: None. AniSync does not download any remote configuration or code.
- Ending Timestamps: The MyAnimeList anime ID, episode number and video length are sent to AniSkip (api.aniskip.com) to find where the ending starts. No personal data, account info or browsing history is included. Optional (Settings).
- Personal Data: None received by the developer. MyAnimeList and AniList receive the list updates above for the accounts the user connected.
