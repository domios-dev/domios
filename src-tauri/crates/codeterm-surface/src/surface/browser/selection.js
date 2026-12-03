(() => {
  const MAX_LEN = 1_048_576;
  const readDoc = (doc) => {
    let el = doc.activeElement;
    while (el) {
      if (el.shadowRoot && el.shadowRoot.activeElement) {
        el = el.shadowRoot.activeElement;
        continue;
      }
      if (el.tagName === "IFRAME" || el.tagName === "FRAME") {
        try {
          if (el.contentDocument) {
            const nested = readDoc(el.contentDocument);
            if (nested !== null) return nested;
          }
        } catch {}
        break;
      }
      if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
        if (el.type === "password") return "";
        if (typeof el.selectionStart === "number" && typeof el.selectionEnd === "number" && el.selectionEnd > el.selectionStart) {
          return el.value.slice(el.selectionStart, el.selectionEnd);
        }
      }
      break;
    }
    const selected = String(doc.defaultView?.getSelection?.() ?? "");
    if (selected) return selected;
    for (const frame of doc.querySelectorAll("iframe, frame")) {
      try {
        if (frame.contentDocument) {
          const nested = readDoc(frame.contentDocument);
          if (nested) return nested;
        }
      } catch {}
    }
    return null;
  };
  const text = readDoc(document) ?? "";
  if (text.length > MAX_LEN) throw new Error("Selected text exceeds the browser clipboard limit");
  return text;
})()
