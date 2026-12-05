import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CloudApiError } from "../../lib/cloudMachines/client";
import { __setCloudMachinesUiEnabledForTest } from "../../lib/cloudMachines/featureFlag";
import type { CloudReceipt, CloudUsagePayload } from "../../lib/cloudMachines/types";
import { recordProductEvent } from "../../lib/productAnalytics";
import { CloudTopUpDialog } from "../billing/CloudTopUpDialog";
import { CloudMachineDrawer } from "./CloudMachineDrawer";
import { CloudMachineSlot } from "./CloudMachineSlot";

vi.mock("../../lib/productAnalytics", async actual => ({
  ...(await actual<object>()),
  recordProductEvent: vi.fn(async () => {}),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const USAGE: CloudUsagePayload = {
  used: 6.2,
  allowance: 10,
  purchased: 35,
  remaining: 38.8,
  cap: 50,
  burn_per_size: { small: 1, large: 2 },
  currency: "USD",
  period_end_at: Date.UTC(2026, 11, 1) / 1000,
  custom_min_cents: 500,
  custom_max_cents: 50000,
  plan: "pro",
  purchased_expiry_days: 365,
  sizes: [
    { id: "small", cpu: 2, ram_gb: 4, hourly_rate_cents: 20, credits_per_hour: 1 },
    { id: "large", cpu: 4, ram_gb: 8, hourly_rate_cents: 40, credits_per_hour: 2 },
  ],
  packs: [
    { pack_id: "pack_5", price_cents: 500, hours: 25 },
    { pack_id: "pack_10", price_cents: 1000, hours: 50 },
    { pack_id: "pack_25", price_cents: 2500, hours: 125 },
  ],
  allowance_hours: { free: 0, pro: 10, max: 40, sponsor: 120 },
};

const MACHINE: CloudReceipt = {
  kind: "cloud",
  machine_id: "cm_1",
  name: "Scratch",
  provider: "fly_machines",
  size: "small",
  rate_per_hour: { amount: 0.2, currency: "USD", credits_per_hour: 1 },
  state: "awake",
  sleep_mode: "stop_billed",
  uptime_secs: 1800,
  billing_notice: "",
};

const hosts: HTMLDivElement[] = [];
beforeEach(() => {
  __setCloudMachinesUiEnabledForTest(true);
});
afterEach(() => {
  __setCloudMachinesUiEnabledForTest(null);
  while (hosts.length) hosts.pop()!.remove();
  vi.mocked(recordProductEvent).mockClear();
});

function createHost() {
  const host = document.createElement("div");
  document.body.append(host);
  hosts.push(host);
  return { host, root: createRoot(host) };
}

function setInputValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

it("CloudMachineSlot offers Cloud machine and One of your computers with zero provider or key inputs", async () => {
  const onCreate = vi.fn();
  const onPair = vi.fn();
  const onCancel = vi.fn();
  const { host, root } = createHost();
  try {
    await act(async () =>
      root.render(
        <CloudMachineSlot
          usage={{ ...USAGE, allowance: 0, purchased: 0, remaining: 0, used: 0, plan: "free" }}
          isFree
          onCreateCloud={onCreate}
          onPairComputer={onPair}
          onCancel={onCancel}
        />,
      ),
    );
    expect(host.querySelectorAll("input")).toHaveLength(0);
    expect(host.textContent).not.toMatch(/Timeweb|Fly|API key|token/i);
    expect(host.querySelector('[data-testid="lock-badge"]')).not.toBeNull();
    expect(host.textContent).toContain("$0.20/h Small");

    const createBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Create machine")!;
    await act(async () => createBtn.click());
    expect(onCreate).toHaveBeenCalledWith("small");

    const pairRadio = Array.from(host.querySelectorAll('[role="radio"]')).find((el) => el.textContent?.includes("One of your computers")) as HTMLButtonElement;
    await act(async () => pairRadio.click());
    const continueBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Continue")!;
    await act(async () => continueBtn.click());
    expect(onPair).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
  }
});

it("New machine offers only pairing when cloud creation is unavailable", async () => {
  const onPairComputer = vi.fn();
  const { host, root } = createHost();
  try {
    await act(async () => root.render(
      <CloudMachineSlot usage={USAGE} isFree={false} onPairComputer={onPairComputer} onCancel={() => {}} />,
    ));
    const options = Array.from(host.querySelectorAll('[role="radio"]'));
    expect(options).toHaveLength(1);
    expect(options[0].textContent).toContain("One of your computers");
    expect(options[0].getAttribute("aria-checked")).toBe("true");
    const buttons = Array.from(host.querySelectorAll("button"));
    expect(buttons.some(button => button.textContent?.trim() === "Create machine")).toBe(false);
    await act(async () => buttons.find(button => button.textContent?.trim() === "Continue")!.click());
    expect(onPairComputer).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
  }
});

it("keeps an existing machine's wake, sleep and delete actions while hiding commerce", async () => {
  const onWake = vi.fn(async () => {});
  const onSleep = vi.fn(async () => {});
  const onDelete = vi.fn(async () => true);
  const { host, root } = createHost();
  const render = (state: CloudReceipt["state"]) => act(async () => root.render(
    <CloudMachineDrawer
      machine={{ ...MACHINE, state }}
      usage={USAGE}
      idleSleepMinutes={15}
      onClose={() => {}}
      onRedeem={vi.fn()}
      onSleep={onSleep}
      onWake={onWake}
      onDelete={onDelete}
    />,
  ));
  const button = (name: string) => Array.from(host.querySelectorAll("button")).find(
    candidate => candidate.textContent?.trim() === name,
  );
  try {
    await render("awake");
    await act(async () => button("Sleep now")!.click());
    expect(onSleep).toHaveBeenCalledOnce();
    expect(host.querySelector('[aria-label="Cloud hours"]')).toBeNull();
    expect(host.textContent).not.toContain("$0.20/h");

    await render("out_of_credits");
    expect(button("Top up to wake")).toBeUndefined();
    await act(async () => button("Wake")!.click());
    expect(onWake).toHaveBeenCalledOnce();
    await act(async () => button("Delete machine")!.click());
    await act(async () => button("Delete machine")!.click());
    expect(onDelete).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
  }
});

it("CloudTopUpDialog supports presets, custom amount validation, wake CTA, and Free paywall", async () => {
  const startCheckout = vi.fn(async () => ({
    url: "https://checkout.stripe.test/c/pay_123",
    session_id: "cs_test_123",
    pack_id: "custom",
    credits: 75,
    amount_cents: 1500,
    currency: "usd",
  }));
  const openUrl = vi.fn();
  const onCheckoutStarted = vi.fn();
  const onClose = vi.fn();
  const { root } = createHost();
  try {
    await act(async () =>
      root.render(
        <CloudTopUpDialog
          mode="topup"
          usage={USAGE}
          currentPlan="pro"
          purchases
          onClose={onClose}
          onCheckoutStarted={onCheckoutStarted}
          startCheckout={startCheckout}
          openUrl={openUrl}
        />,
      ),
    );
    const dialog = document.querySelector<HTMLFormElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain("Top up cloud hours");
    expect(dialog.textContent).toContain("Recommended");
    expect(dialog.querySelector('[data-testid="topup-balance-preview"]')?.textContent).toContain("38.8 h");
    expect(dialog.querySelector('[data-testid="topup-balance-preview"]')?.textContent).toContain("88.8 h");

    const customRadio = dialog.querySelector<HTMLElement>('[role="radio"][aria-label="Custom amount"]')!;
    await act(async () => customRadio.click());
    const input = dialog.querySelector<HTMLInputElement>('input[aria-label="Custom amount in whole dollars"]')!;
    expect(document.activeElement).toBe(input);

    await act(async () => setInputValue(input, "2"));
    expect(dialog.querySelector('[role="alert"]')?.textContent).toBe("Enter a whole dollar amount from $5 to $500.");
    const submitBtn = dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(submitBtn.disabled).toBe(true);
    expect(submitBtn.textContent?.trim()).toBe("Add hours");

    await act(async () => setInputValue(input, "15"));
    expect(dialog.querySelector('[role="alert"]')).toBeNull();
    expect(submitBtn.disabled).toBe(false);
    expect(submitBtn.textContent?.trim()).toBe("Add 75 h for $15");

    await act(async () => {
      dialog.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(startCheckout).toHaveBeenCalledWith({ pack_id: "custom", amount_cents: 1500 });
    expect(openUrl).toHaveBeenCalledWith("https://checkout.stripe.test/c/pay_123");
    expect(onCheckoutStarted).toHaveBeenCalledTimes(1);
    expect(onCheckoutStarted).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "topup", packId: "custom", amountCents: 1500 }),
      expect.objectContaining({ pack_id: "custom", amount_cents: 1500 }),
    );
    expect(recordProductEvent).toHaveBeenCalledExactlyOnceWith({
      event_type: "cloud_paywall_shown",
      event_properties: { mode: "topup" },
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
  }
});

it("CloudTopUpDialog renders Free paywall with Pro comparison and wake mode with machine name", async () => {
  const onOpenPlans = vi.fn();
  const { root } = createHost();
  try {
    await act(async () =>
      root.render(
        <CloudTopUpDialog
          mode="free"
          usage={{ ...USAGE, allowance: 0, purchased: 0, remaining: 0, used: 0 }}
          currentPlan="free"
          purchases
          onClose={() => {}}
          onOpenPlans={onOpenPlans}
        />,
      ),
    );
    const dialog = document.querySelector<HTMLFormElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain("Start your cloud machine");
    expect(dialog.textContent).toContain("Or include 10 h every month with Pro");
    const viewPro = Array.from(dialog.querySelectorAll("button")).find((b) => b.textContent?.trim() === "View Pro")!;
    await act(async () => viewPro.click());
    expect(onOpenPlans).toHaveBeenCalledTimes(1);

    await act(async () =>
      root.render(
        <CloudTopUpDialog
          mode="wake"
          usage={{ ...USAGE, remaining: 0, purchased: 0 }}
          currentPlan="pro"
          machineId="cm_1"
          machineName="Scratch"
          purchases
          onClose={() => {}}
        />,
      ),
    );
    const wakeDialog = document.querySelector<HTMLFormElement>('[role="dialog"]')!;
    expect(wakeDialog.textContent).toContain("Top up to wake Scratch");
    expect(wakeDialog.querySelector<HTMLButtonElement>('button[type="submit"]')?.textContent?.trim()).toBe("Pay $10 and wake Scratch");
    expect(recordProductEvent).toHaveBeenCalledWith({
      event_type: "cloud_paywall_shown",
      event_properties: { mode: "free" },
    });
    expect(recordProductEvent).toHaveBeenCalledWith({
      event_type: "cloud_paywall_shown",
      event_properties: { mode: "wake" },
    });
  } finally {
    await act(async () => root.unmount());
  }
});

it("CloudMachineDrawer wires inline Redeem code states, config idle sleep, and delete unpushed-work confirmation", async () => {
  const onRedeem = vi.fn()
    .mockRejectedValueOnce(new CloudApiError({ status: 400, code: "expired", message: "Promo code has expired" }))
    .mockResolvedValueOnce({
      schema_version: 1,
      status: "redeemed",
      already_redeemed: false,
      hours: 10,
      expires_at: null,
      remaining: 48.8,
      purchased: 45,
    });
  const onDelete = vi.fn(async () => true);
  const onClose = vi.fn();
  const { host, root } = createHost();
  try {
    await act(async () =>
      root.render(
        <CloudMachineDrawer
          machine={MACHINE}
          usage={USAGE}
          planId="pro"
          idleSleepMinutes={15}
          onClose={onClose}
          onTopUp={() => {}}
          onRedeem={onRedeem}
          onSleep={async () => {}}
          onWake={async () => {}}
          onDelete={onDelete}
        />,
      ),
    );
    expect(host.textContent).toContain("After 15 min idle");
    expect(host.querySelector('[data-testid="cloud-usage-remaining"]')?.textContent).toBe("38.8 h");
    expect(host.querySelector('input[aria-label="Promo code"]')).toBeNull();

    const redeemToggle = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Redeem code")!;
    await act(async () => redeemToggle.click());
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Promo code"]')!;
    await act(async () => setInputValue(input, "launch24"));
    const form = input.closest("form")!;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("This code has expired.");
    expect(input.value).toBe("launch24");

    await act(async () => setInputValue(input, "launch25"));
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(onRedeem).toHaveBeenLastCalledWith("LAUNCH25");
    expect(host.querySelector('input[aria-label="Promo code"]')).toBeNull();
    expect(host.querySelector('[role="status"]')?.textContent).toContain("Added 10 h from LAUNCH25.");

    const deleteLink = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Delete machine")!;
    await act(async () => deleteLink.click());
    expect(onDelete).not.toHaveBeenCalled();
    expect(host.textContent).toContain("unpushed work");
    const confirmDelete = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="group"] button')).find((b) => b.textContent?.trim() === "Delete machine")!;
    await act(async () => confirmDelete.click());
    expect(onDelete).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
  }
});

it("CloudMachineDrawer wires Archive now with confirmation, displays Hot/Archived tier and 1-day auto-archive copy in drawer and usage", async () => {
  const onArchive = vi.fn(async () => ({ ok: true }));
  const usageWithStorage: CloudUsagePayload = {
    ...USAGE,
    storage: {
      hot_gb_month_rate_cents: 30,
      hot_days: 1,
      purge_days: 90,
      purge_warning_days: [7, 1],
      cold_archive_included: true,
      total_allocated_gb: 10,
      total_used_bytes: 0,
      total_hot_monthly_cost_cents: 300,
      machines: [
        {
          machine_id: "cm_1",
          name: "Scratch",
          tier: "hot",
          allocated_gb: 10,
          used_bytes: 0,
          used_gb: 0,
          hot_monthly_cost_cents: 300,
          hot_accrued_cents: 0,
          cold_included: true,
          archive_generation: 1,
          disk_full: false,
          volume_upgrade_max_gb: 500,
        },
        {
          machine_id: "cm_2",
          name: "VaultBox",
          tier: "cold",
          allocated_gb: 0,
          used_bytes: 1024,
          used_gb: 0,
          hot_monthly_cost_cents: 0,
          hot_accrued_cents: 0,
          cold_included: true,
          archive_generation: 2,
          disk_full: false,
          volume_upgrade_max_gb: 500,
        },
      ],
    },
  };
  const { host, root } = createHost();
  try {
    // 1. Asleep hot machine shows Hot tier, 1-day auto-archive copy, usage tiers, and Archive now confirmation
    await act(async () =>
      root.render(
        <CloudMachineDrawer
          machine={{ ...MACHINE, state: "asleep", storage_tier: "hot" }}
          usage={usageWithStorage}
          planId="pro"
          idleSleepMinutes={15}
          onClose={() => {}}
          onTopUp={() => {}}
          onRedeem={async () => ({
            schema_version: 1,
            status: "redeemed",
            already_redeemed: false,
            hours: 1,
            expires_at: null,
            remaining: 39.8,
            purchased: 36,
          })}
          onSleep={async () => {}}
          onArchive={onArchive}
          onWake={async () => {}}
          onDelete={async () => false}
        />,
      ),
    );
    expect(host.querySelector('[data-testid="cloud-machine-storage-tier"]')?.textContent).toBe("Hot");
    expect(host.textContent).toContain("Wakes in seconds");
    expect(host.textContent).toContain("auto-archives after 1 day asleep");
    expect(host.querySelector('[data-testid="cloud-storage-tier-cm_1"]')?.textContent).toContain("Hot");
    expect(host.querySelector('[data-testid="cloud-storage-tier-cm_2"]')?.textContent).toContain("Archived - wakes in ~2 min");

    const archiveTrigger = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Archive now")!;
    expect(archiveTrigger).toBeDefined();
    await act(async () => archiveTrigger.click());
    expect(onArchive).not.toHaveBeenCalled();

    const confirmGroup = host.querySelector('[role="group"][aria-label="Archive Scratch"]')!;
    expect(confirmGroup.textContent).toContain(
      "Free its disk now; only your sessions, settings, memory and repo state are kept, free of charge. Repos re-clone on the next wake.",
    );
    expect(confirmGroup.textContent).toContain("Archived - wakes in ~2 min");

    const cancelBtn = Array.from(confirmGroup.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Cancel")!;
    await act(async () => cancelBtn.click());
    expect(host.querySelector('[role="group"][aria-label="Archive Scratch"]')).toBeNull();
    expect(onArchive).not.toHaveBeenCalled();

    const archiveTriggerAgain = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Archive now")!;
    await act(async () => archiveTriggerAgain.click());
    const confirmBtn = Array.from(
      host.querySelectorAll<HTMLButtonElement>('[role="group"][aria-label="Archive Scratch"] button'),
    ).find((b) => b.textContent?.trim() === "Archive now")!;
    await act(async () => confirmBtn.click());
    expect(onArchive).toHaveBeenCalledTimes(1);

    // 2. Archived (cold) machine displays Archived tier and hides Archive now
    await act(async () =>
      root.render(
        <CloudMachineDrawer
          machine={{ ...MACHINE, machine_id: "cm_2", name: "VaultBox", state: "asleep", storage_tier: "cold" }}
          usage={usageWithStorage}
          planId="pro"
          idleSleepMinutes={15}
          onClose={() => {}}
          onTopUp={() => {}}
          onRedeem={async () => ({
            schema_version: 1,
            status: "redeemed",
            already_redeemed: false,
            hours: 1,
            expires_at: null,
            remaining: 39.8,
            purchased: 36,
          })}
          onSleep={async () => {}}
          onArchive={onArchive}
          onWake={async () => {}}
          onDelete={async () => false}
        />,
      ),
    );
    expect(host.querySelector('[data-testid="cloud-machine-storage-tier"]')?.textContent).toBe("Archived - wakes in ~2 min");
    expect(host.textContent).toContain("auto-archives after 1 day asleep");
    expect(Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Archive now")).toBeUndefined();
  } finally {
    await act(async () => root.unmount());
  }
});

it("CloudMachineDrawer resolves machine names in Storage when backend storage rows omit name", async () => {
  const usageWithoutNames: CloudUsagePayload = {
    ...USAGE,
    storage: {
      hot_gb_month_rate_cents: 30,
      hot_days: 1,
      purge_days: 90,
      purge_warning_days: [7, 1],
      cold_archive_included: true,
      total_allocated_gb: 20,
      total_used_bytes: 0,
      total_hot_monthly_cost_cents: 600,
      machines: [
        {
          machine_id: "cm_1",
          name: null,
          tier: "hot",
          allocated_gb: 10,
          used_bytes: 0,
          used_gb: 0,
          hot_monthly_cost_cents: 300,
          hot_accrued_cents: 0,
          cold_included: true,
          archive_generation: 1,
          disk_full: false,
          volume_upgrade_max_gb: 500,
        },
        {
          machine_id: "cm_2",
          name: "cm_2",
          tier: "cold",
          allocated_gb: 10,
          used_bytes: 0,
          used_gb: 0,
          hot_monthly_cost_cents: 0,
          hot_accrued_cents: 0,
          cold_included: true,
          archive_generation: 1,
          disk_full: false,
          volume_upgrade_max_gb: 500,
        },
      ],
    },
  };
  const { host, root } = createHost();
  try {
    await act(async () =>
      root.render(
        <CloudMachineDrawer
          machine={MACHINE}
          machines={[
            MACHINE,
            { ...MACHINE, machine_id: "cm_2", name: "VaultBox", state: "asleep" },
          ]}
          usage={usageWithoutNames}
          planId="pro"
          idleSleepMinutes={15}
          onClose={() => {}}
          onTopUp={() => {}}
          onRedeem={async () => ({
            schema_version: 1,
            status: "redeemed",
            already_redeemed: false,
            hours: 1,
            expires_at: null,
            remaining: 39.8,
            purchased: 36,
          })}
          onSleep={async () => {}}
          onWake={async () => {}}
          onDelete={async () => false}
        />,
      ),
    );
    const first = host.querySelector('[data-testid="cloud-storage-tier-cm_1"]')?.textContent ?? "";
    const second = host.querySelector('[data-testid="cloud-storage-tier-cm_2"]')?.textContent ?? "";
    expect(first).toContain("Scratch");
    expect(first).not.toContain("cm_1");
    expect(second).toContain("VaultBox");
    expect(second).not.toContain("cm_2");
  } finally {
    await act(async () => root.unmount());
  }
});

it("CloudMachineDrawer matches storage tier by machine_id when two machines share the same name", async () => {
  const sharedNameUsage: CloudUsagePayload = {
    ...USAGE,
    storage: {
      hot_gb_month_rate_cents: 30,
      hot_days: 1,
      purge_days: 90,
      purge_warning_days: [7, 1],
      cold_archive_included: true,
      total_allocated_gb: 20,
      total_used_bytes: 0,
      total_hot_monthly_cost_cents: 300,
      machines: [
        {
          machine_id: "cm_dup_a",
          name: "SharedBox",
          tier: "hot",
          allocated_gb: 10,
          used_bytes: 0,
          used_gb: 0,
          hot_monthly_cost_cents: 300,
          hot_accrued_cents: 0,
          cold_included: true,
          archive_generation: 1,
          disk_full: false,
          volume_upgrade_max_gb: 500,
        },
        {
          machine_id: "cm_dup_b",
          name: "SharedBox",
          tier: "cold",
          allocated_gb: 10,
          used_bytes: 0,
          used_gb: 0,
          hot_monthly_cost_cents: 0,
          hot_accrued_cents: 0,
          cold_included: true,
          archive_generation: 1,
          disk_full: false,
          volume_upgrade_max_gb: 500,
        },
      ],
    },
  };
  const machineA: CloudReceipt = { ...MACHINE, machine_id: "cm_dup_a", name: "SharedBox", state: "asleep", storage_tier: "hot" };
  const machineB: CloudReceipt = { ...MACHINE, machine_id: "cm_dup_b", name: "SharedBox", state: "asleep", storage_tier: "cold" };
  const { host, root } = createHost();
  try {
    await act(async () =>
      root.render(
        <CloudMachineDrawer
          machine={machineB}
          machines={[machineA, machineB]}
          usage={sharedNameUsage}
          planId="pro"
          idleSleepMinutes={15}
          onClose={() => {}}
          onTopUp={() => {}}
          onRedeem={async () => ({
            schema_version: 1,
            status: "redeemed",
            already_redeemed: false,
            hours: 1,
            expires_at: null,
            remaining: 39.8,
            purchased: 36,
          })}
          onSleep={async () => {}}
          onWake={async () => {}}
          onDelete={async () => false}
        />,
      ),
    );
    expect(host.querySelector('[data-testid="cloud-machine-storage-tier"]')?.textContent).toBe("Archived - wakes in ~2 min");

    await act(async () =>
      root.render(
        <CloudMachineDrawer
          machine={machineA}
          machines={[machineA, machineB]}
          usage={sharedNameUsage}
          planId="pro"
          idleSleepMinutes={15}
          onClose={() => {}}
          onTopUp={() => {}}
          onRedeem={async () => ({
            schema_version: 1,
            status: "redeemed",
            already_redeemed: false,
            hours: 1,
            expires_at: null,
            remaining: 39.8,
            purchased: 36,
          })}
          onSleep={async () => {}}
          onWake={async () => {}}
          onDelete={async () => false}
        />,
      ),
    );
    expect(host.querySelector('[data-testid="cloud-machine-storage-tier"]')?.textContent).toBe("Hot");
  } finally {
    await act(async () => root.unmount());
  }
});

it.each([
  ["Low on hours", { ...USAGE, remaining: 9, warnings: { epoch: 2, pct80_at: 101 } }],
  ["Out of hours", { ...USAGE, remaining: 0, warnings: { epoch: 2, exhausted_at: 103 } }],
] as const)("shows %s in the cloud drawer with a Top up action", async (label, usage) => {
  const { host, root } = createHost();
  const onTopUp = vi.fn();
  try {
    await act(async () => root.render(
      <CloudMachineDrawer
        machine={{ ...MACHINE, state: "asleep" }}
        usage={usage}
        idleSleepMinutes={15}
        onClose={() => {}}
        onTopUp={onTopUp}
        onRedeem={vi.fn()}
        onSleep={vi.fn()}
        onWake={vi.fn()}
        onDelete={vi.fn()}
      />,
    ));
    expect(host.textContent).toContain(label);
    const topUp = Array.from(host.querySelectorAll("button")).find((button) => button.textContent?.trim() === "Top up");
    expect(topUp).toBeDefined();
    await act(async () => topUp!.click());
    expect(onTopUp).toHaveBeenCalledExactlyOnceWith(false);
  } finally {
    await act(async () => root.unmount());
  }
});

it("shows Archiving and withholds Archive now until a cold machine receipt arrives", async () => {
  const { host, root } = createHost();
  const onArchive = vi.fn();
  const render = (storage_tier: CloudReceipt["storage_tier"]) => act(async () => root.render(
    <CloudMachineDrawer
      machine={{ ...MACHINE, state: "asleep", storage_tier }}
      usage={USAGE}
      idleSleepMinutes={15}
      onClose={() => {}}
      onTopUp={vi.fn()}
      onRedeem={vi.fn()}
      onSleep={vi.fn()}
      onArchive={onArchive}
      onWake={vi.fn()}
      onDelete={vi.fn()}
    />,
  ));
  const archiveButton = () => Array.from(host.querySelectorAll("button"))
    .find((button) => button.textContent?.trim() === "Archive now");
  try {
    await render("hot");
    expect(archiveButton()).toBeDefined();
    await act(async () => archiveButton()!.click());
    await render("evicting");
    expect(host.textContent).toContain("Archiving…");
    expect(archiveButton()).toBeUndefined();
    expect(onArchive).not.toHaveBeenCalled();
    await render("cold");
    expect(host.textContent).toContain("Archived");
  } finally {
    await act(async () => root.unmount());
  }
});
