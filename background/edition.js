// AniSync - Edition config
//
// Supported out of the box: the official streaming services in data/official-sites.json.
// Any other site is added by the user from the popup ("Enable on this site"), which asks
// the browser for access to that one site and registers the detector there.

const ANISYNC_EDITION = {
  name: 'store',
  // List of built-in sites, relative to the extension root
  bundledSitesPath: 'data/official-sites.json',
  // false = sites the user enables need a host permission + a dynamically registered content script
  staticContentScripts: false
};
