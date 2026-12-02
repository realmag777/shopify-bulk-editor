// Origin: sbe-reference/botoscope/assets/js/botoscope.js (REFERENCE)
//
// The idea taken from the plugin: the server puts the list of active extensions
// in the page, and the browser imports each one's module dynamically. The
// plugin's nonce heartbeat is not carried over - authentication here is an ID
// token per request, not a rolling nonce (SOURCES 2.2).
//
// The list is already filtered per shop on the server, so a module that arrives
// here is one this shop has switched on. A module is imported once per page and
// its init() is called; init() is expected to do nothing on pages it does not
// belong to, which is why every page can load every enabled extension without
// coordination.

const state = globalThis.SBE ?? {};

export async function loadExtensions(extensions = state.extensions ?? []) {
  const loaded = [];

  for (const extension of extensions) {
    if (!extension.ui) continue;

    try {
      const module = await import(extension.ui);
      const entry = module.default ?? module;

      if (typeof entry.init === 'function') {
        await entry.init({slug: extension.slug, state});
      }

      loaded.push(extension.slug);
    } catch (error) {
      // One extension failing to load must not take the page with it. The core
      // interface keeps working and the failure is visible in the console.
      console.error(`Extension "${extension.slug}" failed to load:`, error);
    }
  }

  return loaded;
}

loadExtensions();
