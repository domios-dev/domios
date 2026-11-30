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
    }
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
      if (data.theme && typeof data.theme === "object") {
        applyTheme(data.theme);
      }
    } else if (data.type === "domios:theme") {
      applyTheme(data.theme);
    } else if (data.type === "theme") {
      applyTheme({ mode: data.theme, vars: data.vars });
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
        var exact = handleListeners[handleName];
        if (exact) {
          exact.slice().forEach(function (cb) {
            try { cb(data.payload, meta); } catch (_) {}
          });
        }
        var wild = handleListeners["*"];
        if (wild) {
          wild.slice().forEach(function (cb) {
            try { cb(data.payload, meta); } catch (_) {}
          });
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
    setState: function (state) {
      api.state = state;
      post({ protocol: PROTOCOL, type: "domios:state", state: state });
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
