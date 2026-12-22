import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { jsonResponse } from "@/test/http";

const originalFetch = globalThis.fetch;


function userSessionPayload(overrides?: {
  onboarding?: Record<string, unknown>;
  accountStatus?: string;
}) {
  return {
    user: {
      id: "u1",
      email: "new@example.com",
      fullName: "New Owner",
      appearancePreference: "system",
      timezone: "UTC",
    },
    account: {
      id: "a1",
      name: "New Home",
      slug: "new-home",
      status: overrides?.accountStatus ?? "active",
      staffRole: "owner",
    },
    accounts: [
      {
        id: "a1",
        name: "New Home",
        slug: "new-home",
        status: overrides?.accountStatus ?? "active",
        staffRole: "owner",
      },
    ],
    onboarding: overrides?.onboarding ?? {
      required: false,
      step: 4,
      completedAt: "2026-11-01T00:00:00.000Z",
      startedAt: "2026-10-30T00:00:00.000Z",
    },
    platformDefaultTimezone: "UTC",
    effectiveTimezone: "UTC",
  };
}

describe("HomecoreOS SPA routing & console isolation", () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
    window.history.pushState({}, "", "/");
  });

  it("renders Customer Sign In when unauthenticated on /", async () => {
    globalThis.fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/auth/me")) {
        return jsonResponse({ error: "Authentication required." }, 401);
      }
      return jsonResponse({});
    }) as typeof fetch;

    window.history.pushState({}, "", "/");
    render(<App />);

    await waitFor(() => {
      expect(
        screen.getByRole("heading", { name: /Welcome Home/i })
      ).toBeInTheDocument();
    });
    expect(screen.getAllByText(/HomecoreOS/i).length).toBeGreaterThan(0);
    expect(
      screen.getByRole("button", { name: /Sign In to User Console/i })
    ).toBeInTheDocument();
  });

  it("renders Admin Bootstrap when unauthenticated on /admin and no platform admin exists", async () => {
    globalThis.fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/admin/auth/me")) {
        return jsonResponse({ error: "Admin auth required." }, 401);
      }
      if (url.endsWith("/api/admin/auth/bootstrap-status")) {
        return jsonResponse({ needsBootstrap: true });
      }
      return jsonResponse({});
    }) as typeof fetch;

    window.history.pushState({}, "", "/admin");
    render(<App />);

    await waitFor(() => {
      expect(
        screen.getByRole("heading", { name: /Bootstrap Root Administrator/i })
      ).toBeInTheDocument();
    });
    expect(
      screen.getByRole("button", { name: /Create Initial Super Admin/i })
    ).toBeInTheDocument();
  });

  it("renders authenticated Customer Console with Interactive 2D Floor Plan, timezone, and no Admin routes", async () => {
    globalThis.fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/auth/me")) {
        return jsonResponse({
          user: {
            id: "u1",
            email: "alice@example.com",
            fullName: "Alice Owner",
            appearancePreference: "system",
            timezone: "America/New_York",
          },
          account: {
            id: "a1",
            name: "Alice Residence",
            slug: "alice-res",
            status: "active",
            staffRole: "owner",
          },
          accounts: [
            {
              id: "a1",
              name: "Alice Residence",
              slug: "alice-res",
              status: "active",
              staffRole: "owner",
            },
          ],
          platformDefaultTimezone: "UTC",
          effectiveTimezone: "America/New_York",
        });
      }
      if (url.endsWith("/api/homes/overview")) {
        return jsonResponse({
          summary: {
            totalRooms: 1,
            totalDevices: 0,
            activeDevices: 0,
            totalSwitches: 1,
            activeSwitches: 1,
            totalSensors: 0,
            totalControllers: 1,
            onlineControllers: 1,
            offlineControllers: 0,
          },
          homes: [{ id: "h1", account_id: "a1", name: "Main Home", timezone: "America/New_York" }],
          rooms: [
            {
              id: "r1",
              account_id: "a1",
              home_id: "h1",
              name: "Living Room",
              icon: "sofa",
              floor_order: 1,
              grid_col_span: 1,
              room_type: "living_room",
              floor_x: 0,
              floor_y: 0,
              floor_w: 360,
              floor_h: 280,
              layout_config: { floorStyle: "wood" },
            },
          ],
          controllers: [
            {
              id: "c1",
              account_id: "a1",
              home_id: "h1",
              name: "Hub S3",
              board_profile_id: "b1",
              custom_board_profile_id: null,
              board_model: "ESP32-S3",
              chip_family: "esp32s3",
              chip_variant: "ESP32-S3",
              flash_size_mb: 16,
              psram_size_mb: 8,
              status: "online",
              mqtt_connected: true,
              wifi_ssid: "HomeNet",
              wifi_rssi: -52,
              local_ip: "192.168.1.40",
              firmware_version: "1.0.0",
              hardware_uid: "AA:BB:CC:DD:EE:FF",
              last_heartbeat_at: null,
              last_communication_at: null,
              paired_at: null,
              connection_history: [],
            },
          ],
          switches: [
            {
              id: "sw1",
              account_id: "a1",
              home_id: "h1",
              room_id: "r1",
              board_instance_id: "c1",
              name: "Ceiling Light",
              gpio_pin: 4,
              inverted: false,
              is_on: true,
              is_online: true,
              last_changed_at: null,
            },
          ],
          devices: [],
          sensors: [],
          recentActivity: [],
        });
      }
      return jsonResponse({});
    }) as typeof fetch;

    window.history.pushState({}, "", "/");
    render(<App />);

    await waitFor(() => {
      // The floor plan header and the new preview-mode toggle both read "Home Preview".
      expect(screen.getAllByText(/^Home Preview$/i).length).toBeGreaterThan(0);
    });
    expect(screen.queryByText(/Interactive 2D Home Floor Plan/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/USER · OWNER/i)).not.toBeInTheDocument();
    expect(screen.getAllByText(/^Rooms$/i).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Rooms & Areas/i)).not.toBeInTheDocument();
    expect(screen.getByText(/Board Library/i)).toBeInTheDocument();
    expect(screen.getByText(/Ceiling Light/i)).toBeInTheDocument();
    expect(screen.getAllByText(/America\/New_York/i).length).toBeGreaterThan(0);
    expect(screen.queryByText(/EMQX Management/i)).not.toBeInTheDocument();
  });

  it("keeps the Project console separate and switches consoles without signing out", async () => {
    const fetchCalls: string[] = [];
    globalThis.fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      fetchCalls.push(url);
      if (url.endsWith("/api/auth/me")) return jsonResponse(userSessionPayload());
      if (url.endsWith("/api/homes/overview")) {
        return jsonResponse({
          summary: {
            totalRooms: 0, totalDevices: 0, activeDevices: 0, totalSwitches: 0,
            activeSwitches: 0, totalSensors: 0, totalControllers: 0,
            onlineControllers: 0, offlineControllers: 0,
          },
          homes: [], rooms: [], controllers: [], switches: [], devices: [], sensors: [], recentActivity: [],
        });
      }
      if (url.includes("/api/activity?console=project")) return jsonResponse({ activity: [] });
      if (url.includes("/api/notifications")) return jsonResponse({ notifications: [], unreadCount: 0 });
      return jsonResponse({});
    }) as typeof fetch;

    window.history.pushState({}, "", "/project-activity");
    render(<App />);

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Activity Log" })).toBeInTheDocument();
      expect(screen.getByText("Project Console")).toBeInTheDocument();
    });
    expect(screen.getByRole("navigation", { name: "Project Console" })).toBeInTheDocument();
    expect(screen.getByText("Board Firmware & Updates")).toBeInTheDocument();
    expect(screen.queryByText("Rooms")).not.toBeInTheDocument();
    expect(screen.queryByText("Smart Home Planner")).not.toBeInTheDocument();
    // Badge labels are gone from both consoles.
    expect(screen.queryByText("PROJECT CONSOLE")).not.toBeInTheDocument();
    expect(screen.queryByText("SMART HOME")).not.toBeInTheDocument();

    await userEvent.setup().click(screen.getByRole("button", { name: "Switch to Smart Home" }));
    await waitFor(() => expect(window.location.pathname).toBe("/"));
    expect(await screen.findByRole("button", { name: "Switch to Project" })).toBeInTheDocument();
    expect(screen.getAllByText("Rooms").length).toBeGreaterThan(0);
    expect(screen.queryByText("Board Firmware & Updates")).not.toBeInTheDocument();
    expect(screen.queryByText("SMART HOME")).not.toBeInTheDocument();
    expect(screen.queryByText("PROJECT CONSOLE")).not.toBeInTheDocument();

    // Switching consoles never touches the session: no sign-out happened.
    expect(fetchCalls.some((url) => url.includes("/api/auth/logout"))).toBe(false);
    expect(fetchCalls.some((url) => url.includes("/api/auth/login"))).toBe(false);
  });

  it("forces a new account into onboarding on any dashboard route", async () => {
    globalThis.fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/auth/me")) {
        return jsonResponse(
          userSessionPayload({
            onboarding: { required: true, step: 2, completedAt: null, startedAt: null },
          })
        );
      }
      return jsonResponse({});
    }) as typeof fetch;

    window.history.pushState({}, "", "/devices");
    render(<App />);

    await waitFor(() => {
      expect(
        screen.getByRole("heading", { name: /Connect Your Hardware/i })
      ).toBeInTheDocument();
    });
    // The console shell and its navigation never mount before completion.
    expect(screen.queryByText(/USER · OWNER/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("navigation")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /skip|close|dismiss/i })).toBeNull();
    // The address bar is corrected to the onboarding route.
    await waitFor(() => expect(window.location.pathname).toBe("/onboarding"));
    expect(screen.getAllByText(/Step 2 of 4/i).length).toBeGreaterThan(0);
  });

  it("lets an account that already finished onboarding straight into the console", async () => {
    globalThis.fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/auth/me")) {
        return jsonResponse(userSessionPayload());
      }
      if (url.endsWith("/api/homes/overview")) {
        return jsonResponse({
          summary: {
            totalRooms: 0,
            totalDevices: 0,
            activeDevices: 0,
            totalSwitches: 0,
            activeSwitches: 0,
            totalSensors: 0,
            totalControllers: 0,
            onlineControllers: 0,
            offlineControllers: 0,
          },
          homes: [],
          rooms: [],
          devices: [],
          switches: [],
          sensors: [],
          controllers: [],
          recentActivity: [],
        });
      }
      return jsonResponse({});
    }) as typeof fetch;

    window.history.pushState({}, "", "/");
    render(<App />);

    await waitFor(() => {
      expect(screen.getAllByText(/Board Library/i).length).toBeGreaterThan(0);
    });
    // Let the Overview data land inside the test so a late render cannot fail
    // the suite after the test has finished.
    expect(await screen.findByText(/Recent Activity/i)).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: /HomecoreOS onboarding/i })).toBeNull();
  });

  it("displays Account Paused banner and blocks operational views when customer account is paused", async () => {
    globalThis.fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/auth/me")) {
        return jsonResponse({
          user: {
            id: "u1",
            email: "alice@example.com",
            fullName: "Alice Owner",
            appearancePreference: "system",
            timezone: null,
          },
          account: {
            id: "a1",
            name: "Paused Home",
            slug: "paused-home",
            status: "paused",
            staffRole: "owner",
          },
          accounts: [
            {
              id: "a1",
              name: "Paused Home",
              slug: "paused-home",
              status: "paused",
              staffRole: "owner",
            },
          ],
          platformDefaultTimezone: "UTC",
          effectiveTimezone: "UTC",
        });
      }
      if (url.endsWith("/api/auth/sessions")) {
        return jsonResponse({ sessions: [] });
      }
      return jsonResponse({});
    }) as typeof fetch;

    window.history.pushState({}, "", "/");
    render(<App />);

    await waitFor(() => {
      expect(screen.getByText(/Account Paused/i)).toBeInTheDocument();
    });
    expect(screen.queryByText(/^Home Preview$/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/USER · OWNER/i)).not.toBeInTheDocument();
  });

  it("renders authenticated Admin Console on /admin with Dynamic Island, lavender workspace gradient, and no topbar", async () => {
    globalThis.fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/admin/auth/me")) {
        return jsonResponse({
          admin: {
            id: "adm1",
            email: "ops@homecore.local",
            fullName: "Root Operator",
            role: "super_admin",
            timezone: null,
          },
          platformDefaultTimezone: "Asia/Tokyo",
          effectiveTimezone: "Asia/Tokyo",
        });
      }
      if (url.endsWith("/api/admin/overview")) {
        return jsonResponse({
          counts: {
            accounts: 4,
            customerUsers: 7,
            controllers: 9,
            onlineControllers: 6,
            firmwareReleases: 2,
            catalogBoards: 1,
          },
          recentActivity: [],
        });
      }
      if (url.includes("/api/admin/notifications")) {
        return jsonResponse({ unreadCount: 0, notifications: [] });
      }
      return jsonResponse({});
    }) as typeof fetch;

    window.history.pushState({}, "", "/admin");
    render(<App />);

    await waitFor(() => {
      expect(
        screen.getByRole("heading", { name: /Platform Overview/i })
      ).toBeInTheDocument();
    });
    const workspaceCol = screen.getByTestId("console-workspace-column");
    expect(workspaceCol.querySelector(":scope > header")).toBeNull();
    expect(screen.getByTestId("dynamic-island-shell")).toBeInTheDocument();
    expect(workspaceCol).toHaveClass("hc-admin-lavender-bg");
    expect(screen.getByText(/Setup Status/i)).toBeInTheDocument();
    expect(screen.getByText(/EMQX Management/i)).toBeInTheDocument();
    expect(screen.getAllByText(/Asia\/Tokyo/i).length).toBeGreaterThan(0);
  });

  it("loads customer accounts cleanly for support admins without calling super-admin platform-staff or exposing write buttons", async () => {
    globalThis.fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/admin/auth/me")) {
        return jsonResponse({
          admin: {
            id: "adm-support",
            email: "support@homecore.local",
            fullName: "Support Engineer",
            role: "support",
            timezone: null,
          },
          platformDefaultTimezone: "UTC",
          effectiveTimezone: "UTC",
        });
      }
      if (url.endsWith("/api/admin/accounts")) {
        return jsonResponse({
          accounts: [
            {
              id: "acc-1",
              name: "Maple Residence",
              slug: "maple-residence",
              status: "active",
              created_at: "2026-06-01T00:00:00Z",
            },
          ],
        });
      }
      if (url.endsWith("/api/admin/platform-staff")) {
        return new Response(JSON.stringify({ error: "Forbidden" }), {
          status: 403,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/api/admin/notifications")) {
        return jsonResponse({ unreadCount: 0, notifications: [] });
      }
      return jsonResponse({});
    }) as typeof fetch;

    window.history.pushState({}, "", "/admin/accounts");
    render(<App />);

    expect(await screen.findByText("Maple Residence")).toBeInTheDocument();
    expect(screen.getByTestId("console-workspace-column")).toHaveClass(
      "hc-admin-lavender-bg"
    );
    expect(
      screen.queryByRole("button", { name: /Provision Customer Account/i })
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Pause$/i })).not.toBeInTheDocument();
  });
});
