// AniSync - Private config TEMPLATE
//
// Copy this file to background/private-config.js and fill in your own values.
// private-config.js is git-ignored, so your IDs never end up in the repository.
//
//   malClientId  Client ID of YOUR MyAnimeList API app (myanimelist.net/apiconfig,
//                App Type "other"). Please register your own app; don't reuse someone else's.
//   workerUrl    Leave null. Only used by browsers without chrome.identity.launchWebAuthFlow,
//                which log in through a normal tab that ends at <workerUrl>/oauth/callback.
const ANISYNC_PRIVATE = {
  malClientId: 'YOUR_MAL_CLIENT_ID',
  workerUrl: null
};
