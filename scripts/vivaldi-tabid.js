// Side panel loader for Vivaldi. Copied into the patched extension and loaded by
// sidepanel.html in place of the panel's main module.
//
// In Chrome the service worker opens `sidepanel.html?tabId=N` through
// chrome.sidePanel.setOptions(). Vivaldi ignores setOptions() and opens the static
// `sidepanel.html`, so the panel never learns which tab it belongs to. Without a
// tabId it never connects to the service worker, and claude.ai shows "Can't reach
// the Claude extension".
//
// This loader binds the panel to the active tab, then starts the real module.
// The panel URL is never changed: Vivaldi 8.3 resets the panel to its default path
// on any URL change, history.replaceState included, which loops forever. The query
// string goes to the patched modules through globalThis.__vivaldiSearch instead.
//
// Trade-off: the panel stays bound to the tab that was active when it opened. To
// move Claude to another tab, close and reopen the panel. When the bound tab closes,
// the panel reloads and binds to the tab that is active then.
(function () {
  var moduleSrc = document.currentScript.dataset.module;
  var query = new URLSearchParams(location.search);

  function boot() {
    var script = document.createElement('script');
    script.type = 'module';
    script.crossOrigin = '';
    script.src = moduleSrc;
    document.head.appendChild(script);
  }

  // Popup windows (window handover, MCP permission prompt) and any URL that already
  // names a tab run unchanged.
  if (query.has('tabId') || query.get('mode') === 'window' || query.has('mcpPermissionOnly')) {
    return boot();
  }

  // The active tab of a normal window, never the panel's own host tab: Vivaldi hosts
  // the panel in a tab, and chrome.tabs.getCurrent() returns it.
  function findActiveTab(callback) {
    chrome.tabs.getCurrent(function (self) {
      chrome.tabs.query(
        { active: true, lastFocusedWindow: true, windowType: 'normal' },
        function (tabs) {
          callback(
            (tabs || []).filter(function (tab) {
              var url = tab.url || tab.pendingUrl || '';
              return (!self || tab.id !== self.id) && url && !url.startsWith(location.origin);
            })[0]
          );
        }
      );
    });
  }

  findActiveTab(function (tab) {
    if (tab) {
      query.set('tabId', String(tab.id));
      globalThis.__vivaldiSearch = '?' + query;
    }
    boot();
    if (tab) {
      chrome.tabs.onRemoved.addListener(function (tabId) {
        if (tabId === tab.id) location.reload();
      });
    } else {
      // No usable tab yet (for example only internal pages open): bind once there is one.
      chrome.tabs.onActivated.addListener(function () {
        location.reload();
      });
    }
  });
})();
