use axum::{
    http::{header, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
};

pub const BRIDGE_SCRIPT_PATH: &str = "/__domios/bridge.js";
const BRIDGE_SCRIPT_TAG: &str = "<script src=\"/__domios/bridge.js\"></script>";

pub const BRIDGE_JS: &str = r#"(function () {
  if (window.domios && window.domios.__bridgeReady) return;
  var PROTOCOL = "domios.app/1";
  var pathMatch = /^\/(?:apps|mesh-apps\/[^/]+)\/([^/]+)/.exec(window.location.pathname || "");
  var appId = pathMatch ? decodeURIComponent(pathMatch[1]) : null;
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

  function post(message) {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage(message, "*");
      return true;
    }
    return false;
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
      emitFiles({ ok: true, source: "html5", files: list });
    });
  }

  window.addEventListener("message", function (event) {
    if (event.source !== window.parent) return;
    var data = event.data;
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
      if (data.theme && typeof data.theme === "object") {
        applyTheme(data.theme);
      }
    } else if (data.type === "domios:theme") {
      applyTheme(data.theme);
    } else if (data.type === "theme") {
      applyTheme({ mode: data.theme, vars: data.vars });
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
  });

  var api = {
    __bridgeReady: true,
    protocol: PROTOCOL,
    appId: appId,
    title: null,
    controllerTabId: null,
    openHandles: [],
    state: null,
    isRemoteMesh: false,
    theme: currentTheme,
    getTheme: function () {
      return snapshotTheme();
    },
    ready: function () {
      post({ protocol: PROTOCOL, type: "domios:ready" });
    },
    sendToAgent: function (text) {
      post({ protocol: PROTOCOL, type: "domios:send", text: String(text) });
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

  window.domios = api;
  window.domiosApp = api;
})();
"#;

pub(super) async fn serve_bridge_js() -> Response {
    let mut response = (StatusCode::OK, BRIDGE_JS).into_response();
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/javascript; charset=utf-8"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    response
}

pub fn inject_bridge_script(html: &str) -> String {
    if html.contains(BRIDGE_SCRIPT_PATH) {
        return html.to_string();
    }
    let lower = html.to_ascii_lowercase();
    if let Some(pos) = lower.find("</head>") {
        let mut out = String::with_capacity(html.len() + BRIDGE_SCRIPT_TAG.len());
        out.push_str(&html[..pos]);
        out.push_str(BRIDGE_SCRIPT_TAG);
        out.push_str(&html[pos..]);
        out
    } else {
        let mut out = String::with_capacity(html.len() + BRIDGE_SCRIPT_TAG.len());
        out.push_str(BRIDGE_SCRIPT_TAG);
        out.push_str(html);
        out
    }
}
