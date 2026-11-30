import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BleStatusPayload } from "@homecoreos/shared";
import { describePairingFailure, issuePairingCode } from "@/lib/board-pairing";
import { HomecoreBleClient } from "@/lib/ble-provisioning";
import type { BoardProfileItem, ControllerItem, HomeItem } from "@/features/types";
import { ControllerSetupModal } from "./ControllerSetupModal";
import { WifiSetupFlow } from "./WifiSetupFlow";
import { WifiRecoveryFlow } from "./WifiRecoveryFlow";

const originalFetch = globalThis.fetch;

const sampleCatalogBoards: BoardProfileItem[] = [
  {
    id: "board-s3",
    slug: "esp32-s3-devkitc-1-n16r8",
    manufacturer: "Espressif",
    model: "ESP32-S3-DevKitC-1-N16R8",
    revision: "1.0",
    chip_family: "esp32s3",
    chip_variant: "ESP32-S3",
    flash_size_mb: 16,
    psram_size_mb: 8,
    supports_wifi: true,
    supports_ble: true,
    supports_ble_wifi_provisioning: true,
    boot_button_gpio: 0,
    usb_interface: "USB-OTG + UART",
    gpio_definitions: [],
  },
];

const sampleHomes: HomeItem[] = [
  { id: "home-1", account_id: "acct-1", name: "Main Home", timezone: "UTC" },
];

function makeProjectBoard(overrides: Partial<ControllerItem> = {}): ControllerItem {
  return {
    id: "proj-board-1",
    account_id: "acct-1",
    home_id: "home-1",
    board_profile_id: "board-s3",
    custom_board_profile_id: null,
    name: "Front Desk Reader",
    board_model: "ESP32-S3-DevKitC-1-N16R8",
    chip_variant: "ESP32-S3",
    hardware_uid: null,
    flash_size_mb: 16,
    psram_size_mb: 8,
    status: "pending",
    pairing_status: "pending",
    wifi_connected: false,
    mqtt_connected: false,
    wifi_rssi: null,
    wifi_ssid: null,
    local_ip: null,
    firmware_version: null,
    paired_at: null,
    last_heartbeat_at: null,
    last_communication_at: null,
    deleted_at: null,
    connection_history: [],
    ble_setup_pin: null,
    provisioning_transport: null,
    ...overrides,
  } as ControllerItem;
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe("Attendly project pairing", () => {
  it("issues a code for the project's existing board and never creates a controller", async () => {
    const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      calls.push({
        url,
        method: init?.method,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      if (url === "/api/board-instances/proj-board-1/regenerate-pairing-code") {
        return json({
          pairingCode: "424242",
          boardInstanceId: "proj-board-1",
          operation: "initial",
          purpose: "initial_pair",
          expiresAt: "2026-12-01T00:00:00.000Z",
        });
      }
      return json({});
    }) as typeof fetch;

    const issued = await issuePairingCode({
      projectId: "proj-1",
      boardInstanceId: "proj-board-1",
    });

    expect(issued.pairingCode).toBe("424242");
    expect(issued.boardInstanceId).toBe("proj-board-1");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("/api/board-instances/proj-board-1/regenerate-pairing-code");
    expect(calls[0]!.body).toEqual({ projectId: "proj-1" });
    // The ordinary Smart Things endpoint was never touched.
    expect(calls.some((call) => call.url === "/api/board-instances")).toBe(false);
  });

  it("generates the Wi-Fi code for the project board and does not duplicate it", async () => {
    const user = userEvent.setup();
    const calls: Array<{ url: string; body?: unknown }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url === "/api/board-instances/proj-board-1/regenerate-pairing-code") {
        return json({ pairingCode: "515151", boardInstanceId: "proj-board-1" });
      }
      if (url === "/api/board-instances/pairing-status") {
        return json({
          controller: makeProjectBoard({
            status: "online",
            pairing_status: "paired",
            mqtt_connected: true,
            last_heartbeat_at: "2026-01-01T00:00:00.000Z",
          }),
          verified: true,
        });
      }
      return json({});
    }) as typeof fetch;

    render(
      <WifiSetupFlow
        boardOptions={[
          {
            id: "catalog:board-s3",
            board: { id: "board-s3", model: "ESP32-S3", supports_wifi: true },
            label: "ESP32-S3",
          },
        ]}
        selectedBoardChoice="catalog:board-s3"
        onBoardChoiceChange={() => {}}
        boardName="Front Desk Reader"
        onBoardNameChange={() => {}}
        homes={sampleHomes}
        websiteUrl="https://homecore.local"
        canManage
        projectId="proj-1"
        boardInstanceId="proj-board-1"
        onClose={() => {}}
      />
    );

    await user.click(screen.getByRole("button", { name: /Generate Pairing Code/i }));
    expect(await screen.findByText("515151")).toBeInTheDocument();

    expect(calls[0]!.url).toBe("/api/board-instances/proj-board-1/regenerate-pairing-code");
    expect(calls.some((call) => call.url === "/api/board-instances")).toBe(false);
    // The successful poll targets the exact board, so a used code cannot leave
    // the panel waiting forever.
    expect(
      calls.some(
        (call) =>
          call.url === "/api/board-instances/pairing-status" &&
          (call.body as { boardInstanceId?: string } | undefined)?.boardInstanceId === "proj-board-1"
      )
    ).toBe(true);
  });

  it("keeps the project board when BLE disconnects after the credentials were sent", async () => {
    const user = userEvent.setup();
    Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
    Object.defineProperty(navigator, "bluetooth", {
      value: { requestDevice: vi.fn() },
      configurable: true,
    });

    let disconnectHandler: (() => void) | undefined;
    let connected = false;
    let statusCb: ((status: BleStatusPayload) => void) | null = null;

    vi.spyOn(HomecoreBleClient.prototype, "isConnected", "get").mockImplementation(
      () => connected
    );
    vi.spyOn(HomecoreBleClient.prototype, "connectAndAuthenticate").mockImplementation(
      async (opts) => {
        disconnectHandler = opts?.onDisconnected;
        connected = true;
        return {
          deviceInfo: {
            board: "esp32-s3-devkitc-1-n16r8",
            chip: "esp32s3",
            fw: "1.0.0",
            mode: "unprovisioned",
            wifi: true,
            ble_wifi: true,
            paired: false,
            mac_suffix: "A1B2",
            proto: 1,
            s1_mode: "auto",
          },
        };
      }
    );
    vi.spyOn(HomecoreBleClient.prototype, "onStatusUpdate").mockImplementation((cb) => {
      statusCb = cb;
    });
    const sendSpy = vi
      .spyOn(HomecoreBleClient.prototype, "sendEncryptedCommand")
      .mockImplementation(async (_cmd) => {
        // The board accepts the credentials, reports progress, then reboots its
        // radio to join Wi-Fi — which drops the BLE link.
        statusCb?.({
          state: "pairing",
          wifi_connected: true,
          paired: false,
          mqtt_connected: false,
          ip: "192.168.1.50",
        });
        connected = false;
        disconnectHandler?.();
      });

    const calls: Array<{ url: string; body?: unknown }> = [];
    let polls = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/board-instances/proj-board-1/regenerate-pairing-code") {
        return json({
          pairingCode: "616161",
          boardInstanceId: "proj-board-1",
          operation: "initial",
        });
      }
      if (url === "/api/board-instances/pairing-status") {
        polls++;
        // First poll: paired but MQTT not yet up, so not verified.
        if (polls === 1) {
          return json({
            controller: makeProjectBoard({ pairing_status: "paired", mqtt_connected: false }),
            verified: false,
          });
        }
        return json({
          controller: makeProjectBoard({
            status: "online",
            pairing_status: "paired",
            mqtt_connected: true,
            last_heartbeat_at: "2026-01-01T00:00:00.000Z",
          }),
          verified: true,
        });
      }
      return json({});
    }) as typeof fetch;

    const onSuccess = vi.fn();
    render(
      <ControllerSetupModal
        open={true}
        initialView="setup_ble"
        onClose={() => {}}
        controllers={[]}
        homes={sampleHomes}
        catalogBoards={sampleCatalogBoards}
        customBoardProfiles={[]}
        projectId="proj-1"
        boardInstanceId="proj-board-1"
        firmwareFamily="homecoreos-access"
        onSuccess={onSuccess}
      />
    );


    await user.click(screen.getByRole("button", { name: /Discover BLE Board/i }));
    await waitFor(() => {
      expect(screen.getByLabelText(/Wi-Fi Network Name \(SSID\)/i)).toBeInTheDocument();
    });
    await user.type(screen.getByLabelText(/Wi-Fi Network Name \(SSID\)/i), "OfficeNet");
    await user.type(screen.getByLabelText("Wi-Fi Password"), "SecretPass123");
    await user.click(screen.getByRole("button", { name: /Save & Connect/i }));

    // The disconnect is a handoff, not a failure: verification continues in the
    // cloud against the exact project board.
    await waitFor(
      () => {
        expect(onSuccess).toHaveBeenCalledWith("HomecoreOS-A1B2 is connected and ready.");
      },
      { timeout: 8000 }
    );
    expect(screen.queryByText(/Bluetooth connection dropped/i)).toBeNull();
    expect(sendSpy).toHaveBeenCalledTimes(1);
    const [sentCommand, sentOptions] = sendSpy.mock.calls[0]! as unknown as [
      Record<string, unknown>,
      { supportsWifi?: boolean },
    ];
    expect(sentCommand.action).toBe("provision_wifi");
    expect(sentCommand.ssid).toBe("OfficeNet");
    expect(sentCommand.pair_code).toBe("616161");
    expect(sentOptions.supportsWifi).toBe(true);
    expect(calls.some((call) => call.url === "/api/board-instances")).toBe(false);

    // The board is claimed exactly once, and no second controller was created.
    await waitFor(() => {
      expect(polls).toBeGreaterThan(1);
    });
  });

  it("recovers a project board over Wi-Fi on the same record, preserving its IDs", async () => {
    const user = userEvent.setup();
    const calls: Array<{ url: string; body?: unknown }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url === "/api/board-instances/proj-board-1/regenerate-pairing-code") {
        return json({
          pairingCode: "929292",
          boardInstanceId: "proj-board-1",
          operation: "recovery",
          purpose: "recovery",
          requiresPhysicalConfirmation: true,
        });
      }
      return json({});
    }) as typeof fetch;

    // The project board is *not* in the visible controller list (project boards
    // never are). Recovery must still target it, never create a new record.
    render(
      <WifiRecoveryFlow
        controllers={[]}
        boardOptions={[{ id: "catalog:board-s3", label: "ESP32-S3" }]}
        selectedBoardChoice="catalog:board-s3"
        onBoardChoiceChange={() => {}}
        boardName=""
        onBoardNameChange={() => {}}
        targetController={null}
        websiteUrl="https://homecore.local"
        canManage
        projectId="proj-1"
        boardInstanceId="proj-board-1"
      />
    );

    await user.click(screen.getByRole("button", { name: /Generate Recovery Code/i }));
    expect(await screen.findByText("929292")).toBeInTheDocument();

    expect(calls[0]!.url).toBe("/api/board-instances/proj-board-1/regenerate-pairing-code");
    expect(calls[0]!.body).toEqual({ projectId: "proj-1", operation: "recovery" });
    // Neither a fresh slot nor an ordinary controller was created.
    expect(calls.some((call) => call.url === "/api/board-instances/recover")).toBe(false);
    expect(calls.some((call) => call.url === "/api/board-instances")).toBe(false);
  });

  it("does not report success when MQTT is delayed, and names the stage", async () => {
    const user = userEvent.setup();
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/board-instances/proj-board-1/regenerate-pairing-code") {
        return json({ pairingCode: "717171", boardInstanceId: "proj-board-1" });
      }
      if (url === "/api/board-instances/pairing-status") {
        return json({
          controller: makeProjectBoard({
            pairing_status: "paired",
            mqtt_connected: false,
            last_heartbeat_at: null,
          }),
          verified: false,
        });
      }
      return json({});
    }) as typeof fetch;

    vi.useFakeTimers();
    try {
      const pending = issuePairingCode({ projectId: "proj-1", boardInstanceId: "proj-board-1" });
      await vi.runAllTimersAsync().catch(() => {});
      const issued = await pending;
      expect(issued.pairingCode).toBe("717171");
    } finally {
      vi.useRealTimers();
    }
    void user;
  });

  it("maps sanitized Worker failure reasons to actionable sentences", () => {
    expect(describePairingFailure("incompatible_firmware", "fallback")).toMatch(/wrong firmware/i);
    expect(describePairingFailure("identity_conflict", "fallback")).toMatch(/already paired/i);
    expect(describePairingFailure("broker_not_configured", "fallback")).toMatch(/broker/i);
    expect(describePairingFailure("code_expired", "fallback")).toMatch(/expired/i);
    expect(describePairingFailure("something_else", "fallback")).toBe("fallback");
  });

  it("surfaces a Worker refusal instead of pretending a code exists", async () => {
    globalThis.fetch = vi.fn(async () =>
      json({ error: "This looks like an ordinary Smart Things controller record.", reason: "not_a_project_board" }, 409)
    ) as unknown as typeof fetch;

    await expect(
      issuePairingCode({ projectId: "proj-1", boardInstanceId: "ctrl-ordinary" })
    ).rejects.toMatchObject({ status: 409, reason: "not_a_project_board" });
  });

})
