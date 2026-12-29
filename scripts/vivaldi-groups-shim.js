// Emulates chrome.tabGroups for Vivaldi 8.3+, where chrome.tabs.group() returns an id
// but groups nothing (tab.groupId stays -1, tabGroups.get fails). The extension tracks
// the tabs Claude controls with tab groups, so without this every browser tool fails
// with "anchor tab group not established".
//
// Copied into the patched extension and loaded before the service worker and before
// the extension's pages. Based on the shim in bigbrojake/claude-extension-vivaldi-fix#4.
//
// Groups live in chrome.storage.session, which the service worker and the extension
// pages share. Each context watches that storage key and fires chrome.tabs.onUpdated
// with a `groupId` change for every tab whose group changed, as Chrome does: the
// extension listens for those changes to keep its group bookkeeping and indicators.
//
// Trade-off: the emulated groups don't appear in Vivaldi's UI and don't follow tabs
// moved to another window. That is enough for the extension's bookkeeping.
(() => {
  const tabs = globalThis.chrome?.tabs;
  const groups = globalThis.chrome?.tabGroups;
  // Offscreen documents and other pages without the tabs API have nothing to emulate.
  if (!tabs || !groups || !chrome.storage?.session) return;

  const NONE = -1;
  const KEY = '__vivaldiTabGroups';
  const native = {
    get: tabs.get.bind(tabs),
    query: tabs.query.bind(tabs),
    onUpdatedAdd: tabs.onUpdated.addListener.bind(tabs.onUpdated),
    onUpdatedRemove: tabs.onUpdated.removeListener.bind(tabs.onUpdated),
  };

  const empty = () => ({ next: 1000, groups: {} });
  const load = async () => (await chrome.storage.session.get(KEY))[KEY] || empty();
  // Writes run one after another, so concurrent group() calls can't lose updates.
  let chain = Promise.resolve();
  const read = () => chain.then(load);
  const write = (fn) =>
    (chain = chain
      .catch(() => {})
      .then(async () => {
        const state = await load();
        const result = await fn(state);
        for (const id in state.groups) if (!state.groups[id].tabIds.length) delete state.groups[id];
        await chrome.storage.session.set({ [KEY]: state });
        return result;
      }));

  const groupOf = (state, tabId) => {
    for (const g of Object.values(state.groups)) if (g.tabIds.includes(tabId)) return g.id;
    return NONE;
  };
  const decorate = (state, tab) =>
    tab && typeof tab === 'object' ? Object.assign(tab, { groupId: groupOf(state, tab.id) }) : tab;
  const info = (g) => ({
    id: g.id,
    windowId: g.windowId,
    title: g.title,
    color: g.color,
    collapsed: g.collapsed,
  });
  const missing = (id) => new Error(`No group with id: ${id}.`);
  const detach = (state, tabIds) => {
    for (const g of Object.values(state.groups)) g.tabIds = g.tabIds.filter((t) => !tabIds.includes(t));
  };

  // Promise API with an optional trailing callback, like the native API.
  const api =
    (fn) =>
    (...args) => {
      const callback = typeof args[args.length - 1] === 'function' ? args.pop() : null;
      const promise = fn(...args);
      if (!callback) return promise;
      promise.then(callback, () => callback());
    };
  const define = (obj, name, value) =>
    Object.defineProperty(obj, name, { value, configurable: true, writable: true });

  define(tabs, 'get', api(async (tabId) => decorate(await read(), await native.get(tabId))));
  define(
    tabs,
    'query',
    api(async (queryInfo = {}) => {
      const { groupId, ...rest } = queryInfo;
      const state = await read();
      const list = (await native.query(rest)).map((t) => decorate(state, t));
      return groupId === undefined ? list : list.filter((t) => t.groupId === groupId);
    })
  );
  define(
    tabs,
    'group',
    api((options) =>
      write(async (state) => {
        const tabIds = [].concat(options.tabIds);
        let g = options.groupId !== undefined ? state.groups[options.groupId] : null;
        if (options.groupId !== undefined && !g) throw missing(options.groupId);
        if (!g) {
          const id = state.next++;
          const windowId =
            options.createProperties?.windowId ?? (await native.get(tabIds[0])).windowId;
          g = state.groups[id] = { id, windowId, title: '', color: 'grey', collapsed: false, tabIds: [] };
        }
        detach(state, tabIds);
        g.tabIds.push(...tabIds);
        return g.id;
      })
    )
  );
  define(tabs, 'ungroup', api((tabIds) => write((state) => detach(state, [].concat(tabIds)))));
  define(
    groups,
    'get',
    api(async (groupId) => {
      const g = (await read()).groups[groupId];
      if (!g) throw missing(groupId);
      return info(g);
    })
  );
  define(
    groups,
    'query',
    api(async (queryInfo = {}) =>
      Object.values((await read()).groups)
        .filter((g) => Object.keys(queryInfo).every((k) => g[k] === queryInfo[k]))
        .map(info)
    )
  );
  define(
    groups,
    'update',
    api((groupId, props = {}) =>
      write((state) => {
        const g = state.groups[groupId];
        if (!g) throw missing(groupId);
        for (const k of ['title', 'color', 'collapsed']) if (k in props) g[k] = props[k];
        return info(g);
      })
    )
  );

  // onUpdated listeners get tabs with the emulated groupId.
  const listeners = new Map();
  define(tabs.onUpdated, 'addListener', (fn) => {
    const wrapped = (tabId, change, tab) => {
      read().then((state) => fn(tabId, change, decorate(state, tab)));
    };
    listeners.set(fn, wrapped);
    native.onUpdatedAdd(wrapped);
  });
  define(tabs.onUpdated, 'removeListener', (fn) => {
    native.onUpdatedRemove(listeners.get(fn) || fn);
    listeners.delete(fn);
  });
  define(tabs.onUpdated, 'hasListener', (fn) => listeners.has(fn));

  // Fire onUpdated({groupId}) for each tab whose emulated group changed, in this context.
  const groupIds = (state) => {
    const byTab = new Map();
    for (const g of Object.values(state?.groups || {})) for (const t of g.tabIds) byTab.set(t, g.id);
    return byTab;
  };
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'session' || !changes[KEY] || !listeners.size) return;
    const before = groupIds(changes[KEY].oldValue);
    const after = groupIds(changes[KEY].newValue);
    const state = changes[KEY].newValue || empty();
    for (const tabId of new Set([...before.keys(), ...after.keys()])) {
      const groupId = after.get(tabId) ?? NONE;
      if ((before.get(tabId) ?? NONE) === groupId) continue;
      native.get(tabId).then(
        (tab) => {
          for (const fn of listeners.keys()) fn(tabId, { groupId }, decorate(state, tab));
        },
        () => {} // the tab is gone
      );
    }
  });

  // Only the service worker drops closed tabs, so pages don't race it with writes.
  if (typeof ServiceWorkerGlobalScope !== 'undefined' && globalThis instanceof ServiceWorkerGlobalScope) {
    tabs.onRemoved.addListener((tabId) => {
      read().then((state) => {
        if (groupOf(state, tabId) !== NONE) write((s) => detach(s, [tabId]));
      });
    });
  }
})();
