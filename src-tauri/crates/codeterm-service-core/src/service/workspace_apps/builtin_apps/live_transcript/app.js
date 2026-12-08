(function () {
  var root = document.getElementById("app");
  if (!root) return;

  var IS_MAC = /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || "");
  var TRIGGER_HOTKEY = IS_MAC ? "\u2318\u21e7\u21b5" : "Ctrl+Shift+\u21b5";
  var MODES = [
    { value: "wake_word", label: "Wake word" },
    { value: "direct_batch", label: "Auto" },
    { value: "manual", label: "Manual (Trigger)" }
  ];
  var MODE_LABEL = {
    wake_word: "Wake word",
    direct_batch: "Auto",
    manual: "Manual (Trigger)"
  };
  var ACTIVITY_LABEL = {
    idle: "Watching",
    reviewing: "Reviewing\u2026",
    stuck: "Stalled",
    unavailable: "Unavailable",
    needs_attachment: "Needs attachment",
    detached: "Detached"
  };

  var state = {
    snapshot: null,
    snapshotEpoch: null,
    lastSnapshotVersion: 0,
    view: "text",
    selected: new Set(),
    expandedRemarks: new Set(),
    expandedDetails: null,
    routeErrorDetailsOpen: false,
    expandedSentText: new Set(),
    panelThoughts: null,
    receiptThoughts: null,
    thoughtsData: Object.create(null),
    manualSetupOpen: false,
    manualDraft: { trigger: null, provider: null, model: null },
    settingsDraft: { trigger: null, externalTab: null, provider: null, model: null },
    localFeedback: null,
    followTail: true,
    savedScrollTop: 0,
    scrollRestorePending: false
  };

  var docScrollEl = null;

  function sendAction(name, payload) {
    if (window.domios && typeof window.domios.action === "function") {
      window.domios.action("live_transcript:" + name, payload || {});
    }
  }

  function svgEl(paths, size) {
    var ns = "http://www.w3.org/2000/svg";
    var svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", String(size || 14));
    svg.setAttribute("height", String(size || 14));
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    paths.forEach(function (spec) {
      var node = document.createElementNS(ns, spec.tag || "path");
      Object.keys(spec).forEach(function (k) {
        if (k !== "tag") node.setAttribute(k, String(spec[k]));
      });
      svg.appendChild(node);
    });
    return svg;
  }

  var ICONS = {
    sliders: function () {
      return svgEl([
        { tag: "line", x1: 21, x2: 14, y1: 4, y2: 4 },
        { tag: "line", x1: 10, x2: 3, y1: 4, y2: 4 },
        { tag: "line", x1: 21, x2: 12, y1: 12, y2: 12 },
        { tag: "line", x1: 8, x2: 3, y1: 12, y2: 12 },
        { tag: "line", x1: 21, x2: 16, y1: 20, y2: 20 },
        { tag: "line", x1: 12, x2: 3, y1: 20, y2: 20 },
        { tag: "line", x1: 14, x2: 14, y1: 2, y2: 6 },
        { tag: "line", x1: 8, x2: 8, y1: 10, y2: 14 },
        { tag: "line", x1: 16, x2: 16, y1: 18, y2: 22 }
      ], 14);
    },
    audioLines: function (size) {
      return svgEl([
        { d: "M2 10v3" }, { d: "M6 6v11" }, { d: "M10 3v18" },
        { d: "M14 8v7" }, { d: "M18 5v13" }, { d: "M22 10v3" }
      ], size || 18);
    },
    mic: function () {
      return svgEl([
        { d: "M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" },
        { d: "M19 10v2a7 7 0 0 1-14 0v-2" },
        { tag: "line", x1: 12, x2: 12, y1: 19, y2: 22 }
      ], 13);
    },
    pause: function () {
      return svgEl([
        { tag: "rect", x: 14, y: 4, width: 4, height: 16, rx: 1 },
        { tag: "rect", x: 6, y: 4, width: 4, height: 16, rx: 1 }
      ], 13);
    },
    send: function () {
      return svgEl([
        { d: "m22 2-7 20-4-9-9-4Z" },
        { d: "M22 2 11 13" }
      ], 13);
    },
    refresh: function () {
      return svgEl([
        { d: "M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" },
        { d: "M21 3v5h-5" },
        { d: "M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" },
        { d: "M8 16H3v5" }
      ], 13);
    },
    copy: function () {
      return svgEl([
        { tag: "rect", width: 14, height: 14, x: 8, y: 8, rx: 2, ry: 2 },
        { d: "M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" }
      ], 13);
    },
    download: function () {
      return svgEl([
        { d: "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" },
        { tag: "polyline", points: "7 10 12 15 17 10" },
        { tag: "line", x1: 12, x2: 12, y1: 15, y2: 3 }
      ], 13);
    },
    corner: function () {
      return svgEl([
        { tag: "polyline", points: "15 10 20 15 15 20" },
        { d: "M4 4v7a4 4 0 0 0 4 4h12" }
      ], 12);
    },
    close: function () {
      return svgEl([
        { d: "M18 6 6 18" },
        { d: "m6 6 12 12" }
      ], 13);
    },
    chevDown: function () { return svgEl([{ d: "m6 9 6 6 6-6" }], 12); },
    chevRight: function () { return svgEl([{ d: "m9 18 6-6-6-6" }], 12); },
    chevUp: function () { return svgEl([{ d: "m18 15-6-6-6 6" }], 12); },
    chevronsDown: function () { return svgEl([{ d: "m7 6 5 5 5-5" }, { d: "m7 13 5 5 5-5" }], 12); }
  };

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v === undefined || v === null || v === false) return;
        if (k === "className") node.className = v;
        else if (k === "text") node.textContent = String(v);
        else if (k === "onClick") node.addEventListener("click", v);
        else if (k === "onChange") node.addEventListener("change", v);
        else if (k === "checked") node.checked = Boolean(v);
        else if (k === "disabled") node.disabled = Boolean(v);
        else if (k === "value") node.value = String(v);
        else node.setAttribute(k, v === true ? "" : String(v));
      });
    }
    if (children) {
      (Array.isArray(children) ? children : [children]).forEach(function (child) {
        if (child === null || child === undefined || child === false) return;
        if (typeof child === "string") node.appendChild(document.createTextNode(child));
        else node.appendChild(child);
      });
    }
    return node;
  }

  function formatTime(ms, withSeconds) {
    try {
      return new Date(ms).toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
        second: withSeconds ? "2-digit" : undefined,
        hourCycle: "h23"
      });
    } catch (_) {
      return "";
    }
  }

  function conciergeSummary(router, trigger) {
    var provider = router && router.provider === "local" ? "Local" : (router && router.provider);
    var identity = [provider, router && router.model].filter(Boolean).join(" / ");
    return [identity, MODE_LABEL[trigger] || trigger].filter(Boolean).join(" \u00b7 ");
  }

  function resolveConciergeSelection(readiness, router, draft) {
    var providers = (readiness && readiness.router && readiness.router.providers) || [];
    var provider = draft.provider || (router && router.provider) || (providers[0] && providers[0].id) || "";
    var catalog = providers.find(function (p) { return p.id === provider; });
    var model = draft.model !== null && draft.model !== undefined
      ? draft.model
      : ((provider === (router && router.provider) ? router.model : null) || (catalog && catalog.defaultModel) || "");
    var providerOptions = providers.map(function (p) { return { value: p.id, label: p.displayName }; });
    if (provider && !catalog) providerOptions.unshift({ value: provider, label: provider });
    var modelsSet = new Set(catalog && catalog.models ? catalog.models : []);
    if (catalog && catalog.defaultModel) modelsSet.add(catalog.defaultModel);
    if (model) modelsSet.add(model);
    var modelOptions = [{ value: "", label: "Provider default" }];
    modelsSet.forEach(function (m) { modelOptions.push({ value: m, label: m }); });
    return { provider: provider, model: model, providerOptions: providerOptions, modelOptions: modelOptions };
  }

  function selectedSpeechRows(snap) {
    var rows = (snap && snap.rows) || [];
    return rows.filter(function (row) {
      return row.content && row.content.kind === "speech" && state.selected.has(row.seq);
    });
  }

  function contiguousSpeechRange(rows) {
    if (!rows.length) return null;
    var first = rows[0].seq;
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].seq !== first + i) return null;
    }
    return { fromSeq: first, toSeq: first + rows.length - 1 };
  }

  function togglePassage(segments) {
    var allChecked = segments.every(function (s) { return state.selected.has(s.seq); });
    segments.forEach(function (s) {
      if (allChecked) state.selected.delete(s.seq);
      else state.selected.add(s.seq);
    });
    state.localFeedback = null;
    render();
  }

  function exportSelected(text) {
    if (!text) return;
    var url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
    var a = document.createElement("a");
    a.href = url;
    a.download = "live-transcript.txt";
    document.body.appendChild(a);
    try { a.click(); } finally {
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
    }
  }

  function copySelected(text) {
    if (!text) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () {
        state.localFeedback = "Copied.";
        render();
      }).catch(function () {
        state.localFeedback = "Copy unavailable.";
        render();
      });
    }
  }

  function thoughtsCacheKey(epoch, forwardId) {
    return forwardId ? epoch + ":" + forwardId : epoch;
  }

  function openThoughts(epoch, offset, forwardId) {
    var off = typeof offset === "number" ? offset : 0;
    var key = thoughtsCacheKey(epoch, forwardId);
    state.thoughtsData[key] = { loading: true, offset: off, items: [], nextOffset: null, error: null };
    var payload = { epoch: epoch, offset: off };
    if (forwardId) payload.forwardId = forwardId;
    sendAction("load_thoughts", payload);
    render();
  }

  function renderSelect(id, label, options, value, disabled, onChange) {
    var sel = el("select", {
      id: id,
      className: "lt-select",
      "aria-label": label,
      disabled: disabled,
      onChange: function (e) { onChange(e.target.value); }
    }, options.map(function (opt) {
      var o = el("option", { value: opt.value, text: opt.label, disabled: opt.unavailable });
      if (opt.value === value) o.selected = true;
      return o;
    }));
    return el("div", { className: "lt-field" }, [
      el("label", { for: id, text: label }),
      sel
    ]);
  }

  function renderThoughts(epoch, rationale, onClose, forwardId) {
    var key = thoughtsCacheKey(epoch, forwardId);
    var data = state.thoughtsData[key] || { loading: true, offset: 0, items: [], nextOffset: null, error: null };
    var header = el("div", { className: "lt-toolbar" }, [
      el("strong", { text: epoch === "local" ? "Concierge decisions" : "Thoughts" }),
      el("button", {
        type: "button",
        className: "lt-ghost",
        text: "Refresh Thoughts",
        onClick: function () { openThoughts(epoch, data.offset, forwardId); }
      }),
      el("button", {
        type: "button",
        className: "lt-ghost lt-paging-end",
        "aria-label": "Close Thoughts",
        text: "Close",
        onClick: onClose
      })
    ]);
    var body = el("div", { className: "lt-thoughts-scroll" });
    if (data.loading) {
      body.appendChild(el("p", { className: "lt-muted", text: "Reading Thoughts\u2026" }));
    } else if (data.error) {
      body.appendChild(el("p", { role: "status", className: "lt-muted", text: "Reasoning unavailable. " + data.error }));
    } else if (epoch === "local" && data.items.length === 0) {
      body.appendChild(el("p", { role: "status", className: "lt-muted", text: "No Concierge decisions recorded yet." }));
    } else {
      var hasInsight = data.items.some(function (item) {
        return (item.type === "thinking" || item.type === "decision") && item.content && item.content.trim();
      });
      if (!hasInsight) {
        body.appendChild(el("p", { role: "status", className: "lt-muted", text: "Provider-published reasoning is unavailable on this page." }));
      }
      data.items.forEach(function (item) {
        var card = el("div", { className: "lt-thought-card" });
        card.appendChild(el("span", { className: "lt-thought-label", text: item.label || item.type }));
        if (item.summary && item.content && item.summary !== item.content) {
          card.appendChild(el("span", { className: "lt-muted", text: item.summary }));
        }
        card.appendChild(el("span", { className: "lt-thought-body", text: item.content || item.summary || "" }));
        body.appendChild(card);
      });
    }
    var section = el("section", { className: "lt-thoughts", "aria-label": "Thoughts inspector" }, [
      header,
      rationale ? el("p", { className: "lt-rationale", text: rationale }) : null,
      body
    ]);
    if (!data.loading && (data.offset > 0 || data.nextOffset !== null)) {
      var pageSize = (state.snapshot && state.snapshot.thoughtsPageSize) || 40;
      section.appendChild(el("div", { className: "lt-toolbar lt-paging" }, [
        el("button", {
          type: "button",
          className: "lt-ghost",
          disabled: data.offset === 0,
          text: "Previous Thoughts",
          onClick: function () { openThoughts(epoch, Math.max(0, data.offset - pageSize), forwardId); }
        }),
        el("button", {
          type: "button",
          className: "lt-ghost",
          disabled: data.nextOffset === null,
          text: "Next Thoughts",
          onClick: function () { if (data.nextOffset !== null) openThoughts(epoch, data.nextOffset, forwardId); }
        })
      ]));
    }
    return section;
  }

  function renderReceipt(fwd, isLocal) {
    var expanded = state.expandedDetails === fwd.forwardId;
    var thoughtsOpen = state.receiptThoughts === fwd.forwardId;
    var markedWrong = fwd.feedback === "wrong_send";
    var receiptEpoch = fwd.epochId || (isLocal ? "local" : null);
    var receiptForwardId = fwd.epochId ? null : fwd.forwardId;
    var line = el("div", { className: "lt-receipt" }, [
      ICONS.corner(),
      el("span", null, [
        "Sent to ",
        el("button", {
          type: "button",
          className: "lt-receipt-target",
          text: fwd.targetTitle || fwd.targetTabId,
          onClick: function () { sendAction("focus_tab", { tabId: fwd.targetTabId }); }
        })
      ]),
      el("span", { "aria-hidden": "true", text: "\u00b7" }),
      el("time", { dateTime: new Date(fwd.atMs).toISOString(), text: formatTime(fwd.atMs, false) }),
      markedWrong ? el("span", { "aria-hidden": "true", text: "\u00b7" }) : null,
      markedWrong ? el("span", { className: "lt-feedback-marked", role: "status", text: "\u25cf Marked wrong" }) : null,
      el("span", { "aria-hidden": "true", text: "\u00b7" }),
      el("button", {
        type: "button",
        className: "lt-disclosure",
        "aria-expanded": String(expanded),
        onClick: function () {
          state.expandedDetails = expanded ? null : fwd.forwardId;
          if (!state.expandedDetails || state.receiptThoughts !== fwd.forwardId) state.receiptThoughts = null;
          render();
        }
      }, ["Details ", expanded ? ICONS.chevDown() : ICONS.chevRight()])
    ]);

    var wrap = el("div", { className: "lt-receipt-item" }, [
      el("span", { className: "sr-only", text: "Sent to " + (fwd.targetTitle || fwd.targetTabId) }),
      line
    ]);

    if (expanded) {
      var textExpanded = state.expandedSentText.has(fwd.forwardId);
      var details = el("div", { className: "lt-receipt-details" }, [
        el("strong", { text: "What was sent" }),
        el("p", {
          className: "lt-sent-text",
          "data-expanded": String(textExpanded),
          text: fwd.sentText || ""
        }),
        (fwd.sentText && fwd.sentText.length > 140) ? el("button", {
          type: "button",
          className: "lt-inline-btn lt-ghost",
          "aria-expanded": String(textExpanded),
          text: textExpanded ? "Show less" : "Show all",
          onClick: function () {
            if (textExpanded) state.expandedSentText.delete(fwd.forwardId);
            else state.expandedSentText.add(fwd.forwardId);
            render();
          }
        }) : null,
        fwd.rationale ? el("p", { className: "lt-receipt-rationale", text: fwd.rationale }) : null
      ]);

      var footer = el("div", { className: "lt-receipt-footer" });
      if (receiptEpoch) {
        footer.appendChild(el("button", {
          type: "button",
          className: "lt-disclosure",
          "aria-expanded": String(thoughtsOpen),
          onClick: function () {
            if (thoughtsOpen) {
              state.receiptThoughts = null;
              render();
            } else {
              state.receiptThoughts = fwd.forwardId;
              openThoughts(receiptEpoch, 0, receiptForwardId);
            }
          }
        }, ["Thoughts ", thoughtsOpen ? ICONS.chevDown() : ICONS.chevRight()]));
      }
      footer.appendChild(el("button", {
        type: "button",
        className: "lt-disclosure",
        text: markedWrong ? "Undo" : "Mark as wrong send",
        onClick: function () {
          sendAction("feedback", {
            forwardId: fwd.forwardId,
            verdict: markedWrong ? "good_send" : "wrong_send"
          });
        }
      }));
      details.appendChild(footer);
      if (receiptEpoch && thoughtsOpen) {
        details.appendChild(renderThoughts(receiptEpoch, null, function () {
          state.receiptThoughts = null;
          render();
        }, receiptForwardId));
      }
      wrap.appendChild(details);
    }
    return wrap;
  }

  function renderPassage(passage, latestPendingId, statusLine, isLocal) {
    var segments = passage.segments || [];
    var first = segments[0];
    var last = segments[segments.length - 1];
    var anySelected = segments.some(function (s) { return state.selected.has(s.seq); });
    var allChecked = anySelected && segments.every(function (s) { return state.selected.has(s.seq); });
    var timeStr = first ? formatTime(first.atMs, true) : "";
    var label = first
      ? "Select passage at " + timeStr + " (" + (first === last ? "segment " + first.seq : "segments " + first.seq + "\u2013" + last.seq) + ")"
      : "";

    var checkbox = first ? el("input", {
      type: "checkbox",
      checked: allChecked,
      "aria-label": label,
      onChange: function () { togglePassage(segments); }
    }) : null;
    if (checkbox) checkbox.indeterminate = anySelected && !allChecked;

    var textEl = el("p", { className: "lt-passage-text" });
    segments.forEach(function (seg, idx) {
      if (idx > 0) textEl.appendChild(document.createTextNode(" "));
      textEl.appendChild(el("span", { "data-seq": seg.seq, text: seg.text }));
    });
    if (passage.provisional) {
      if (first) textEl.appendChild(document.createTextNode(" "));
      textEl.appendChild(el("span", { className: "lt-draft" }, [
        el("span", { className: "sr-only", text: "Live draft " }),
        passage.provisional
      ]));
    }

    var body = el("div", { className: "lt-passage-body" }, [
      first ? el("time", { className: "lt-passage-time", dateTime: new Date(first.atMs).toISOString(), text: timeStr }) : null,
      passage.state === "not_sent" ? el("span", { className: "sr-only", text: "Not sent" }) : null,
      textEl
    ]);

    var content = el("div", { className: "lt-passage-content" }, [body]);
    var receipts = passage.forwards || (passage.forward ? [passage.forward] : []);
    if (receipts.length) {
      content.appendChild(el("div", { className: "lt-receipts" }, receipts.map(function (fwd) {
        return renderReceipt(fwd, isLocal);
      })));
    }
    if (latestPendingId === passage.id && statusLine) {
      content.appendChild(statusLine);
    }

    return el("article", {
      className: "lt-passage",
      "data-state": passage.state,
      "data-selected": String(anySelected)
    }, [checkbox, content]);
  }

  function renderSettings(snap) {
    var status = snap.status;
    var target = status && status.binding && status.binding.target;
    var configuredTab = target && target.kind === "external" ? target.tabId : "";
    var trigger = state.settingsDraft.trigger || (target && target.kind !== "detached" ? status && status.trigger : null) || snap.defaultTrigger || "direct_batch";
    var externalTab = state.settingsDraft.externalTab !== null ? state.settingsDraft.externalTab : configuredTab;
    var externalTabs = snap.externalTabs || [];
    var router = (!configuredTab ? status && status.router : null) || (snap.readiness && snap.readiness.router);
    var concierge = resolveConciergeSelection(snap.readiness, router, state.settingsDraft);
    var savedConcierge = resolveConciergeSelection(snap.readiness, router, {});
    var conciergeChanged = !externalTab && (concierge.provider !== savedConcierge.provider || concierge.model !== savedConcierge.model);
    var reconnect = (status && status.concierge !== "ready") || Boolean(status && status.lastRouteError);
    var canApply = !snap.needsSetup && Boolean(status) &&
      (!snap.isConfigured || reconnect || (target && target.kind === "detached") || externalTab !== configuredTab || trigger !== status.trigger || conciergeChanged) &&
      (!externalTab || externalTabs.some(function (t) { return t.id === externalTab; }));

    var routeOptions = [{ value: "", label: "Transcript Concierge (Built-in)" }];
    if (externalTab && !externalTabs.some(function (t) { return t.id === externalTab; })) {
      routeOptions.push({ value: externalTab, label: "Unavailable external tab", unavailable: true });
    }
    externalTabs.forEach(function (t) { routeOptions.push({ value: t.id, label: t.title }); });

    var fields = el("div", { className: "lt-fields" }, [
      renderSelect("lt-routing-mode", "Routing mode", MODES, trigger, false, function (v) {
        state.settingsDraft.trigger = v;
        render();
      }),
      renderSelect("lt-route-to", "Route to", routeOptions, externalTab, false, function (v) {
        state.settingsDraft.externalTab = v;
        render();
      })
    ]);
    if (!externalTab) {
      fields.appendChild(renderSelect("lt-concierge-provider", "Concierge provider", concierge.providerOptions, concierge.provider, !concierge.providerOptions.length, function (v) {
        state.settingsDraft.provider = v;
        state.settingsDraft.model = null;
        render();
      }));
      fields.appendChild(renderSelect("lt-concierge-model", "Concierge model", concierge.modelOptions, concierge.model, !concierge.provider, function (v) {
        state.settingsDraft.provider = concierge.provider;
        state.settingsDraft.model = v;
        render();
      }));
    }

    var section = el("section", { className: "lt-settings", "aria-label": "Routing settings" }, [fields]);

    if (snap.isConfigured) {
      section.appendChild(el("div", { className: "lt-toggle-row" }, [
        el("div", null, [
          el("span", { text: "Tap mic starts Live Transcript" }),
          el("small", { text: "Hold mic still records a regular voice note. Slide up opens Live Transcript." })
        ]),
        el("button", {
          type: "button",
          role: "switch",
          className: "lt-switch",
          "aria-label": "Tap mic starts Live Transcript",
          "aria-checked": String(Boolean(snap.defaultMicTap)),
          disabled: !status || snap.busy,
          onClick: function () {
            if (!status) return;
            sendAction("attach", { modeOnly: true, trigger: status.trigger, defaultMicTap: !snap.defaultMicTap });
          }
        }, [el("span", { className: "lt-switch-thumb" })])
      ]));
    }

    section.appendChild(el("div", { className: "lt-toggle-row" }, [
      el("span", { text: "Pause when this window loses focus, resume on return" }),
      el("button", {
        type: "button",
        role: "switch",
        className: "lt-switch",
        "aria-label": "Pause when this window loses focus and resume on return",
        "aria-checked": String(Boolean(snap.autoResume)),
        onClick: function () { sendAction("set_auto_resume", { enabled: !snap.autoResume }); }
      }, [el("span", { className: "lt-switch-thumb" })])
    ]));

    section.appendChild(el("div", { className: "lt-settings-actions" }, [
      el("button", {
        type: "button",
        className: "lt-primary lt-primary--compact",
        disabled: !canApply || snap.busy,
        text: "Apply routing",
        onClick: function () {
          var payload = externalTab
            ? (externalTab === configuredTab && !reconnect ? { modeOnly: true, trigger: trigger } : { trigger: trigger, externalTab: externalTab })
            : { trigger: trigger, provider: concierge.provider || undefined, model: concierge.model || undefined, configure: true };
          sendAction("attach", payload);
          state.view = "text";
          state.settingsDraft = { trigger: null, externalTab: null, provider: null, model: null };
          render();
        }
      })
    ]));

    return section;
  }

  function renderSetupGate(snap) {
    var status = snap.status;
    var router = (snap.readiness && snap.readiness.router) || (status && status.router);
    var defaultTrigger = snap.defaultTrigger || "direct_batch";
    var trigger = state.manualDraft.trigger || defaultTrigger;
    var selection = resolveConciergeSelection(snap.readiness, router, state.manualDraft);
    var needsGeneral = snap.needsSetup || !snap.isConfigured;
    var needsAttachment = status && status.concierge === "needs_attachment";

    var lead = snap.needsSetup
      ? "General helps install Parakeet speech recognition and connect the local Concierge."
      : !snap.isConfigured
        ? "General sets up your lightweight Concierge (local rotterdom or cloud) so it filters chatter and routes only real requests."
        : conciergeSummary(router, defaultTrigger);

    var gate = el("section", { className: "lt-gate", "aria-label": "Live Transcript setup" }, [
      el("span", { className: "lt-gate-mark", "aria-hidden": "true" }, [ICONS.audioLines(20)]),
      el("h2", { className: "lt-gate-title", text: needsGeneral ? "Set up Live Transcript" : needsAttachment ? "Attach Concierge" : "Concierge ready" }),
      el("p", { className: "lt-gate-lead", text: lead }),
      needsGeneral
        ? el("button", {
            type: "button",
            className: "lt-primary",
            disabled: snap.busy,
            text: "Set up with General",
            onClick: function () { sendAction("setup_with_general", {}); }
          })
        : el("button", {
            type: "button",
            className: "lt-primary",
            disabled: snap.busy,
            onClick: function () { sendAction("attach", { trigger: defaultTrigger, autostart: true }); }
          }, [ICONS.mic(), snap.busy ? "Starting\u2026" : "Start Live Mode"])
    ]);

    if (!snap.needsSetup && !snap.isConfigured) {
      gate.appendChild(el("button", {
        type: "button",
        className: "lt-ghost",
        "aria-expanded": String(state.manualSetupOpen),
        onClick: function () {
          state.manualSetupOpen = !state.manualSetupOpen;
          render();
        }
      }, ["Or connect manually ", ICONS.chevDown()]));

      if (state.manualSetupOpen) {
        gate.appendChild(el("div", { className: "lt-manual" }, [
          el("div", { className: "lt-fields" }, [
            renderSelect("lt-manual-provider", "Concierge provider", selection.providerOptions, selection.provider, !selection.providerOptions.length, function (v) {
              state.manualDraft.provider = v;
              state.manualDraft.model = null;
              render();
            }),
            renderSelect("lt-manual-model", "Concierge model", selection.modelOptions, selection.model, !selection.provider, function (v) {
              state.manualDraft.provider = selection.provider;
              state.manualDraft.model = v;
              render();
            }),
            renderSelect("lt-manual-mode", "Routing mode", MODES, trigger, false, function (v) {
              state.manualDraft.trigger = v;
              render();
            })
          ]),
          el("button", {
            type: "button",
            className: "lt-ghost",
            disabled: snap.busy || !selection.provider,
            text: "Connect Concierge & Start",
            onClick: function () {
              sendAction("attach", {
                trigger: trigger,
                provider: selection.provider,
                model: selection.model || undefined,
                configure: true,
                autostart: true
              });
            }
          })
        ]));
      }
    }
    return gate;
  }

  function statusWordFor(phase) {
    if (phase === "recording" || phase === "starting") return "Listening";
    if (phase === "paused" || phase === "pausing") return "Paused";
    return "Off";
  }

  // A hidden frame (display:none) has no layout: scroll reads are 0 and writes are lost, so the
  // position is kept from real scrolls only and re-applied once the frame is shown again.
  function applyScroll(doc, snap) {
    if (!doc || doc.clientHeight === 0) {
      state.scrollRestorePending = true;
      return;
    }
    state.scrollRestorePending = false;
    if (state.followTail && !(snap && snap.hasLater)) doc.scrollTop = doc.scrollHeight;
    else doc.scrollTop = state.savedScrollTop;
  }

  window.addEventListener("resize", function () {
    if (state.scrollRestorePending && docScrollEl) applyScroll(docScrollEl, state.snapshot);
  });

  function render() {
    if (docScrollEl && docScrollEl.clientHeight > 0) state.savedScrollTop = docScrollEl.scrollTop;
    var snap = state.snapshot;
    root.textContent = "";

    if (!snap) {
      root.appendChild(el("div", { className: "lt-document" }, [
        el("p", { className: "lt-muted", text: "Reading transcript\u2026" })
      ]));
      return;
    }

    var settings = state.view === "settings";
    var status = snap.status;
    var active = snap.capturePhase === "recording" || snap.capturePhase === "starting" || snap.capturePhase === "pausing";
    var listening = snap.capturePhase === "recording" || snap.capturePhase === "starting";
    var ownEpoch = status && status.binding && status.binding.target && status.binding.target.kind === "attached"
      ? status.binding.target.epochId
      : null;
    var isLocalConcierge = Boolean(status && status.binding && status.binding.target && status.binding.target.kind === "local");
    var thoughtsEpoch = ownEpoch || (isLocalConcierge ? "local" : null);

    var barIdentity = "Concierge";
    var barActivity = "detached";
    if (status) {
      var target = status.binding && status.binding.target;
      if (target && target.kind === "external") {
        barIdentity = (snap.externalTargetTitle || "External tab") + " \u00b7 " + (MODE_LABEL[status.trigger] || status.trigger);
      } else {
        barIdentity = "Concierge \u00b7 " + conciergeSummary(status.router, status.trigger);
      }
      if (status.concierge === "needs_attachment") barActivity = "needs_attachment";
      else if (status.awaitingDelivery) barActivity = "reviewing";
      else if (status.router && status.router.activity) barActivity = status.router.activity;
      else if (status.concierge === "unavailable") barActivity = "unavailable";
      else if (target && target.kind === "detached") barActivity = "detached";
      else barActivity = "idle";
    }

    var conciergeBar = el("div", {
      className: "lt-concierge-bar",
      "data-activity": barActivity
    }, [
      el("button", {
        type: "button",
        className: "lt-concierge-identity",
        title: barIdentity,
        "aria-expanded": String(settings),
        onClick: function () {
          state.view = settings ? "text" : "settings";
          state.panelThoughts = null;
          state.localFeedback = null;
          if (state.view === "settings") sendAction("refresh", {});
          render();
        }
      }, [
        el("span", { className: "lt-status-dot", "aria-hidden": "true" }),
        el("span", { text: barIdentity })
      ]),
      el("span", { role: "status", className: "lt-concierge-activity", text: ACTIVITY_LABEL[barActivity] || barActivity }),
      thoughtsEpoch ? el("button", {
        type: "button",
        className: "lt-ghost",
        "aria-label": "Open current Concierge thoughts",
        "aria-expanded": String(!settings && state.panelThoughts === thoughtsEpoch),
        text: "Thoughts",
        onClick: function () {
          if (settings) state.view = "text";
          if (state.panelThoughts === thoughtsEpoch) {
            state.panelThoughts = null;
            render();
          } else {
            state.panelThoughts = thoughtsEpoch;
            openThoughts(thoughtsEpoch, 0);
          }
        }
      }) : null,
      el("button", {
        type: "button",
        className: "lt-icon-btn",
        "aria-label": "Settings",
        "aria-pressed": String(settings),
        title: "Settings",
        onClick: function () {
          state.view = settings ? "text" : "settings";
          state.panelThoughts = null;
          state.localFeedback = null;
          if (state.view === "settings") sendAction("refresh", {});
          render();
        }
      }, [ICONS.sliders()])
    ]);
    root.appendChild(conciergeBar);

    var showGate = !settings && snap.needsConcierge;
    var showNeedsAttachment = !settings && snap.conciergeNeedsAttachment && !snap.needsConcierge;
    if (showGate || showNeedsAttachment || snap.captureError) {
      var controls = el("div", { className: "lt-controls" });
      if (showGate) controls.appendChild(renderSetupGate(snap));
      if (showNeedsAttachment) {
        controls.appendChild(el("div", { className: "lt-callout", role: "status" }, [
          el("span", { text: "Concierge needs attachment before speech can be routed." }),
          el("button", {
            type: "button",
            className: "lt-ghost",
            disabled: snap.busy,
            text: "Attach Concierge",
            onClick: function () { sendAction("attach", { trigger: snap.attachTrigger || "direct_batch" }); }
          })
        ]));
      }
      if (snap.captureError) {
        controls.appendChild(el("p", { role: "alert", className: "lt-callout", text: snap.captureError }));
      }
      root.appendChild(controls);
    }

    var chosen = selectedSpeechRows(snap);
    var selectedText = chosen.map(function (r) { return r.content.text; }).join("\n\n");
    var routeRange = contiguousSpeechRange(chosen);

    var doc = el("div", {
      className: "lt-document",
      tabIndex: "0",
      "data-selecting": String(chosen.length > 0),
      "aria-label": settings ? "Transcript settings" : "Transcript text"
    });
    doc.addEventListener("scroll", function () {
      if (doc.clientHeight === 0) return;
      var atBottom = doc.scrollHeight - doc.clientHeight - doc.scrollTop <= 2;
      state.followTail = atBottom;
      state.savedScrollTop = doc.scrollTop;
    });
    docScrollEl = doc;

    if (settings) {
      doc.appendChild(renderSettings(snap));
    } else {
      if (!snap.loaded && !snap.captureError) {
        doc.appendChild(el("p", { className: "lt-muted", text: "Reading transcript\u2026" }));
      }
      if (snap.hasGaps) {
        doc.appendChild(el("p", { className: "lt-muted", text: "Some earlier speech has been compacted." }));
      }
      var items = snap.items || [];
      if (snap.loaded && items.length === 0 && !snap.provisional) {
        doc.appendChild(el("p", { className: "lt-muted", text: "Committed speech will appear here." }));
      }

      var latestPendingId = null;
      items.forEach(function (item) {
        if (item.kind === "passage" && item.state === "pending") latestPendingId = item.id;
      });

      var statusLine = null;
      if (!snap.hasLater && snap.routeError) {
        var canRetry = !snap.busy && Boolean(snap.retryRange || snap.canTrigger);
        var hasDetail = Boolean(snap.routeErrorDetail && snap.routeErrorDetail !== snap.routeError);
        var detailExpanded = hasDetail && state.routeErrorDetailsOpen;
        var rowItems = [
          el("span", { className: "lt-not-delivered", role: "status", text: "\u25cf Not delivered" }),
          el("span", { "aria-hidden": "true", text: "\u00b7" }),
          el("button", {
            type: "button",
            className: "lt-inline-btn lt-ghost",
            disabled: !canRetry,
            text: "Retry",
            onClick: function () {
              if (snap.retryRange) sendAction("route", { range: snap.retryRange });
              else if (snap.canTrigger) sendAction("trigger", {});
            }
          }),
          el("span", { className: "lt-muted", text: snap.routeError })
        ];
        if (hasDetail) {
          rowItems.push(
            el("span", { "aria-hidden": "true", text: "\u00b7" }),
            el("button", {
              type: "button",
              className: "lt-disclosure",
              "aria-expanded": String(detailExpanded),
              onClick: function () {
                state.routeErrorDetailsOpen = !state.routeErrorDetailsOpen;
                render();
              }
            }, ["Details ", detailExpanded ? ICONS.chevDown() : ICONS.chevRight()])
          );
        }
        statusLine = el("div", { className: "lt-receipt-item" }, [
          el("div", { className: "lt-receipt" }, rowItems),
          detailExpanded
            ? el("div", { className: "lt-receipt-details" }, [
                el("p", { className: "lt-receipt-rationale", text: snap.routeErrorDetail })
              ])
            : null
        ]);
      } else if (!snap.hasLater && snap.flow) {
        statusLine = el("div", { className: "lt-flow", role: "status" }, [
          el("span", { className: "lt-dot", "data-live": String(snap.flow === "Listening"), "aria-hidden": "true" }),
          snap.flow
        ]);
      }

      var thread = el("div", { className: "lt-thread" });
      items.forEach(function (item) {
        if (item.kind === "passage") {
          thread.appendChild(renderPassage(item, latestPendingId, statusLine, isLocalConcierge));
        } else if (item.kind === "collapsed_not_sent") {
          var expanded = state.expandedRemarks.has(item.id);
          thread.appendChild(el("button", {
            type: "button",
            className: "lt-remarks",
            "aria-expanded": String(expanded),
            onClick: function () {
              if (expanded) state.expandedRemarks.delete(item.id);
              else state.expandedRemarks.add(item.id);
              render();
            }
          }, [item.passages.length + " remarks not sent ", expanded ? ICONS.chevDown() : ICONS.chevRight()]));
          if (expanded) {
            item.passages.forEach(function (p) {
              thread.appendChild(renderPassage(p, latestPendingId, statusLine, isLocalConcierge));
            });
          }
        } else {
          var markerText = item.kind === "paused" && item.resumedAtMs != null
            ? "Paused " + formatTime(item.atMs, false) + "\u2013" + formatTime(item.resumedAtMs, false)
            : (item.kind === "paused" ? "Paused" : "Resumed") + " \u00b7 " + formatTime(item.atMs, false);
          thread.appendChild(el("div", { className: "lt-marker" }, [el("span", { text: markerText })]));
        }
      });
      if (!latestPendingId && !snap.hasLater && snap.routeError && statusLine) {
        thread.appendChild(statusLine);
      }
      doc.appendChild(thread);
    }
    root.appendChild(doc);

    if (!settings && state.panelThoughts) {
      root.appendChild(renderThoughts(state.panelThoughts, null, function () {
        state.panelThoughts = null;
        render();
      }));
    }

    if (!settings && (snap.hasEarlier || snap.hasLater)) {
      root.appendChild(el("nav", { className: "lt-toolbar lt-paging", "aria-label": "Transcript pages" }, [
        el("button", {
          type: "button",
          className: "lt-ghost",
          "aria-label": "Earlier speech",
          disabled: !snap.hasEarlier,
          onClick: function () {
            state.selected.clear();
            sendAction("move_history", { from: Math.max(1, (snap.historyFrom || 1) - (snap.pageSize || 100)) });
          }
        }, [ICONS.chevUp(), "Earlier"]),
        el("button", {
          type: "button",
          className: "lt-ghost",
          "aria-label": "Later speech",
          disabled: !snap.hasLater,
          onClick: function () {
            if (snap.nextFromSeq != null) {
              state.selected.clear();
              sendAction("move_history", { from: snap.nextFromSeq });
            }
          }
        }, [ICONS.chevDown(), "Later"]),
        snap.hasLater ? el("button", {
          type: "button",
          className: "lt-ghost lt-paging-end",
          "aria-label": "Latest speech",
          onClick: function () {
            state.selected.clear();
            state.followTail = true;
            sendAction("move_history", { from: null });
          }
        }, [ICONS.chevronsDown(), "Latest"]) : null
      ]));
    }

    if (!settings && selectedText) {
      root.appendChild(el("div", { className: "lt-toolbar lt-selection", role: "toolbar", "aria-label": "Selected speech" }, [
        el("span", { className: "lt-selection-count", text: chosen.length + " selected" }),
        el("button", {
          type: "button",
          className: "lt-ghost",
          onClick: function () { copySelected(selectedText); }
        }, [ICONS.copy(), "Copy"]),
        el("button", {
          type: "button",
          className: "lt-ghost",
          onClick: function () { exportSelected(selectedText); }
        }, [ICONS.download(), "Export"]),
        el("button", {
          type: "button",
          className: "lt-ghost",
          disabled: snap.busy,
          text: "Save to Memory",
          onClick: function () { sendAction("save", { title: "Live Transcript selection", text: selectedText }); }
        }),
        status && status.trigger === "manual" ? el("button", {
          type: "button",
          className: "lt-ghost",
          disabled: snap.busy || !routeRange,
          text: "Route selection",
          onClick: function () { if (routeRange) sendAction("route", { range: routeRange }); }
        }) : null,
        el("button", {
          type: "button",
          className: "lt-icon-btn",
          "aria-label": "Clear selection",
          onClick: function () { state.selected.clear(); render(); }
        }, [ICONS.close()])
      ]));
    }

    var statusText = state.localFeedback || snap.feedback || statusWordFor(snap.capturePhase);
    var footer = el("footer", { className: "lt-footer" }, [
      el("span", { role: "status", className: "lt-status" }, [
        el("span", { className: "lt-dot", "data-live": String(listening), "aria-hidden": "true" }),
        el("span", { text: statusText })
      ]),
      el("button", {
        type: "button",
        className: "lt-icon-btn",
        "aria-label": "Refresh transcript",
        title: "Refresh transcript",
        onClick: function () { sendAction("refresh", {}); }
      }, [ICONS.refresh()]),
      snap.conciergeReady ? el("button", {
        type: "button",
        className: "lt-cta lt-send",
        "data-ready": snap.hasUnread ? "true" : undefined,
        "aria-disabled": !snap.canTrigger ? "true" : undefined,
        title: !snap.canTrigger && snap.triggerBlockedReason
          ? snap.triggerBlockedReason
          : "Send latest thought (" + TRIGGER_HOTKEY + ")",
        onClick: function () {
          state.localFeedback = !snap.canTrigger && snap.triggerBlockedReason
            ? snap.triggerBlockedReason
            : null;
          if (state.localFeedback) render();
          sendAction("trigger", {});
        }
      }, [
        ICONS.send(),
        el("span", { text: snap.reviewing ? "Sending\u2026" : "Send" }),
        el("kbd", { className: "lt-kbd", text: TRIGGER_HOTKEY })
      ]) : null,
      active
        ? el("button", {
            type: "button",
            className: "lt-cta",
            "data-variant": "pause",
            disabled: snap.capturePhase === "pausing",
            onClick: function () { sendAction("pause", {}); }
          }, [ICONS.pause(), "Pause"])
        : el("button", {
            type: "button",
            className: "lt-cta",
            disabled: !snap.conciergeReady || snap.busy,
            title: !snap.conciergeReady ? "Connect a Concierge before starting live capture" : undefined,
            onClick: function () { sendAction("start", { resume: Boolean(snap.canResume) }); }
          }, [ICONS.mic(), snap.canResume ? "Resume" : "Start"])
    ]);
    root.appendChild(footer);

    if (!settings) applyScroll(doc, snap);
  }

  function handlePayload(payload) {
    if (!payload || typeof payload !== "object") return;
    if (payload.kind === "snapshot") {
      var prevSnap = state.snapshot;
      var ownerChanged = Boolean(prevSnap && prevSnap.ownerTabId !== payload.ownerTabId);
      var epochChanged = Boolean(payload.snapshotEpoch && state.snapshotEpoch && payload.snapshotEpoch !== state.snapshotEpoch);
      if (ownerChanged || epochChanged) {
        state.lastSnapshotVersion = 0;
        state.selected.clear();
        state.panelThoughts = null;
        state.receiptThoughts = null;
        state.thoughtsData = Object.create(null);
        state.localFeedback = null;
        state.routeErrorDetailsOpen = false;
      }
      if (!payload.routeError) state.routeErrorDetailsOpen = false;
      if (payload.snapshotEpoch) state.snapshotEpoch = payload.snapshotEpoch;
      if (typeof payload.snapshotVersion === "number") {
        if (payload.snapshotVersion < state.lastSnapshotVersion) return;
        state.lastSnapshotVersion = payload.snapshotVersion;
      }
      state.snapshot = payload;
      if (payload.feedback) state.localFeedback = null;
      var prevReviewing = Boolean(prevSnap && (prevSnap.reviewing || prevSnap.busy));
      var nextReviewing = Boolean(payload.reviewing || payload.busy);
      var prevAcked = prevSnap && typeof prevSnap.ackedSeq === "number" ? prevSnap.ackedSeq : -1;
      var nextAcked = typeof payload.ackedSeq === "number" ? payload.ackedSeq : -1;
      var prevForwards = prevSnap && typeof prevSnap.forwardCount === "number" ? prevSnap.forwardCount : -1;
      var nextForwards = typeof payload.forwardCount === "number" ? payload.forwardCount : -1;
      var prevRouteErr = prevSnap ? prevSnap.routeError || null : null;
      var nextRouteErr = payload.routeError || null;
      if (!ownerChanged && state.panelThoughts && (
        (prevReviewing && !nextReviewing) ||
        (prevAcked >= 0 && nextAcked !== prevAcked) ||
        (prevForwards >= 0 && nextForwards !== prevForwards) ||
        (nextRouteErr && nextRouteErr !== prevRouteErr)
      )) {
        openThoughts(state.panelThoughts, 0);
        return;
      }
      render();
    } else if (payload.kind === "thoughts" && typeof payload.epoch === "string") {
      var key = thoughtsCacheKey(payload.epoch, payload.forwardId || null);
      state.thoughtsData[key] = {
        loading: false,
        offset: payload.offset || 0,
        items: Array.isArray(payload.items) ? payload.items : [],
        nextOffset: payload.nextOffset !== undefined ? payload.nextOffset : null,
        error: payload.error || null
      };
      render();
    }
  }

  window.addEventListener("keydown", function (event) {
    if (event.code !== "Enter" || !event.shiftKey || event.altKey) return;
    var mod = IS_MAC ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
    if (!mod || !state.snapshot) return;
    event.preventDefault();
    event.stopPropagation();
    if (!state.snapshot.canTrigger && state.snapshot.triggerBlockedReason) {
      state.localFeedback = state.snapshot.triggerBlockedReason;
      render();
    } else {
      state.localFeedback = null;
    }
    sendAction("trigger", {});
  }, true);

  render();

  if (window.domios) {
    window.domios.onHandle("live_transcript", handlePayload);
    window.domios.onMessage(function (payload, meta) {
      if (!meta || !meta.handle) handlePayload(payload);
    });
    window.domios.ready();
  }
})();
