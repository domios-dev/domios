(function () {
  if (window.domios && window.domios.__bridgeReady) return;
  var PROTOCOL = "domios.app/1";
  // Domios UI origins of this instance (filled in by the app server); the bridge talks to no one else.
  var HOST_ORIGINS = /*__DOMIOS_HOST_ORIGINS__*/[];
  // Per-frame secret nonce & app id (filled in only for opaque `/app-frames/<ticket>/` responses).
  var FRAME_NONCE = /*__DOMIOS_FRAME_NONCE__*/null;
  var FRAME_APP_ID = /*__DOMIOS_FRAME_APP_ID__*/null;
  var isRemoteFrame = typeof FRAME_NONCE === "string" && FRAME_NONCE.length > 0;
  var opaquePort = null;
  var hostOrigin = null;
  var keepAliveLease = false;
  var pathMatch = /^\/(?:apps|mesh-apps\/[^/]+|app-frames)\/([^/]+)/.exec(window.location.pathname || "");
  var isAppFramePath = Boolean(pathMatch && /^\/app-frames\//.test(pathMatch[0]));
  var appId = typeof FRAME_APP_ID === "string" && FRAME_APP_ID.length > 0
    ? FRAME_APP_ID
    : (pathMatch && !isAppFramePath ? decodeURIComponent(pathMatch[1]) : null);
  var appBasePath = pathMatch ? pathMatch[0] + "/" : "/";

  function createMemoryStorage() {
    var data = Object.create(null);
    var keys = function () { return Object.keys(data); };
    var methods = {
      key: function (index) {
        var list = keys();
        var n = Number(index);
        return isFinite(n) && n >= 0 && n < list.length ? list[n] : null;
      },
      getItem: function (key) {
        var k = String(key);
        return Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null;
      },
      setItem: function (key, value) {
        data[String(key)] = String(value);
      },
      removeItem: function (key) {
        delete data[String(key)];
      },
      clear: function () {
        keys().forEach(function (k) { delete data[k]; });
      }
    };
    var base = Object.create(null);
    Object.defineProperty(base, "length", {
      enumerable: false,
      configurable: true,
      get: function () { return keys().length; }
    });
    Object.keys(methods).forEach(function (name) {
      Object.defineProperty(base, name, {
        value: methods[name],
        enumerable: false,
        configurable: true,
        writable: false
      });
    });
    if (typeof Proxy !== "function") return base;
    return new Proxy(base, {
      get: function (target, prop) {
        if (prop === "length") return keys().length;
        if (typeof prop === "string" && Object.prototype.hasOwnProperty.call(methods, prop)) {
          return methods[prop];
        }
        if (typeof prop === "string" && Object.prototype.hasOwnProperty.call(data, prop)) {
          return data[prop];
        }
        return Reflect.get(target, prop);
      },
      set: function (_target, prop, value) {
        if (typeof prop === "string") data[prop] = String(value);
        return true;
      },
      deleteProperty: function (_target, prop) {
        if (typeof prop === "string") delete data[prop];
        return true;
      },
      has: function (target, prop) {
        if (typeof prop === "string" && Object.prototype.hasOwnProperty.call(data, prop)) return true;
        return prop in target;
      },
      ownKeys: function () {
        return keys();
      },
      getOwnPropertyDescriptor: function (_target, prop) {
        if (typeof prop === "string" && Object.prototype.hasOwnProperty.call(data, prop)) {
          return { enumerable: true, configurable: true, writable: true, value: data[prop] };
        }
        return undefined;
      }
    });
  }

  function installWebStorageStandIn(propName) {
    var ok = false;
    try {
      var nativeStore = window[propName];
      if (nativeStore && typeof nativeStore.setItem === "function") {
        var probeKey = "__domios_storage_probe__";
        nativeStore.setItem(probeKey, "1");
        nativeStore.removeItem(probeKey);
        ok = true;
      }
    } catch (_) {
      ok = false;
    }
    if (ok) return;
    var standIn = createMemoryStorage();
    try {
      Object.defineProperty(window, propName, {
        configurable: true,
        enumerable: true,
        get: function () { return standIn; }
      });
    } catch (_) {}
  }

  function createMemoryIndexedDb() {
    var dbs = Object.create(null);
    var schedule = function (fn) {
      if (typeof Promise === "function") Promise.resolve().then(fn);
      else setTimeout(fn, 0);
    };
    function makeTarget() {
      var listeners = Object.create(null);
      return {
        addEventListener: function (type, cb) {
          if (typeof cb !== "function") return;
          if (!listeners[type]) listeners[type] = [];
          if (listeners[type].indexOf(cb) < 0) listeners[type].push(cb);
        },
        removeEventListener: function (type, cb) {
          var list = listeners[type];
          if (!list) return;
          var idx = list.indexOf(cb);
          if (idx >= 0) list.splice(idx, 1);
        },
        dispatchEvent: function (ev) {
          var list = listeners[ev.type];
          if (list) {
            list.slice().forEach(function (cb) { try { cb.call(this, ev); } catch (_) {} }, this);
          }
          var handler = this["on" + ev.type];
          if (typeof handler === "function") {
            try { handler.call(this, ev); } catch (_) {}
          }
          return true;
        }
      };
    }
    function makeRequest(tx) {
      var req = makeTarget();
      req.result = undefined;
      req.error = null;
      req.readyState = "pending";
      req.source = null;
      req.transaction = tx || null;
      req.onsuccess = null;
      req.onerror = null;
      return req;
    }
    function finishRequest(req, value, err) {
      schedule(function () {
        req.readyState = "done";
        if (err) {
          req.error = err;
          req.dispatchEvent({ type: "error", target: req });
        } else {
          req.result = value;
          req.dispatchEvent({ type: "success", target: req });
        }
      });
    }
    function cloneVal(v) {
      if (typeof structuredClone === "function") {
        try { return structuredClone(v); } catch (_) {}
      }
      return v;
    }
    function makeStoreApi(storeState, tx) {
      var resolveKey = function (value, explicitKey) {
        if (explicitKey !== undefined) return explicitKey;
        if (storeState.keyPath && value && typeof value === "object") {
          var k = value[storeState.keyPath];
          if (k !== undefined) return k;
        }
        storeState.autoSeq += 1;
        return storeState.autoSeq;
      };
      var apiStore = {
        name: storeState.name,
        keyPath: storeState.keyPath,
        indexNames: { length: 0, contains: function () { return false; }, item: function () { return null; } },
        transaction: tx,
        autoIncrement: storeState.autoIncrement,
        get: function (key) {
          var req = makeRequest(tx);
          var has = storeState.entries.has(key);
          finishRequest(req, has ? cloneVal(storeState.entries.get(key)) : undefined, null);
          return req;
        },
        getAll: function () {
          var req = makeRequest(tx);
          var out = [];
          storeState.entries.forEach(function (v) { out.push(cloneVal(v)); });
          finishRequest(req, out, null);
          return req;
        },
        getAllKeys: function () {
          var req = makeRequest(tx);
          var out = [];
          storeState.entries.forEach(function (_v, k) { out.push(k); });
          finishRequest(req, out, null);
          return req;
        },
        put: function (value, key) {
          var req = makeRequest(tx);
          var k = resolveKey(value, key);
          storeState.entries.set(k, cloneVal(value));
          finishRequest(req, k, null);
          return req;
        },
        add: function (value, key) {
          var req = makeRequest(tx);
          var k = resolveKey(value, key);
          if (storeState.entries.has(k)) {
            finishRequest(req, undefined, new Error("Key already exists in object store"));
          } else {
            storeState.entries.set(k, cloneVal(value));
            finishRequest(req, k, null);
          }
          return req;
        },
        delete: function (key) {
          var req = makeRequest(tx);
          storeState.entries.delete(key);
          finishRequest(req, undefined, null);
          return req;
        },
        clear: function () {
          var req = makeRequest(tx);
          storeState.entries.clear();
          finishRequest(req, undefined, null);
          return req;
        },
        count: function (key) {
          var req = makeRequest(tx);
          var n = key === undefined ? storeState.entries.size : (storeState.entries.has(key) ? 1 : 0);
          finishRequest(req, n, null);
          return req;
        },
        openCursor: function () {
          var req = makeRequest(tx);
          var pairs = [];
          storeState.entries.forEach(function (v, k) { pairs.push([k, v]); });
          var idx = 0;
          function emitNext() {
            if (idx >= pairs.length) {
              finishRequest(req, null, null);
              return;
            }
            var pair = pairs[idx];
            var cursor = {
              key: pair[0],
              primaryKey: pair[0],
              value: cloneVal(pair[1]),
              source: apiStore,
              continue: function () { idx += 1; emitNext(); },
              advance: function (count) { idx += Math.max(1, Number(count) || 1); emitNext(); }
            };
            finishRequest(req, cursor, null);
          }
          emitNext();
          return req;
        },
        createIndex: function (name) { return { name: name }; },
        deleteIndex: function () {},
        index: function () { return apiStore; }
      };
      return apiStore;
    }
    function makeDbApi(dbState) {
      var db = makeTarget();
      db.name = dbState.name;
      db.version = dbState.version;
      db.onversionchange = null;
      db.onclose = null;
      Object.defineProperty(db, "objectStoreNames", {
        get: function () {
          var names = Object.keys(dbState.stores);
          names.contains = function (n) { return Object.prototype.hasOwnProperty.call(dbState.stores, n); };
          names.item = function (i) { return i >= 0 && i < names.length ? names[i] : null; };
          return names;
        }
      });
      db.createObjectStore = function (name, opts) {
        var storeState = {
          name: String(name),
          keyPath: opts && opts.keyPath ? opts.keyPath : null,
          autoIncrement: Boolean(opts && opts.autoIncrement),
          autoSeq: 0,
          entries: new Map()
        };
        dbState.stores[storeState.name] = storeState;
        return makeStoreApi(storeState, null);
      };
      db.deleteObjectStore = function (name) {
        delete dbState.stores[String(name)];
      };
      db.transaction = function (storeNames, mode) {
        var tx = makeTarget();
        tx.db = db;
        tx.mode = mode || "readonly";
        tx.oncomplete = null;
        tx.onerror = null;
        tx.onabort = null;
        tx.objectStoreNames = Array.isArray(storeNames) ? storeNames.slice() : [String(storeNames)];
        tx.objectStore = function (name) {
          var storeState = dbState.stores[String(name)];
          if (!storeState) throw new Error("Object store not found: " + name);
          return makeStoreApi(storeState, tx);
        };
        tx.abort = function () {
          schedule(function () { tx.dispatchEvent({ type: "abort", target: tx }); });
        };
        schedule(function () {
          schedule(function () { tx.dispatchEvent({ type: "complete", target: tx }); });
        });
        return tx;
      };
      db.close = function () {};
      return db;
    }
    return {
      open: function (name, version) {
        var dbName = String(name);
        var req = makeRequest(null);
        req.onupgradeneeded = null;
        req.onblocked = null;
        schedule(function () {
          var existing = dbs[dbName];
          var oldVersion = existing ? existing.version : 0;
          var targetVersion = typeof version === "number" && version > 0 ? version : (existing ? existing.version : 1);
          var needsUpgrade = !existing || targetVersion > oldVersion;
          if (!existing) {
            existing = { name: dbName, version: targetVersion, stores: Object.create(null) };
            dbs[dbName] = existing;
          } else if (needsUpgrade) {
            existing.version = targetVersion;
          }
          var dbApi = makeDbApi(existing);
          req.result = dbApi;
          req.readyState = "done";
          if (needsUpgrade) {
            req.dispatchEvent({ type: "upgradeneeded", target: req, oldVersion: oldVersion, newVersion: targetVersion });
          }
          req.dispatchEvent({ type: "success", target: req });
        });
        return req;
      },
      deleteDatabase: function (name) {
        var req = makeRequest(null);
        delete dbs[String(name)];
        finishRequest(req, undefined, null);
        return req;
      },
      databases: function () {
        return Promise.resolve(Object.keys(dbs).map(function (k) {
          return { name: k, version: dbs[k].version };
        }));
      },
      cmp: function (a, b) { return a < b ? -1 : (a > b ? 1 : 0); }
    };
  }

  function installOpaqueStorageStandIns() {
    installWebStorageStandIn("localStorage");
    installWebStorageStandIn("sessionStorage");
    var isOpaque = isRemoteFrame;
    if (!isOpaque) {
      try { isOpaque = window.origin === "null"; } catch (_) { isOpaque = true; }
    }
    var idbReadable = false;
    try { idbReadable = Boolean(window.indexedDB && typeof window.indexedDB.open === "function"); } catch (_) { idbReadable = false; }
    if (isOpaque || !idbReadable) {
      var memoryIdb = createMemoryIndexedDb();
      try {
        Object.defineProperty(window, "indexedDB", {
          configurable: true,
          enumerable: true,
          get: function () { return memoryIdb; }
        });
      } catch (_) {}
    }
    try {
      void document.cookie;
    } catch (_) {
      var cookieJar = "";
      try {
        Object.defineProperty(document, "cookie", {
          configurable: true,
          enumerable: true,
          get: function () { return cookieJar; },
          set: function (val) { cookieJar = String(val); }
        });
      } catch (_) {}
    }
  }

  installOpaqueStorageStandIns();
  function parseInitialEmbedFromUrl() {
    try {
      var search = typeof window.location === "object" && window.location ? window.location.search : "";
      if (!search) return null;
      var qp = new URLSearchParams(search);
      var view = qp.get("embed");
      if (!view) return null;
      var rawParams = qp.get("params");
      var parsedParams = {};
      if (rawParams) {
        try {
          var decoded = JSON.parse(rawParams);
          if (decoded && typeof decoded === "object" && !Array.isArray(decoded)) {
            parsedParams = decoded;
          }
        } catch (_) {}
      }
      return {
        mode: "embed",
        embedId: null,
        view: view,
        params: parsedParams,
        readOnly: false,
        sourceTabId: null,
        live: false,
        throttleMs: 500,
        height: null
      };
    } catch (_) {
      return null;
    }
  }
  var initialEmbed = parseInitialEmbedFromUrl();
  var embedListeners = [];
  var messageListeners = [];
  var handleListeners = Object.create(null);
  var themeListeners = [];
  var dragListeners = [];
  var fileListeners = [];
  var fileProgressListeners = [];
  var pendingReveals = Object.create(null);
  var nextRevealId = 1;
  var pendingOpenApps = Object.create(null);
  var nextOpenAppId = 1;
  var pendingHandleMessages = Object.create(null);
  var MAX_PENDING_HANDLE_MESSAGES = 16;
  var html5DropAttached = false;
  var html5DragDepth = 0;
  var appliedVarKeys = [];
  var currentTheme = { mode: "dark", theme: "dark", vars: {} };
  var hasTheme = false;

  var INSPECT_DEFAULT_DEPTH = 6;
  var INSPECT_MAX_DEPTH = 20;
  var INSPECT_DEFAULT_MAX_LINES = 120;
  var INSPECT_MAX_LINES = 500;
  var INSPECT_MAX_TEXT_LEN = 200;
  var INSPECT_MAX_WARNINGS = 50;
  var INSPECT_MAX_SCAN_ELEMENTS = 3000;
  var INSPECT_MAX_PAYLOAD_BYTES = 128 * 1024;

  var SKIP_TAGS = {
    SCRIPT: true,
    STYLE: true,
    NOSCRIPT: true,
    TEMPLATE: true,
    META: true,
    LINK: true,
    HEAD: true,
    TITLE: true,
    BASE: true,
    BR: true,
    WBR: true,
    SOURCE: true,
    TRACK: true,
    PARAM: true
  };

  var INTERACTIVE_ROLES = {
    button: true,
    link: true,
    textbox: true,
    searchbox: true,
    checkbox: true,
    radio: true,
    combobox: true,
    listbox: true,
    slider: true,
    spinbutton: true,
    switch: true,
    tab: true,
    menuitem: true,
    menuitemcheckbox: true,
    menuitemradio: true,
    treeitem: true
  };

  var TEXT_NAMED_ROLES = {
    button: true,
    link: true,
    heading: true,
    tab: true,
    option: true,
    menuitem: true,
    menuitemcheckbox: true,
    menuitemradio: true,
    treeitem: true,
    checkbox: true,
    radio: true,
    switch: true,
    cell: true,
    columnheader: true,
    rowheader: true,
    alert: true,
    status: true
  };

  var ITEM_NAMED_ROLES = {
    listitem: true,
    row: true,
    article: true,
    group: true
  };

  var CREDENTIAL_AUTOCOMPLETE = {
    "current-password": true,
    "new-password": true,
    "one-time-code": true,
    "cc-number": true,
    "cc-csc": true,
    "cc-exp": true,
    "cc-exp-month": true,
    "cc-exp-year": true,
    "cc-name": true,
    "cc-given-name": true,
    "cc-additional-name": true,
    "cc-family-name": true,
    "cc-type": true,
    webauthn: true
  };

  function ensureHostChromeStyle(mode) {
    var scheme = mode === "light" ? "light" : "dark";
    var thumb = scheme === "light" ? "rgba(15, 23, 42, 0.22)" : "rgba(148, 163, 184, 0.24)";
    var thumbHover = scheme === "light" ? "rgba(15, 23, 42, 0.38)" : "rgba(148, 163, 184, 0.42)";
    var root = document.documentElement;
    if (root && root.style) {
      root.style.colorScheme = scheme;
    }
    var styleId = "domios-host-chrome";
    var css =
      ":root{color-scheme:" + scheme + ";}" +
      "*{scrollbar-width:thin;scrollbar-color:" + thumb + " transparent;}" +
      "::-webkit-scrollbar{width:6px;height:6px;}" +
      "::-webkit-scrollbar-track{background:transparent;}" +
      "::-webkit-scrollbar-button{display:none;width:0;height:0;}" +
      "::-webkit-scrollbar-corner{background:transparent;}" +
      "::-webkit-scrollbar-thumb{background:" + thumb + ";border-radius:999px;}" +
      "::-webkit-scrollbar-thumb:hover{background:" + thumbHover + ";}";
    var el = document.getElementById(styleId);
    if (!el) {
      el = document.createElement("style");
      el.id = styleId;
      var parent = document.head || document.documentElement;
      if (parent) parent.appendChild(el);
    }
    if (el && el.textContent !== css) {
      el.textContent = css;
    }
  }

  ensureHostChromeStyle("dark");

  function snapshotTheme() {
    var varsCopy = {};
    var src = currentTheme.vars || {};
    Object.keys(src).forEach(function (k) {
      varsCopy[k] = src[k];
    });
    return {
      mode: currentTheme.mode,
      theme: currentTheme.mode,
      vars: varsCopy
    };
  }

  function applyTheme(input) {
    if (!input || typeof input !== "object") return;
    var rawMode = typeof input.mode === "string"
      ? input.mode
      : (typeof input.theme === "string" ? input.theme : currentTheme.mode);
    var mode = rawMode === "light" ? "light" : "dark";
    var rawVars = input.vars || input.cssVars || input.tokens || input;
    var nextVars = {};
    var nextKeys = [];
    if (rawVars && typeof rawVars === "object") {
      Object.keys(rawVars).forEach(function (key) {
        if (key.indexOf("--") === 0 && typeof rawVars[key] === "string") {
          nextVars[key] = rawVars[key];
          nextKeys.push(key);
        }
      });
    }
    var root = document.documentElement;
    if (root) {
      if (root.dataset) {
        root.dataset.theme = mode;
        root.dataset.ctTheme = mode;
        root.dataset.domiosTheme = mode;
      }
      ensureHostChromeStyle(mode);
      if (root.style) {
        appliedVarKeys.forEach(function (oldKey) {
          if (!(oldKey in nextVars)) {
            root.style.removeProperty(oldKey);
          }
        });
        nextKeys.forEach(function (key) {
          root.style.setProperty(key, nextVars[key]);
        });
      }
    }
    appliedVarKeys = nextKeys;
    currentTheme = { mode: mode, theme: mode, vars: nextVars };
    hasTheme = true;
    api.theme = currentTheme;
    var snap = snapshotTheme();
    themeListeners.slice().forEach(function (cb) {
      try { cb(snap); } catch (_) {}
    });
    if (typeof window.dispatchEvent === "function" && typeof CustomEvent === "function") {
      try {
        window.dispatchEvent(new CustomEvent("domios-theme-change", { detail: snap }));
      } catch (_) {}
    }
  }

  function deriveFrameParentOrigin() {
    try {
      var parsed = new URL(window.location.href);
      if (parsed.origin && parsed.origin !== "null") return parsed.origin;
    } catch (_) {}
    return null;
  }

  function isHostOrigin(origin) {
    return HOST_ORIGINS.indexOf(origin) >= 0;
  }

  function knownHostOrigin() {
    if (hostOrigin) return hostOrigin;
    try {
      var ancestors = window.location.ancestorOrigins;
      if (ancestors && ancestors.length > 0 && isHostOrigin(ancestors[0])) return ancestors[0];
    } catch (_) {}
    return null;
  }

  function post(message) {
    if (!window.parent || window.parent === window) return false;
    if (isRemoteFrame) {
      if (!opaquePort) return false;
      opaquePort.postMessage(message);
      return true;
    }
    var target = knownHostOrigin();
    if (target) {
      window.parent.postMessage(message, target);
      return true;
    }
    // Before the host has spoken, address each Domios origin; the browser delivers to the real one.
    if (HOST_ORIGINS.length === 0) return false;
    HOST_ORIGINS.forEach(function (origin) {
      try { window.parent.postMessage(message, origin); } catch (_) {}
    });
    return true;
  }

  function emitDrag(event) {
    dragListeners.slice().forEach(function (cb) {
      try { cb(event); } catch (_) {}
    });
  }

  function emitFiles(event) {
    fileListeners.slice().forEach(function (cb) {
      try { cb(event); } catch (_) {}
    });
  }

  function emitFilesProgress(event) {
    fileProgressListeners.slice().forEach(function (cb) {
      try { cb(event); } catch (_) {}
    });
  }

  function extractHtml5Kinds(dt) {
    var kinds = [];
    if (!dt) return kinds;
    var items = dt.items;
    if (items && items.length) {
      for (var i = 0; i < items.length; i += 1) {
        var item = items[i];
        if (!item || item.kind !== "file") continue;
        var mime = typeof item.type === "string" ? item.type.toLowerCase() : "";
        var slash = mime.indexOf("/");
        var ext = slash >= 0 ? mime.slice(slash + 1).replace(/[^a-z0-9_-]/g, "") : "";
        if (ext && kinds.indexOf(ext) < 0) kinds.push(ext);
      }
    }
    var files = dt.files;
    if (files && files.length) {
      for (var j = 0; j < files.length; j += 1) {
        var name = files[j] && typeof files[j].name === "string" ? files[j].name : "";
        var dot = name.lastIndexOf(".");
        var fileExt = dot > 0 ? name.slice(dot + 1).toLowerCase().replace(/[^a-z0-9_-]/g, "") : "";
        if (fileExt && kinds.indexOf(fileExt) < 0) kinds.push(fileExt);
      }
    }
    return kinds;
  }

  function hasHtml5Files(dt) {
    if (!dt) return false;
    if (dt.files && dt.files.length > 0) return true;
    if (dt.types) {
      for (var i = 0; i < dt.types.length; i += 1) {
        if (dt.types[i] === "Files") return true;
      }
    }
    return false;
  }

  function ensureHtml5DropListeners() {
    if (html5DropAttached) return;
    html5DropAttached = true;

    window.addEventListener("dragenter", function (e) {
      if (dragListeners.length === 0 && fileListeners.length === 0) return;
      if (!hasHtml5Files(e.dataTransfer)) return;
      if (fileListeners.length > 0) e.preventDefault();
      html5DragDepth += 1;
      if (html5DragDepth === 1) {
        var dt = e.dataTransfer;
        var count = (dt && dt.items && dt.items.length) || (dt && dt.files && dt.files.length) || 0;
        emitDrag({
          phase: "enter",
          x: typeof e.clientX === "number" ? Math.round(e.clientX) : 0,
          y: typeof e.clientY === "number" ? Math.round(e.clientY) : 0,
          count: count,
          kinds: extractHtml5Kinds(dt)
        });
      }
    });

    window.addEventListener("dragover", function (e) {
      if (dragListeners.length === 0 && fileListeners.length === 0) return;
      if (!hasHtml5Files(e.dataTransfer)) return;
      if (fileListeners.length > 0) e.preventDefault();
      var dt = e.dataTransfer;
      var count = (dt && dt.items && dt.items.length) || (dt && dt.files && dt.files.length) || 0;
      emitDrag({
        phase: "over",
        x: typeof e.clientX === "number" ? Math.round(e.clientX) : 0,
        y: typeof e.clientY === "number" ? Math.round(e.clientY) : 0,
        count: count,
        kinds: extractHtml5Kinds(dt)
      });
    });

    window.addEventListener("dragleave", function () {
      if (html5DragDepth <= 0) return;
      html5DragDepth -= 1;
      if (html5DragDepth === 0) {
        emitDrag({ phase: "leave", count: 0, kinds: [] });
      }
    });

    window.addEventListener("drop", function (e) {
      if (dragListeners.length === 0 && fileListeners.length === 0) return;
      if (!hasHtml5Files(e.dataTransfer)) return;
      if (fileListeners.length > 0) e.preventDefault();
      html5DragDepth = 0;
      emitDrag({ phase: "leave", count: 0, kinds: [] });
      if (fileListeners.length === 0) return;
      var rawFiles = e.dataTransfer && e.dataTransfer.files ? e.dataTransfer.files : [];
      var list = [];
      for (var i = 0; i < rawFiles.length; i += 1) {
        var f = rawFiles[i];
        list.push({
          name: f.name,
          size: f.size,
          mime: f.type || "application/octet-stream",
          file: f
        });
      }
      emitFiles({
        ok: true,
        source: "html5",
        x: Math.round(e.clientX),
        y: Math.round(e.clientY),
        files: list
      });
    });
  }

  function clampInt(val, min, max, fallback) {
    var n = typeof val === "number" && isFinite(val) ? Math.floor(val) : fallback;
    if (n < min) return min;
    if (n > max) return max;
    return n;
  }

  function collapseText(raw) {
    if (typeof raw !== "string") return "";
    var normalized = raw.replace(/\s+/g, " ").trim();
    if (normalized.length > INSPECT_MAX_TEXT_LEN) {
      return normalized.slice(0, INSPECT_MAX_TEXT_LEN - 1) + "\u2026";
    }
    return normalized;
  }

  function getAttr(el, name) {
    if (!el || typeof el.getAttribute !== "function") return "";
    var val = el.getAttribute(name);
    return typeof val === "string" ? val : "";
  }

  function isElementHidden(el) {
    if (!el || el.nodeType !== 1) return true;
    var tag = el.tagName ? el.tagName.toUpperCase() : "";
    if (SKIP_TAGS[tag]) return true;
    if (tag === "INPUT" && (getAttr(el, "type") || "").trim().toLowerCase() === "hidden") {
      return true;
    }
    if (el.hasAttribute("hidden") || el.hasAttribute("inert")) return true;
    if (getAttr(el, "aria-hidden").trim().toLowerCase() === "true") return true;
    if (el.style) {
      if (el.style.display === "none") return true;
      if (el.style.visibility === "hidden" || el.style.visibility === "collapse") return true;
    }
    if (typeof window.getComputedStyle === "function") {
      try {
        var cs = window.getComputedStyle(el);
        if (cs) {
          if (cs.display === "none") return true;
          if (cs.visibility === "hidden" || cs.visibility === "collapse") return true;
        }
      } catch (_) {}
    }
    return false;
  }

  function explicitRole(el) {
    var raw = getAttr(el, "role").trim().toLowerCase();
    if (!raw) return "";
    var parts = raw.split(/\s+/);
    return parts[0] || "";
  }

  function isPresentational(el) {
    var role = explicitRole(el);
    return role === "presentation" || role === "none";
  }

  function hasExplicitLabel(el) {
    return Boolean(getAttr(el, "aria-label").trim() || getAttr(el, "aria-labelledby").trim());
  }

  function computeRole(el) {
    var role = explicitRole(el);
    if (role) {
      if (role === "presentation" || role === "none") return null;
      return role;
    }
    var tag = el.tagName ? el.tagName.toUpperCase() : "";
    if (tag === "BUTTON" || tag === "SUMMARY") return "button";
    if (tag === "A") return el.hasAttribute("href") ? "link" : null;
    if (tag === "INPUT") {
      var inputType = (getAttr(el, "type") || "text").trim().toLowerCase();
      if (inputType === "button" || inputType === "submit" || inputType === "reset" || inputType === "image") {
        return "button";
      }
      if (inputType === "checkbox") return "checkbox";
      if (inputType === "radio") return "radio";
      if (inputType === "range") return "slider";
      if (inputType === "number") return "spinbutton";
      if (inputType === "search") return "searchbox";
      return "textbox";
    }
    if (tag === "TEXTAREA") return "textbox";
    if (tag === "SELECT") {
      var size = parseInt(getAttr(el, "size"), 10) || 0;
      return el.multiple || size > 1 ? "listbox" : "combobox";
    }
    if (tag === "OPTION") return "option";
    if (/^H[1-6]$/.test(tag)) return "heading";
    if (tag === "UL" || tag === "OL" || tag === "MENU") return "list";
    if (tag === "LI") return "listitem";
    if (tag === "NAV") return "navigation";
    if (tag === "MAIN") return "main";
    if (tag === "ASIDE") return "complementary";
    if (tag === "HEADER") return "banner";
    if (tag === "FOOTER") return "contentinfo";
    if (tag === "ARTICLE") return "article";
    if (tag === "DIALOG") return "dialog";
    if (tag === "TABLE") return "table";
    if (tag === "TR") return "row";
    if (tag === "TH") return "columnheader";
    if (tag === "TD") return "cell";
    if (tag === "PROGRESS") return "progressbar";
    if (tag === "METER") return "meter";
    if (tag === "HR") return "separator";
    if (tag === "FIELDSET") return "group";
    if (tag === "OUTPUT") return "status";
    if (tag === "FIGURE") return "figure";
    if (tag === "IMG") {
      if (el.hasAttribute("alt") && getAttr(el, "alt") === "" && !hasExplicitLabel(el)) {
        return null;
      }
      return "img";
    }
    if (tag === "SVG") {
      if (hasExplicitLabel(el) || el.querySelector("title")) return "img";
      return null;
    }
    if (tag === "SECTION") {
      return hasExplicitLabel(el) || getAttr(el, "data-agent-id").trim() ? "region" : null;
    }
    if (tag === "FORM") {
      return hasExplicitLabel(el) || getAttr(el, "data-agent-id").trim() ? "form" : null;
    }
    var editable = getAttr(el, "contenteditable").trim().toLowerCase();
    if (el.hasAttribute("contenteditable") && (editable === "" || editable === "true")) {
      return "textbox";
    }
    if (getAttr(el, "data-agent-id").trim() || hasExplicitLabel(el)) {
      return "group";
    }
    return null;
  }

  function isCredentialField(el) {
    var tag = el.tagName ? el.tagName.toUpperCase() : "";
    if (tag === "INPUT") {
      var t = (getAttr(el, "type") || (typeof el.type === "string" ? el.type : "")).trim().toLowerCase();
      if (t === "password") return true;
    }
    var ac = getAttr(el, "autocomplete").trim().toLowerCase();
    if (ac) {
      var tokens = ac.split(/\s+/);
      for (var i = 0; i < tokens.length; i += 1) {
        if (CREDENTIAL_AUTOCOMPLETE[tokens[i]]) return true;
      }
    }
    return false;
  }

  function collectVisibleText(node, skipInteractive, isRoot) {
    if (!node) return "";
    if (node.nodeType === 3) {
      return node.nodeValue || "";
    }
    if (node.nodeType !== 1) return "";
    if (isElementHidden(node)) return "";
    var tag = node.tagName ? node.tagName.toUpperCase() : "";
    if (tag === "SVG") {
      var svgLabel = getAttr(node, "aria-label").trim();
      if (svgLabel) return svgLabel;
      var titleEl = node.querySelector("title");
      return titleEl && titleEl.textContent ? titleEl.textContent : "";
    }
    if (tag === "IMG") {
      return getAttr(node, "alt") || getAttr(node, "aria-label") || "";
    }
    if (skipInteractive && !isRoot) {
      var childRole = computeRole(node);
      if (childRole && (INTERACTIVE_ROLES[childRole] || childRole === "list" || childRole === "menu" || childRole === "toolbar")) {
        return "";
      }
      if (getAttr(node, "data-agent-id").trim()) {
        return "";
      }
    }
    var parts = [];
    var children = node.childNodes;
    for (var i = 0; i < children.length; i += 1) {
      var piece = collectVisibleText(children[i], skipInteractive, false);
      if (piece) parts.push(piece);
    }
    return parts.join(" ");
  }

  function computeLabelTextForControl(el) {
    var parts = [];
    var labelEls = [];
    if (el.labels && el.labels.length) {
      for (var i = 0; i < el.labels.length; i += 1) {
        labelEls.push(el.labels[i]);
      }
    } else {
      var id = getAttr(el, "id").trim();
      if (id && document.querySelectorAll) {
        var allLabels = document.querySelectorAll("label[for]");
        for (var j = 0; j < allLabels.length; j += 1) {
          if (getAttr(allLabels[j], "for") === id) labelEls.push(allLabels[j]);
        }
      }
      var cur = el.parentElement;
      while (cur) {
        if (cur.tagName && cur.tagName.toUpperCase() === "LABEL") {
          if (labelEls.indexOf(cur) < 0) labelEls.push(cur);
          break;
        }
        cur = cur.parentElement;
      }
    }
    for (var k = 0; k < labelEls.length; k += 1) {
      var lbl = labelEls[k];
      var text = collectLabelExcludingControl(lbl, el);
      if (text) parts.push(text);
    }
    return collapseText(parts.join(" "));
  }

  function collectLabelExcludingControl(node, control) {
    if (!node || node === control) return "";
    if (node.nodeType === 3) return node.nodeValue || "";
    if (node.nodeType !== 1 || isElementHidden(node)) return "";
    var tag = node.tagName ? node.tagName.toUpperCase() : "";
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return "";
    var out = [];
    for (var i = 0; i < node.childNodes.length; i += 1) {
      var chunk = collectLabelExcludingControl(node.childNodes[i], control);
      if (chunk) out.push(chunk);
    }
    return out.join(" ");
  }

  function computeName(el, role) {
    var labelledBy = getAttr(el, "aria-labelledby").trim();
    if (labelledBy) {
      var ids = labelledBy.split(/\s+/);
      var refParts = [];
      for (var i = 0; i < ids.length; i += 1) {
        var refEl = ids[i] ? document.getElementById(ids[i]) : null;
        if (refEl && refEl.textContent) refParts.push(refEl.textContent);
      }
      var fromRefs = collapseText(refParts.join(" "));
      if (fromRefs) return fromRefs;
    }

    var ariaLabel = collapseText(getAttr(el, "aria-label"));
    if (ariaLabel) return ariaLabel;

    var tag = el.tagName ? el.tagName.toUpperCase() : "";
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || tag === "METER" || tag === "PROGRESS") {
      var fromLabel = computeLabelTextForControl(el);
      if (fromLabel) return fromLabel;
    }

    if (tag === "FIELDSET") {
      var legend = el.querySelector("legend");
      if (legend && !isElementHidden(legend)) {
        var legendText = collapseText(collectVisibleText(legend, false, true));
        if (legendText) return legendText;
      }
    }

    if (tag === "IMG" || (tag === "INPUT" && (getAttr(el, "type") || "").toLowerCase() === "image")) {
      var alt = collapseText(getAttr(el, "alt"));
      if (alt) return alt;
    }

    if (tag === "INPUT") {
      var t = (getAttr(el, "type") || "").trim().toLowerCase();
      if (t === "button" || t === "submit" || t === "reset") {
        var btnVal = collapseText(typeof el.value === "string" ? el.value : getAttr(el, "value"));
        if (btnVal) return btnVal;
      }
    }

    if (tag === "SVG") {
      var svgTitle = el.querySelector("title");
      if (svgTitle && svgTitle.textContent) {
        var st = collapseText(svgTitle.textContent);
        if (st) return st;
      }
    }

    if (TEXT_NAMED_ROLES[role]) {
      var txt = collapseText(collectVisibleText(el, false, true));
      if (txt) return txt;
    } else if (ITEM_NAMED_ROLES[role]) {
      var itemTxt = collapseText(collectVisibleText(el, true, true));
      if (itemTxt) return itemTxt;
    }

    if (role === "textbox" || role === "searchbox") {
      var ph = collapseText(getAttr(el, "placeholder"));
      if (ph) return ph;
    }

    var titleAttr = collapseText(getAttr(el, "title"));
    if (titleAttr) return titleAttr;

    return "";
  }

  function computeValue(el, role) {
    if (isCredentialField(el)) return "[redacted]";
    var tag = el.tagName ? el.tagName.toUpperCase() : "";
    if (tag === "INPUT") {
      var inputType = (getAttr(el, "type") || "text").trim().toLowerCase();
      if (inputType === "checkbox" || inputType === "radio" || inputType === "button" || inputType === "submit" || inputType === "reset" || inputType === "image") {
        return undefined;
      }
      var rawVal = typeof el.value === "string" ? el.value : getAttr(el, "value");
      var cleaned = collapseText(rawVal);
      return cleaned || undefined;
    }
    if (tag === "TEXTAREA") {
      var taVal = collapseText(typeof el.value === "string" ? el.value : "");
      return taVal || undefined;
    }
    if (tag === "SELECT") {
      var idx = typeof el.selectedIndex === "number" ? el.selectedIndex : -1;
      if (idx >= 0 && el.options && el.options[idx]) {
        var optText = collapseText(el.options[idx].text || el.options[idx].value || "");
        if (optText) return optText;
      }
      var selVal = collapseText(typeof el.value === "string" ? el.value : "");
      return selVal || undefined;
    }
    var editable = getAttr(el, "contenteditable").trim().toLowerCase();
    if (el.hasAttribute("contenteditable") && (editable === "" || editable === "true")) {
      var ceVal = collapseText(el.textContent || "");
      return ceVal || undefined;
    }
    if (role === "slider" || role === "spinbutton" || role === "progressbar" || role === "meter") {
      var vt = collapseText(getAttr(el, "aria-valuetext"));
      if (vt) return vt;
      var vn = collapseText(getAttr(el, "aria-valuenow") || getAttr(el, "value"));
      return vn || undefined;
    }
    return undefined;
  }

  function computeStates(el) {
    var states = [];
    var tag = el.tagName ? el.tagName.toUpperCase() : "";
    var ariaChecked = getAttr(el, "aria-checked").trim().toLowerCase();
    if (ariaChecked === "true") {
      states.push("checked");
    } else if (ariaChecked === "mixed") {
      states.push("mixed");
    } else if (tag === "INPUT") {
      var t = (getAttr(el, "type") || "").trim().toLowerCase();
      if (t === "checkbox" || t === "radio") {
        if (el.indeterminate) states.push("mixed");
        else if (el.checked) states.push("checked");
      }
    }

    var ariaSelected = getAttr(el, "aria-selected").trim().toLowerCase();
    if (ariaSelected === "true" || (tag === "OPTION" && el.selected)) {
      states.push("selected");
    }

    var ariaExpanded = getAttr(el, "aria-expanded").trim().toLowerCase();
    if (ariaExpanded === "true") {
      states.push("expanded");
    } else if (ariaExpanded === "false") {
      states.push("collapsed");
    } else if (tag === "DETAILS") {
      states.push(el.open ? "expanded" : "collapsed");
    }

    if (el.disabled === true || getAttr(el, "aria-disabled").trim().toLowerCase() === "true") {
      states.push("disabled");
    }

    if (document.activeElement && document.activeElement === el) {
      states.push("focused");
    }

    var ariaPressed = getAttr(el, "aria-pressed").trim().toLowerCase();
    if (ariaPressed === "true") states.push("pressed");
    else if (ariaPressed === "mixed") states.push("mixed");

    if (el.readOnly === true || getAttr(el, "aria-readonly").trim().toLowerCase() === "true") {
      states.push("readonly");
    }
    if (el.required === true || getAttr(el, "aria-required").trim().toLowerCase() === "true") {
      states.push("required");
    }
    var ariaInvalid = getAttr(el, "aria-invalid").trim().toLowerCase();
    if (ariaInvalid && ariaInvalid !== "false") {
      states.push("invalid");
    }
    var ariaCurrent = getAttr(el, "aria-current").trim().toLowerCase();
    if (ariaCurrent && ariaCurrent !== "false") {
      states.push("current");
    }
    return states;
  }

  function computeLevel(el) {
    var ariaLevel = parseInt(getAttr(el, "aria-level"), 10);
    if (ariaLevel > 0) return ariaLevel;
    var tag = el.tagName ? el.tagName.toUpperCase() : "";
    if (/^H[1-6]$/.test(tag)) return parseInt(tag.charAt(1), 10);
    return undefined;
  }

  function computeBounds(el, vpW, vpH) {
    if (!el || typeof el.getBoundingClientRect !== "function" || vpW <= 0 || vpH <= 0) {
      return { x: 0, y: 0, w: 0, h: 0 };
    }
    var rect = el.getBoundingClientRect();
    return {
      x: clampInt(Math.round((rect.left / vpW) * 100), 0, 100, 0),
      y: clampInt(Math.round((rect.top / vpH) * 100), 0, 100, 0),
      w: clampInt(Math.round((rect.width / vpW) * 100), 0, 100, 0),
      h: clampInt(Math.round((rect.height / vpH) * 100), 0, 100, 0)
    };
  }

  function findWithinElement(withinRaw) {
    var root = document.body || document.documentElement;
    if (!root) return null;
    var trimmed = withinRaw.trim();
    var explicitIdOnly = trimmed.charAt(0) === "#";
    var needle = explicitIdOnly ? trimmed.slice(1).trim() : trimmed;
    if (!needle) return null;

    var stack = [root];
    var scanned = 0;
    var roleMatchCandidate = null;
    var colonIdx = !explicitIdOnly ? needle.indexOf(":") : -1;
    var targetRole = colonIdx > 0 ? needle.slice(0, colonIdx).trim().toLowerCase() : "";
    var targetName = colonIdx > 0 ? needle.slice(colonIdx + 1).trim().toLowerCase() : "";

    while (stack.length > 0 && scanned < INSPECT_MAX_SCAN_ELEMENTS) {
      var el = stack.pop();
      scanned += 1;
      if (!el || el.nodeType !== 1 || isElementHidden(el)) continue;

      var aid = getAttr(el, "data-agent-id").trim();
      if (aid && aid === needle) return el;

      if (!roleMatchCandidate && targetRole) {
        var r = computeRole(el);
        if (r === targetRole) {
          var n = computeName(el, r).toLowerCase();
          if (n === targetName) roleMatchCandidate = el;
        }
      }

      var children = el.children;
      if (children) {
        for (var i = children.length - 1; i >= 0; i -= 1) {
          stack.push(children[i]);
        }
      }
    }
    return roleMatchCandidate;
  }

  function buildExpandCommand(appTarget, node, maxDepth) {
    var target = appTarget || appId || "<app>";
    if (node && node.agent_id) {
      return "domios app inspect " + target + " --within " + node.agent_id;
    }
    if (node && node.role && node.name) {
      var safeName = node.name.replace(/"/g, '\\"');
      return "domios app inspect " + target + ' --within "' + node.role + ":" + safeName + '"';
    }
    return "domios app inspect " + target + " --depth " + Math.min(INSPECT_MAX_DEPTH, maxDepth + 4);
  }

  function buildAccessibilitySnapshot(options) {
    var opts = options && typeof options === "object" ? options : {};
    var maxDepth = clampInt(opts.depth, 1, INSPECT_MAX_DEPTH, INSPECT_DEFAULT_DEPTH);
    var maxLines = clampInt(opts.maxLines, 1, INSPECT_MAX_LINES, INSPECT_DEFAULT_MAX_LINES);
    var withinRaw = typeof opts.within === "string" ? opts.within.trim() : "";
    var appTarget = typeof opts.appTarget === "string" && opts.appTarget.trim()
      ? opts.appTarget.trim()
      : (appId || "<app>");

    var vpW = window.innerWidth || (document.documentElement && document.documentElement.clientWidth) || 0;
    var vpH = window.innerHeight || (document.documentElement && document.documentElement.clientHeight) || 0;

    var rootEl = withinRaw ? findWithinElement(withinRaw) : (document.body || document.documentElement);
    if (withinRaw && !rootEl) {
      return {
        url: (window.location.pathname || "/") + (window.location.search || ""),
        title: document.title || "",
        viewport: { width: vpW, height: vpH },
        within: withinRaw,
        matched: false,
        depth: maxDepth,
        max_lines: maxLines,
        truncated: false,
        total_nodes: 0,
        included_nodes: 0,
        warnings: [],
        tree: []
      };
    }

    var warnings = [];
    var scanned = 0;
    var totalNodes = 0;
    var scanCapped = false;

    function collectSemantic(el) {
      if (!el || el.nodeType !== 1 || isElementHidden(el)) return [];
      if (scanned >= INSPECT_MAX_SCAN_ELEMENTS) {
        scanCapped = true;
        return [];
      }
      scanned += 1;

      var tag = el.tagName ? el.tagName.toUpperCase() : "";
      if (isPresentational(el)) {
        return collectSemanticChildren(el);
      }

      var role = computeRole(el);
      var shouldDescend = tag !== "SVG" && !(tag === "SELECT" && role === "combobox");
      var childNodes = shouldDescend ? collectSemanticChildren(el) : [];

      if (!role) {
        return childNodes;
      }

      var name = computeName(el, role);
      var value = computeValue(el, role);
      var states = computeStates(el);
      var level = computeLevel(el);
      var agentId = getAttr(el, "data-agent-id").trim();
      var bounds = computeBounds(el, vpW, vpH);

      if (INTERACTIVE_ROLES[role] && !name && warnings.length < INSPECT_MAX_WARNINGS) {
        var warnMsg =
          "unnamed " + role +
          (agentId ? " #" + agentId : "") +
          " at [" + bounds.x + "%," + bounds.y + "% " + bounds.w + "%x" + bounds.h + "%]";
        var warn = {
          kind: "unnamed_control",
          role: role,
          bounds: bounds,
          message: warnMsg
        };
        if (agentId) warn.agent_id = agentId;
        warnings.push(warn);
      }

      var subtreeSize = 1;
      for (var i = 0; i < childNodes.length; i += 1) {
        subtreeSize += childNodes[i]._subtreeSize;
      }
      totalNodes += 1;

      var entry = {
        role: role,
        bounds: bounds,
        _children: childNodes,
        _subtreeSize: subtreeSize
      };
      if (name) entry.name = name;
      if (value !== undefined) entry.value = value;
      if (states.length > 0) entry.states = states;
      if (level !== undefined) entry.level = level;
      if (agentId) entry.agent_id = agentId;
      return [entry];
    }

    function collectSemanticChildren(parent) {
      var out = [];
      var children = parent.children;
      if (!children) return out;
      for (var i = 0; i < children.length; i += 1) {
        var sub = collectSemantic(children[i]);
        for (var j = 0; j < sub.length; j += 1) {
          out.push(sub[j]);
        }
      }
      return out;
    }

    var rawRoots = rootEl ? collectSemantic(rootEl) : [];
    var remaining = maxLines;
    var includedNodes = 0;
    var truncated = scanCapped;
    var rootFolded = null;

    function projectList(list, depth, parentOut) {
      var projected = [];
      for (var i = 0; i < list.length; i += 1) {
        var item = list[i];
        if (remaining <= 0) {
          var omitted = 0;
          for (var j = i; j < list.length; j += 1) {
            omitted += list[j]._subtreeSize;
          }
          truncated = true;
          var foldInfo = {
            count: omitted,
            expand: buildExpandCommand(appTarget, parentOut, maxDepth)
          };
          if (parentOut) {
            parentOut.folded = foldInfo;
          } else {
            rootFolded = foldInfo;
          }
          break;
        }

        remaining -= 1;
        includedNodes += 1;
        var outNode = {
          role: item.role,
          bounds: item.bounds
        };
        if (item.name) outNode.name = item.name;
        if (item.value !== undefined) outNode.value = item.value;
        if (item.states) outNode.states = item.states;
        if (item.level !== undefined) outNode.level = item.level;
        if (item.agent_id) outNode.agent_id = item.agent_id;

        if (item._children.length > 0) {
          if (depth >= maxDepth) {
            truncated = true;
            outNode.folded = {
              count: item._subtreeSize - 1,
              expand: buildExpandCommand(appTarget, outNode, maxDepth)
            };
          } else {
            var kids = projectList(item._children, depth + 1, outNode);
            if (kids.length > 0) {
              outNode.children = kids;
            }
          }
        }
        projected.push(outNode);
      }
      return projected;
    }

    var tree = projectList(rawRoots, 1, null);
    var snapshot = {
      url: (window.location.pathname || "/") + (window.location.search || ""),
      title: document.title || "",
      viewport: { width: vpW, height: vpH },
      within: withinRaw || null,
      matched: true,
      depth: maxDepth,
      max_lines: maxLines,
      truncated: truncated,
      total_nodes: totalNodes,
      included_nodes: includedNodes,
      warnings: warnings,
      tree: tree
    };
    if (rootFolded) {
      snapshot.folded = rootFolded;
    }

    function countTreeNodes(nodes) {
      var total = 0;
      for (var i = 0; i < nodes.length; i += 1) {
        total += 1;
        if (nodes[i].children) total += countTreeNodes(nodes[i].children);
      }
      return total;
    }

    while (snapshot.tree.length > 0 && JSON.stringify(snapshot).length > INSPECT_MAX_PAYLOAD_BYTES) {
      var dropped = snapshot.tree.pop();
      var droppedCount = countTreeNodes([dropped]);
      snapshot.included_nodes = Math.max(0, snapshot.included_nodes - droppedCount);
      snapshot.truncated = true;
      var prevCount = snapshot.folded ? snapshot.folded.count : 0;
      snapshot.folded = {
        count: prevCount + droppedCount,
        expand: buildExpandCommand(appTarget, null, maxDepth)
      };
    }

    return snapshot;
  }

  window.addEventListener("keydown", function (e) {
    if (!e || e.repeat || e.code !== "KeyA" || !e.shiftKey || e.altKey) return;
    var nav = window.navigator;
    var isMac = Boolean(nav && /Mac|iPhone|iPad/.test(nav.platform || ""));
    var matches = isMac ? (e.metaKey && !e.ctrlKey) : (e.ctrlKey && !e.metaKey);
    if (!matches) return;
    e.preventDefault();
    post({ protocol: PROTOCOL, type: "domios:ask-shortcut" });
  }, true);

  function handleHostMessageData(data) {
    if (!data || typeof data !== "object") return;
    if (data.protocol && data.protocol !== PROTOCOL) return;
    if (data.type === "domios:init") {
      if (typeof data.appId === "string") {
        appId = data.appId;
        api.appId = appId;
      }
      if (typeof data.title === "string") {
        api.title = data.title;
      }
      if (data.controllerTabId !== undefined) {
        api.controllerTabId = data.controllerTabId;
      }
      if (Array.isArray(data.openHandles)) {
        api.openHandles = data.openHandles.slice();
      }
      if (data.state !== undefined) {
        api.state = data.state;
      }
      if (typeof data.isRemoteMesh === "boolean") {
        api.isRemoteMesh = data.isRemoteMesh;
      }
      if (typeof data.isDesktop === "boolean") {
        isDesktopHost = data.isDesktop;
      }
      if (data.embed && typeof data.embed === "object") {
        api.isEmbed = true;
        api.embed = data.embed;
        embedListeners.slice().forEach(function (cb) {
          try { cb(api.embed); } catch (_) {}
        });
      }
      if (data.theme && typeof data.theme === "object") {
        applyTheme(data.theme);
      }
      // The host resets the lease for every new document; restate one taken before init.
      if (keepAliveLease) {
        post({ protocol: PROTOCOL, type: "domios:keepalive", active: true });
      }
    } else if (data.type === "domios:theme") {
      applyTheme(data.theme);
    } else if (data.type === "theme") {
      applyTheme({ mode: data.theme, vars: data.vars });
    } else if (data.type === "domios:inspect") {
      var reqId = typeof data.requestId === "string" ? data.requestId : "";
      if (!reqId) return;
      try {
        var snap = buildAccessibilitySnapshot({
          within: data.within,
          depth: data.depth,
          maxLines: data.maxLines,
          appTarget: data.appTarget
        });
        post({
          protocol: PROTOCOL,
          type: "domios:inspect-result",
          requestId: reqId,
          ok: true,
          snapshot: snap
        });
      } catch (err) {
        post({
          protocol: PROTOCOL,
          type: "domios:inspect-result",
          requestId: reqId,
          ok: false,
          error: err && err.message ? String(err.message) : "inspect_failed"
        });
      }
    } else if (data.type === "domios:reveal-result") {
      var rid = data.id;
      var resolver = rid != null ? pendingReveals[rid] : null;
      if (resolver) {
        delete pendingReveals[rid];
        if (data.ok === true) {
          resolver({ ok: true });
        } else {
          resolver({
            ok: false,
            error: typeof data.error === "string" ? data.error : "reveal_failed",
            message: typeof data.message === "string" ? data.message : "Unable to reveal path"
          });
        }
      }
    } else if (data.type === "domios:open-app-result") {
      var oid = data.id;
      var openResolver = oid != null ? pendingOpenApps[oid] : null;
      if (openResolver) {
        delete pendingOpenApps[oid];
        if (data.ok === true) {
          openResolver({
            ok: true,
            appId: typeof data.appId === "string" ? data.appId : undefined,
            slug: typeof data.slug === "string" ? data.slug : undefined,
            reused: data.reused === true,
            handle: typeof data.handle === "string" ? data.handle : "open"
          });
        } else {
          var refusal = {
            ok: false,
            error: typeof data.error === "string" ? data.error : "open_app_failed",
            message: typeof data.message === "string" ? data.message : "Unable to open app"
          };
          if (typeof data.installHint === "string" && data.installHint) {
            refusal.installHint = data.installHint;
          }
          openResolver(refusal);
        }
      }
    } else if (data.type === "domios:drag") {
      emitDrag({
        phase: data.phase === "enter" || data.phase === "over" ? data.phase : "leave",
        x: typeof data.x === "number" ? data.x : undefined,
        y: typeof data.y === "number" ? data.y : undefined,
        count: typeof data.count === "number" ? data.count : 0,
        kinds: Array.isArray(data.kinds) ? data.kinds.slice() : []
      });
    } else if (data.type === "domios:files") {
      var filesPayload = {
        ok: data.ok === true,
        source: typeof data.source === "string" ? data.source : "host-inbox",
        x: typeof data.x === "number" ? data.x : undefined,
        y: typeof data.y === "number" ? data.y : undefined,
        dropId: typeof data.dropId === "string" ? data.dropId : undefined,
        files: Array.isArray(data.files) ? data.files.slice() : []
      };
      if (data.ok !== true) {
        filesPayload.error = typeof data.error === "string" ? data.error : "drop_failed";
        filesPayload.message = typeof data.message === "string" ? data.message : "File drop failed";
        if (typeof data.totalBytes === "number") filesPayload.totalBytes = data.totalBytes;
        if (typeof data.maxBytes === "number") filesPayload.maxBytes = data.maxBytes;
      }
      emitFiles(filesPayload);
    } else if (data.type === "domios:files-progress") {
      emitFilesProgress({
        dropId: typeof data.dropId === "string" ? data.dropId : "",
        phase: typeof data.phase === "string" ? data.phase : "copying",
        fileIndex: typeof data.fileIndex === "number" ? data.fileIndex : 0,
        fileCount: typeof data.fileCount === "number" ? data.fileCount : 0,
        fileName: typeof data.fileName === "string" ? data.fileName : "",
        bytesCopied: typeof data.bytesCopied === "number" ? data.bytesCopied : 0,
        totalBytes: typeof data.totalBytes === "number" ? data.totalBytes : 0,
        fileBytesCopied: typeof data.fileBytesCopied === "number" ? data.fileBytesCopied : 0,
        fileTotalBytes: typeof data.fileTotalBytes === "number" ? data.fileTotalBytes : 0
      });
    } else if (data.type === "domios:message") {
      var handleName = typeof data.handle === "string" && data.handle ? data.handle : null;
      var meta = {
        handle: handleName,
        senderTabId: typeof data.sender_tab_id === "string" ? data.sender_tab_id : null,
        senderTabTitle: typeof data.sender_tab_title === "string" ? data.sender_tab_title : null
      };
      messageListeners.slice().forEach(function (cb) {
        try { cb(data.payload, meta); } catch (_) {}
      });
      if (handleName) {
        var deliveredToHandle = false;
        var exact = handleListeners[handleName];
        if (exact && exact.length > 0) {
          deliveredToHandle = true;
          exact.slice().forEach(function (cb) {
            try { cb(data.payload, meta); } catch (_) {}
          });
        }
        var wild = handleListeners["*"];
        if (wild && wild.length > 0) {
          deliveredToHandle = true;
          wild.slice().forEach(function (cb) {
            try { cb(data.payload, meta); } catch (_) {}
          });
        }
        if (!deliveredToHandle) {
          var queue = pendingHandleMessages[handleName];
          if (!queue) {
            queue = [];
            pendingHandleMessages[handleName] = queue;
          }
          if (queue.length >= MAX_PENDING_HANDLE_MESSAGES) {
            queue.shift();
          }
          queue.push({ payload: data.payload, meta: meta });
        }
      }
    }
  }

  window.addEventListener("message", function (event) {
    if (isRemoteFrame) return;
    if (event.source !== window.parent) return;
    if (!isHostOrigin(event.origin)) return;
    hostOrigin = event.origin;
    handleHostMessageData(event.data);
  });

  var api = {
    __bridgeReady: true,
    protocol: PROTOCOL,
    appId: appId,
    appBasePath: appBasePath,
    apiUrl: function (rel) {
      var clean = typeof rel === "string" ? rel.replace(/^\/+|^(?:api\/)+/g, "") : "";
      return appBasePath + "api/" + clean;
    },
    isEmbed: Boolean(initialEmbed),
    embed: initialEmbed,
    title: null,
    controllerTabId: null,
    openHandles: [],
    state: null,
    isRemoteMesh: false,
    theme: currentTheme,
    getTheme: function () {
      return snapshotTheme();
    },
    embedState: function (snapshot) {
      if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return;
      post({ protocol: PROTOCOL, type: "domios:embed-state", snapshot: snapshot });
    },
    setEmbedSnapshot: function (snapshot) {
      if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return;
      post({ protocol: PROTOCOL, type: "domios:embed-state", snapshot: snapshot });
    },
    resize: function (heightPx) {
      if (typeof heightPx !== "number" || !isFinite(heightPx)) return;
      post({ protocol: PROTOCOL, type: "domios:resize", height: Math.round(heightPx) });
    },
    onEmbedInit: function (cb) {
      if (typeof cb !== "function") return function () {};
      embedListeners.push(cb);
      if (api.embed) {
        try { cb(api.embed); } catch (_) {}
      }
      return function () {
        var idx = embedListeners.indexOf(cb);
        if (idx >= 0) embedListeners.splice(idx, 1);
      };
    },
    ready: function () {
      post({ protocol: PROTOCOL, type: "domios:ready" });
    },
    sendToAgent: function (text) {
      post({ protocol: PROTOCOL, type: "domios:send", text: String(text) });
    },
    // Hidden apps stop rendering. Hold this lease only while work must run at full timer rate
    // when hidden (an export, an audio scheduler); release it when done.
    keepAliveWhenHidden: function (active) {
      keepAliveLease = active !== false;
      return post({ protocol: PROTOCOL, type: "domios:keepalive", active: keepAliveLease });
    },
    action: function (action, payload) {
      post({ protocol: PROTOCOL, type: "domios:action", action: String(action), payload: payload });
    },
    revealPath: function (path) {
      return new Promise(function (resolve) {
        if (typeof path !== "string" || !path.trim()) {
          resolve({ ok: false, error: "invalid_path", message: "A non-empty file path is required" });
          return;
        }
        var id = nextRevealId++;
        pendingReveals[id] = resolve;
        if (!post({ protocol: PROTOCOL, type: "domios:reveal", id: id, path: path })) {
          delete pendingReveals[id];
          resolve({ ok: false, error: "reveal_unavailable", message: "Domios host bridge is unavailable" });
        }
      });
    },
    openApp: function (slug, options) {
      return new Promise(function (resolve) {
        if (typeof slug !== "string" || !slug.trim()) {
          resolve({ ok: false, error: "invalid_request", message: "A non-empty target app slug is required" });
          return;
        }
        var opts = options && typeof options === "object" ? options : null;
        var objectId = opts && typeof opts.object === "string" ? opts.object.trim() : "";
        if (!objectId) {
          resolve({ ok: false, error: "invalid_request", message: "A non-empty object identifier is required" });
          return;
        }
        var id = nextOpenAppId++;
        pendingOpenApps[id] = resolve;
        var frame = {
          protocol: PROTOCOL,
          type: "domios:open-app",
          id: id,
          slug: slug.trim(),
          object: objectId
        };
        if (opts && typeof opts.handle === "string" && opts.handle.trim()) {
          frame.handle = opts.handle.trim();
        }
        if (opts && opts.payload !== undefined) {
          frame.payload = opts.payload;
        }
        if (!post(frame)) {
          delete pendingOpenApps[id];
          resolve({ ok: false, error: "open_app_unavailable", message: "Domios host bridge is unavailable" });
        }
      });
    },
    setState: function (state) {
      api.state = state;
      post({ protocol: PROTOCOL, type: "domios:state", state: state });
    },
    onDrag: function (cb) {
      if (typeof cb !== "function") return function () {};
      dragListeners.push(cb);
      ensureHtml5DropListeners();
      return function () {
        var idx = dragListeners.indexOf(cb);
        if (idx >= 0) dragListeners.splice(idx, 1);
      };
    },
    onFiles: function (cb) {
      if (typeof cb !== "function") return function () {};
      fileListeners.push(cb);
      ensureHtml5DropListeners();
      return function () {
        var idx = fileListeners.indexOf(cb);
        if (idx >= 0) fileListeners.splice(idx, 1);
      };
    },
    onFilesProgress: function (cb) {
      if (typeof cb !== "function") return function () {};
      fileProgressListeners.push(cb);
      return function () {
        var idx = fileProgressListeners.indexOf(cb);
        if (idx >= 0) fileProgressListeners.splice(idx, 1);
      };
    },
    onMessage: function (cb) {
      if (typeof cb !== "function") return function () {};
      messageListeners.push(cb);
      return function () {
        var idx = messageListeners.indexOf(cb);
        if (idx >= 0) messageListeners.splice(idx, 1);
      };
    },
    onHandle: function (name, cb) {
      var key = typeof name === "string" ? name.trim().toLowerCase() : "";
      if (!key || typeof cb !== "function") return function () {};
      if (!handleListeners[key]) handleListeners[key] = [];
      handleListeners[key].push(cb);
      if (key === "*") {
        Object.keys(pendingHandleMessages).forEach(function (queuedKey) {
          var queued = pendingHandleMessages[queuedKey];
          delete pendingHandleMessages[queuedKey];
          if (queued && queued.length) {
            queued.forEach(function (item) {
              try { cb(item.payload, item.meta); } catch (_) {}
            });
          }
        });
      } else if (pendingHandleMessages[key]) {
        var pending = pendingHandleMessages[key];
        delete pendingHandleMessages[key];
        pending.forEach(function (item) {
          try { cb(item.payload, item.meta); } catch (_) {}
        });
      }
      return function () {
        var list = handleListeners[key];
        if (!list) return;
        var idx = list.indexOf(cb);
        if (idx >= 0) list.splice(idx, 1);
        if (list.length === 0) delete handleListeners[key];
      };
    },
    onTheme: function (cb) {
      if (typeof cb !== "function") return function () {};
      themeListeners.push(cb);
      if (hasTheme) {
        try { cb(snapshotTheme()); } catch (_) {}
      }
      return function () {
        var idx = themeListeners.indexOf(cb);
        if (idx >= 0) themeListeners.splice(idx, 1);
      };
    }
  };

  var isDesktopHost = false;

  function ensureExternalRel(anchor) {
    var existing = (anchor.getAttribute("rel") || "").trim();
    var tokens = existing ? existing.split(/\s+/) : [];
    var lower = tokens.map(function (t) { return t.toLowerCase(); });
    if (lower.indexOf("noopener") === -1) tokens.push("noopener");
    if (lower.indexOf("noreferrer") === -1) tokens.push("noreferrer");
    anchor.setAttribute("rel", tokens.join(" "));
  }

  function findClickedAnchor(event) {
    if (typeof event.composedPath === "function") {
      var path = event.composedPath();
      for (var i = 0; i < path.length; i += 1) {
        var node = path[i];
        if (
          node &&
          node.nodeType === 1 &&
          typeof node.tagName === "string" &&
          node.tagName.toLowerCase() === "a" &&
          typeof node.hasAttribute === "function" &&
          node.hasAttribute("href")
        ) {
          return node;
        }
      }
    }
    var target = event.target;
    return target && typeof target.closest === "function" ? target.closest("a[href]") : null;
  }

  // Bubble phase on window so any app handler calling preventDefault() runs first and wins.
  // Synchronously calls window.open on trusted clicks because WebView2 drops native <a target="_blank" rel="noopener">.
  function handleExternalAnchorClick(event) {
    if (event.defaultPrevented) return;
    if (event.type === "click" && event.button !== 0) return;
    if (event.type === "auxclick" && event.button !== 1) return;
    var anchor = findClickedAnchor(event);
    if (!anchor || anchor.hasAttribute("download")) return;
    var rawHref = (anchor.getAttribute("href") || "").trim();
    if (!rawHref || rawHref.charAt(0) === "#") return;
    var parsed;
    try {
      parsed = new URL(rawHref, window.location.href);
    } catch (_) {
      return;
    }
    var proto = parsed.protocol;
    var docOrigin = deriveFrameParentOrigin() || window.location.origin;
    var sameApp = parsed.origin === docOrigin && (!isAppFramePath || parsed.pathname.indexOf(appBasePath) === 0);
    var isExternalHttp = (proto === "http:" || proto === "https:") && !sameApp;
    var isProtocolLink = proto === "mailto:" || proto === "tel:";
    if (!isExternalHttp && !isProtocolLink) return;
    if (event.type === "click") {
      var sel = window.getSelection && window.getSelection();
      if (sel && !sel.isCollapsed && sel.toString().length > 0) {
        event.preventDefault();
        return;
      }
    }
    if (isProtocolLink && !isDesktopHost) {
      anchor.removeAttribute("target");
      return;
    }
    var currentTarget = (anchor.getAttribute("target") || "").trim().toLowerCase();
    if (currentTarget !== "_blank") {
      anchor.setAttribute("target", "_blank");
    }
    ensureExternalRel(anchor);
    if (event.isTrusted) {
      event.preventDefault();
      window.open(parsed.href, "_blank", "noopener,noreferrer");
    }
  }

  window.addEventListener("click", handleExternalAnchorClick, false);
  window.addEventListener("auxclick", handleExternalAnchorClick, false);

  function initOpaqueBridgePort() {
    if (!isRemoteFrame || !window.parent || window.parent === window) return;
    if (typeof MessageChannel !== "function") return;
    var parentTarget = deriveFrameParentOrigin() || knownHostOrigin() || (HOST_ORIGINS.length > 0 ? HOST_ORIGINS[0] : null);
    if (!parentTarget) return;
    var channel = new MessageChannel();
    opaquePort = channel.port1;
    opaquePort.onmessage = function (ev) {
      handleHostMessageData(ev.data);
    };
    if (typeof opaquePort.start === "function") opaquePort.start();
    try {
      window.parent.postMessage(
        { protocol: PROTOCOL, type: "domios:bridge-port", frameNonce: FRAME_NONCE },
        parentTarget,
        [channel.port2]
      );
    } catch (_) {
      try { opaquePort.close(); } catch (_) {}
      opaquePort = null;
    }
  }

  initOpaqueBridgePort();

  window.domios = api;
  window.domiosApp = api;
})();
