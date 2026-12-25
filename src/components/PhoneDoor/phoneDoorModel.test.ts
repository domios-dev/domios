import { describe, expect, it } from "vitest";
import { buildPhonePairingUrl, derivePhoneDoorState } from "./phoneDoorModel";
import { webUiSnapshot } from "../MeshPanel/webUiFixture.testdata";

describe("buildPhonePairingUrl", () => {
  it("encodes fragment-only payload with HTTPS preferred over Tailscale HTTP and strips non-Tailscale HTTP", () => {
    const url = buildPhonePairingUrl({
      machineName: "Studio Mac",
      code: "abcDEF0123456789_-abcd",
      addresses: [
        "http://192.168.1.20:7685/",
        "http://127.0.0.1:7685/",
        "http://100.64.1.2:7685/",
        "https://studio.tail1234.ts.net/",
      ],
    });
    expect(url.startsWith("https://domios.dev/app#")).toBe(true);
    const fragment = url.split("#")[1];
    expect(fragment).toBe(
      "v=1&n=Studio%20Mac&c=abcDEF0123456789_-abcd&a=https%3A%2F%2Fstudio.tail1234.ts.net&a=http%3A%2F%2F100.64.1.2%3A7685",
    );
    expect(url).not.toContain("192.168.1.20");
    expect(url).not.toContain("127.0.0.1");
  });

  it("refuses to build a pairing URL when only non-Tailscale plain HTTP addresses exist", () => {
    expect(() =>
      buildPhonePairingUrl({
        machineName: "Studio",
        code: "abcDEF0123456789_-abcd",
        addresses: ["http://192.168.1.20:7685", "http://127.0.0.1:7685"],
      }),
    ).toThrow();
  });
});

describe("derivePhoneDoorState", () => {
  it("maps mesh off, Tailscale states, unproven address, and ready states", () => {
    expect(
      derivePhoneDoorState({ meshEnabled: false, loading: false, network: null, serve: null }),
    ).toEqual({ kind: "mesh_off" });

    expect(
      derivePhoneDoorState({ meshEnabled: true, loading: true, network: null, serve: null }),
    ).toEqual({ kind: "loading" });

    for (const [transportState, expected] of [
      ["not_installed", "tailscale_not_installed"],
      ["not_running", "tailscale_not_running"],
      ["signed_out", "tailscale_signed_out"],
      ["starting", "tailscale_connecting"],
    ] as const) {
      expect(
        derivePhoneDoorState({
          meshEnabled: true,
          loading: false,
          network: {
            transport: {
              display_name: "Tailscale",
              state: transportState,
              identity: null,
              network_name: null,
              addresses: [],
              peer_listener: true,
              encrypted: true,
              setup_actions: [],
            },
          },
          serve: null,
        }),
      ).toEqual({ kind: expected });
    }

    expect(
      derivePhoneDoorState({
        meshEnabled: true,
        loading: false,
        network: {
          transport: {
            display_name: "Tailscale",
            state: "connected",
            identity: null,
            network_name: null,
            addresses: [],
            peer_listener: true,
            encrypted: true,
            setup_actions: [],
          },
          local_ip: "192.168.1.20",
        },
        serve: null,
      }),
    ).toEqual({ kind: "tailscale_connecting" });

    expect(
      derivePhoneDoorState({
        meshEnabled: true,
        loading: false,
        network: {
          transport: {
            display_name: "Tailscale",
            state: "connected",
            identity: null,
            network_name: null,
            addresses: ["100.64.1.2"],
            peer_listener: true,
            encrypted: true,
            setup_actions: [],
          },
          tailscale_ip: "100.64.1.2",
        },
        serve: null,
      }),
    ).toEqual({ kind: "ready" });

    expect(
      derivePhoneDoorState({
        meshEnabled: true,
        loading: false,
        network: null,
        serve: { installed: true, active: true, snapshot: webUiSnapshot("ready") },
      }),
    ).toEqual({ kind: "ready" });
  });
});
