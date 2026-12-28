// AniSync - Private config TEMPLATE
//
// Copy this file to background/private-config.js and fill in your own values.
// private-config.js is git-ignored, so your IDs never end up in the repository.
//
//   malClientId  Client ID of YOUR MyAnimeList API app (myanimelist.net/apiconfig,
//                App Type "other"). Please register your own app; don't reuse someone else's.
//   anilistClientId  Optional, for AniList: the ID (a number) of YOUR AniList app
//                (anilist.co/settings/developer). Its Redirect URL must be exactly
//                https://anilist.co/api/v2/oauth/pin. null = no AniList.
//   workerUrl    Leave null. Only used by browsers without chrome.identity.launchWebAuthFlow,
//                which log in through a normal tab that ends at <workerUrl>/oauth/callback.
const ANISYNC_PRIVATE = {
  malClientId: 'YOUR_MAL_CLIENT_ID',
  anilistClientId: null,
  workerUrl: null
};
