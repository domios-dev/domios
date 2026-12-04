import assert from "node:assert/strict";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { AppsFolderCard } from "./AppsFolderCard";
import type { AppsFolderApi } from "./appsFolderApi";
import type {
  AppsRootMoveProgress,
  AppsRootStatus,
  MoveAppsRootResponse,
} from "./appsFolderModel";

const win = new Window({ url: "http://localhost/" });
for (const [name, value] of Object.entries({
  window: win,
  document: win.document,
  navigator: win.navigator,
  HTMLElement: win.HTMLElement,
  Element: win.Element,
  Node: win.Node,
  Event: win.Event,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true });
}
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function main() {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);

  let currentStatus: AppsRootStatus = {
    root: "/home/owner/.domios",
    default_root: "/home/owner/.domios",
    is_default: true,
    saved_dir: "/home/owner/.domios/apps",
    data_dir: "/home/owner/.domios/apps-data",
    runtime_dir: "/home/owner/.domios/runtime/apps",
    previous_root: null,
    move_in_progress: false,
  };

  let progressListener: ((p: AppsRootMoveProgress) => void) | null = null;
  let resolveMove: ((res: MoveAppsRootResponse) => void) | null = null;
  let rejectMove: ((err: Error) => void) | null = null;
  const moveCalls: Array<string | null> = [];
  let deleteCalls = 0;

  const api: AppsFolderApi = {
    async getStatus() {
      return { ...currentStatus };
    },
    async moveRoot(targetPath) {
      moveCalls.push(targetPath);
      return new Promise<MoveAppsRootResponse>((resolve, reject) => {
        resolveMove = resolve;
        rejectMove = reject;
      });
    },
    async deletePrevious() {
      deleteCalls++;
      const deleted = currentStatus.previous_root ?? "";
      currentStatus = { ...currentStatus, previous_root: null };
      return { ok: true, deleted_root: deleted, removed_entries: 3 };
    },
  };

  let nextPicked: string | null = "/mnt/fast/domios-apps";

  const findButton = (label: string) => {
    const btn = [...host.querySelectorAll("button")].find(
      (node) => node.textContent?.trim() === label,
    );
    assert(btn, `expected button "${label}"`);
    return btn;
  };

  try {
    await act(async () => {
      root.render(
        <AppsFolderCard
          api={api}
          pickFolder={async () => nextPicked}
          subscribeProgress={(handler) => {
            progressListener = handler;
            return () => {
              progressListener = null;
            };
          }}
          subscribeChanged={() => () => {}}
        />,
      );
    });

    assert.equal(
      host.querySelector('[data-testid="apps-folder-path"]')?.textContent,
      "/home/owner/.domios",
    );
    assert(host.textContent?.includes("Default"));
    assert.equal(host.querySelector('[data-testid="apps-folder-previous"]'), null);

    // Clicking Change opens picker, starts move, streams progress, then updates path + old-folder banner.
    let clickPromise!: Promise<void>;
    await act(async () => {
      clickPromise = Promise.resolve().then(() => {
        findButton("Change…").click();
      });
      await clickPromise;
    });

    assert.deepEqual(moveCalls, ["/mnt/fast/domios-apps"]);
    assert(findButton("Change…").disabled);

    await act(async () => {
      progressListener?.({
        phase: "copying",
        from_root: "/home/owner/.domios",
        to_root: "/mnt/fast/domios-apps",
        files_copied: 2,
        total_files: 5,
        bytes_copied: 2048,
        total_bytes: 5120,
        message: "Copying",
      });
    });

    const progressText = host.querySelector('[data-testid="apps-folder-progress"]')?.textContent ?? "";
    assert(
      progressText.includes("Copying files (2/5"),
      `unexpected progress text: ${progressText}`,
    );

    currentStatus = {
      ...currentStatus,
      root: "/mnt/fast/domios-apps",
      is_default: false,
      previous_root: "/home/owner/.domios",
    };

    await act(async () => {
      resolveMove?.({
        changed: true,
        root: "/mnt/fast/domios-apps",
        default_root: "/home/owner/.domios",
        is_default: false,
        previous_root: "/home/owner/.domios",
        files_copied: 5,
        bytes_copied: 5120,
        verified_sha256: "deadbeef",
        backends_restarted: 1,
      });
    });

    assert.equal(
      host.querySelector('[data-testid="apps-folder-path"]')?.textContent,
      "/mnt/fast/domios-apps",
    );
    const resultText = host.querySelector('[data-testid="apps-folder-result"]')?.textContent ?? "";
    assert(resultText.includes("Moved 5 files"), `unexpected result text: ${resultText}`);
    assert(resultText.includes("restarted 1 backend"), `unexpected result text: ${resultText}`);

    const prevLine = host.querySelector('[data-testid="apps-folder-previous"]')?.textContent ?? "";
    assert(
      prevLine.includes("Old folder kept at /home/owner/.domios") && prevLine.includes("Delete"),
      `unexpected previous-folder line: ${prevLine}`,
    );

    // Typed refusal surfaces in role="alert" and leaves path untouched.
    nextPicked = "/mnt/fast/domios-apps/nested";
    await act(async () => {
      findButton("Change…").click();
    });
    await act(async () => {
      rejectMove?.(new Error("Target folder cannot be inside the current apps folder"));
    });
    assert.equal(
      host.querySelector('[role="alert"]')?.textContent,
      "Target folder cannot be inside the current apps folder",
    );
    assert.equal(
      host.querySelector('[data-testid="apps-folder-path"]')?.textContent,
      "/mnt/fast/domios-apps",
    );

    // Delete asks first; cancelling keeps the folder, confirming removes it.
    const confirmControl = (part: string) => {
      const node = document.querySelector<HTMLButtonElement>(`[data-testid="apps-folder-delete-confirm-${part}"]`);
      assert(node, `expected confirm ${part}`);
      return node;
    };
    await act(async () => {
      findButton("Delete").click();
    });
    assert(
      document.querySelector('[data-testid="apps-folder-delete-confirm-message"]')?.textContent?.includes("/home/owner/.domios"),
    );
    await act(async () => confirmControl("cancel").click());
    assert.equal(deleteCalls, 0);
    await act(async () => {
      findButton("Delete").click();
    });
    await act(async () => confirmControl("confirm").click());
    assert.equal(deleteCalls, 1);
    assert.equal(host.querySelector('[data-testid="apps-folder-previous"]'), null);
    assert(
      host
        .querySelector('[data-testid="apps-folder-result"]')
        ?.textContent?.includes("Deleted old apps folder at /home/owner/.domios"),
    );
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }

  console.log("AppsFolderCard: picker, progress, result, refusal, and old-folder delete passed");
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
