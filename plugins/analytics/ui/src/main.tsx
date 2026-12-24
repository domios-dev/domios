import "../../../../src/styles/tokens.css";
import "../../../../src/styles/primitives.css";
import "../../../../src/components/Canvas/missionControl/missionControlBoard.css";
import "./analytics.css";
import { createRoot } from "react-dom/client";
import { setLocaleRuntime, type LocaleDictionary, type UiLocale } from "@codeterm/chat-core";
import { Dashboard } from "./Dashboard";

const ctWin = window as unknown as { __ctLocale?: UiLocale; __ctLocaleDict?: LocaleDictionary };
if (ctWin.__ctLocale && ctWin.__ctLocale !== "en" && ctWin.__ctLocaleDict) {
  setLocaleRuntime(ctWin.__ctLocale, ctWin.__ctLocaleDict);
  document.documentElement.lang = ctWin.__ctLocale;
}

const root = document.getElementById("ct-root");
if (root) createRoot(root).render(<Dashboard />);
