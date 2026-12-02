import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invalidateApiCache } from "@/lib/api";
import { AttendlyAttendanceExplorer } from "./AttendlyAttendanceExplorer";
import type { ProjectDetailResponse } from "./types";

const originalFetch = globalThis.fetch;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * The Attendance Explorer's contract with the Worker: search, date filtering
 * and pagination all happen server-side — the browser only ever requests one
 * page (`limit`/`offset`) and renders what comes back. These tests pin the
 * request shapes and the search → select → individual-report flow.
 */
describe("Attendly Attendance Explorer UI", () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
    invalidateApiCache();
  });

  beforeEach(() => {
    sessionStorage.clear();
    localStorage.clear();
  });

  const DETAIL = {
    project: { timezone: "Asia/Dhaka" },
  } as unknown as ProjectDetailResponse;

  function row(overrides: Record<string, unknown>) {
    return {
      id: "r-1",
      date: "2026-12-01",
      employee_id: "emp-1",
      employee_name: "Rahim Uddin",
      employee_code: "EMP-010",
      department: "Operations",
      status: "checked_out",
      first_check_in_at: "2026-12-01T03:00:00Z",
      last_check_out_at: "2026-12-01T10:00:00Z",
      late_minutes: 0,
      worked_minutes: 420,
      scan_count: 2,
      incomplete: false,
      synthesized: false,
      notes: null,
      ...overrides,
    };
  }

  function stubExplorer(opts: {
    totalEmployees?: number;
    onExplorer?: (url: string) => void;
    employees?: Array<Record<string, unknown>>;
  }) {
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      opts.onExplorer?.(url);

      if (url.includes("/attendly/employees/search")) {
        return jsonResponse({
          employees: opts.employees ?? [
            {
              id: "emp-1",
              full_name: "Rahim Uddin",
              employee_code: "EMP-010",
              department: "Operations",
              designation: null,
              status: "active",
            },
          ],
          total: 1,
          limit: 8,
          offset: 0,
        });
      }
      if (url.includes("/attendly/employees/") && url.includes("/summary")) {
        return jsonResponse({
          from: "2026-12-01",
          to: "2026-12-01",
          timezone: "Asia/Dhaka",
          employee: {
            id: "emp-1",
            full_name: "Rahim Uddin",
            employee_code: "EMP-010",
            department: "Operations",
            designation: null,
            status: "active",
            card_uid: "A1B2C3D4",
          },
          summary: {
            presentDays: 1,
            lateDays: 0,
            absentDays: 0,
            incompleteDays: 0,
            weekendDays: 0,
            holidayDays: 0,
            totalWorkedMinutes: 420,
            totalWorkedHours: "7.00",
            totalLateMinutes: 0,
            daysInRange: 1,
          },
          status: null,
          rows: [row({ employee_id: "emp-1" })],
        });
      }
      if (url.includes("/attendly/explorer")) {
        const employeeId = /employeeId=([^&]+)/.exec(url)?.[1];
        const offset = Number(/offset=(\d+)/.exec(url)?.[1] ?? "0");
        return jsonResponse({
          from: "2026-12-01",
          to: "2026-12-01",
          timezone: "Asia/Dhaka",
          q: "",
          employeeId: employeeId ?? null,
          status: null,
          limit: 25,
          offset,
          totalEmployees: opts.totalEmployees ?? 60,
          employees: [],
          rows: employeeId
            ? [row({ employee_id: decodeURIComponent(employeeId) })]
            : offset === 0
              ? [row({}), row({ id: "r-2", employee_code: "EMP-011", employee_name: "Karim Das" })]
              : [row({ id: "r-3", employee_code: "EMP-060", employee_name: "Page Two Person" })],
        });
      }
      return jsonResponse({});
    }) as typeof fetch;
    return calls;
  }

  it("loads one server-side page and paginates with offset (never the full roster)", async () => {
    const calls = stubExplorer({ totalEmployees: 60 });
    const user = userEvent.setup();
    render(<AttendlyAttendanceExplorer projectId="proj-1" detail={DETAIL} />);

    await waitFor(() =>
      expect(screen.getByTestId("attendly-explorer-row-2026-12-01-EMP-010")).toBeInTheDocument()
    );
    // Server told us the roster size; it did not ship the roster.
    expect(screen.getAllByText(/60 employees/).length).toBeGreaterThan(0);
    expect(calls.some((c) => c.includes("limit=25") && c.includes("offset=0"))).toBe(true);

    await user.click(screen.getByRole("button", { name: "Next" }));
    await waitFor(() =>
      expect(screen.getByTestId("attendly-explorer-row-2026-12-01-EMP-060")).toBeInTheDocument()
    );
    expect(calls.some((c) => c.includes("offset=25"))).toBe(true);
    expect(screen.queryByTestId("attendly-explorer-row-2026-12-01-EMP-010")).not.toBeInTheDocument();
  });

  it("searches server-side with instant suggestions and opens the individual report", async () => {
    stubExplorer({});
    const user = userEvent.setup();
    render(<AttendlyAttendanceExplorer projectId="proj-1" detail={DETAIL} />);
    await waitFor(() =>
      expect(screen.getByTestId("attendly-explorer-row-2026-12-01-EMP-010")).toBeInTheDocument()
    );

    await user.type(screen.getByTestId("attendly-explorer-search"), "Rahim");
    const suggestion = await screen.findByTestId("attendly-explorer-suggestion-EMP-010");
    await user.click(suggestion);

    // Individual view: identification header + aggregates + employee-scoped rows.
    await waitFor(() =>
      expect(screen.getByTestId("attendly-explorer-employee-header")).toHaveTextContent(
        "Rahim Uddin"
      )
    );
    expect(screen.getByTestId("attendly-explorer-employee-header")).toHaveTextContent(
      "Card A1B2C3D4"
    );
    expect(screen.getByText("Worked hours:")).toBeInTheDocument();
    expect(screen.getByTestId("attendly-explorer-selected-employee")).toHaveTextContent(
      "EMP-010"
    );
    // No roster pagination in individual mode.
    expect(screen.queryByRole("button", { name: "Next" })).not.toBeInTheDocument();
  });

  it("sends preset date ranges and status filters to the server", async () => {
    const calls = stubExplorer({});
    const user = userEvent.setup();
    render(<AttendlyAttendanceExplorer projectId="proj-1" detail={DETAIL} />);
    await waitFor(() =>
      expect(screen.getByTestId("attendly-explorer-row-2026-12-01-EMP-010")).toBeInTheDocument()
    );

    // Preset → explicit from/to on the request (Last Month is a real range,
    // unlike the initial single-day preset where from === to).
    await user.click(screen.getByTestId("attendly-explorer-preset"));
    await user.click(screen.getByRole("option", { name: "Last Month" }));
    await waitFor(() =>
      expect(
        calls.some((c) => {
          const m = /from=([\d-]+)&to=([\d-]+)/.exec(c);
          return Boolean(m && m[1] !== m[2]);
        })
      ).toBe(true)
    );

    // Status filter is a server parameter, not a client-side slice.
    await user.click(screen.getByTestId("attendly-explorer-status"));
    await user.click(screen.getByRole("option", { name: "Late" }));
    await waitFor(() =>
      expect(calls.some((c) => c.includes("status=late"))).toBe(true)
    );
  });

  it("keeps the selected employee and range across remounts (report navigation)", async () => {
    stubExplorer({});
    const user = userEvent.setup();
    const first = render(<AttendlyAttendanceExplorer projectId="proj-1" detail={DETAIL} />);
    await waitFor(() =>
      expect(screen.getByTestId("attendly-explorer-row-2026-12-01-EMP-010")).toBeInTheDocument()
    );
    await user.type(screen.getByTestId("attendly-explorer-search"), "Rahim");
    await user.click(await screen.findByTestId("attendly-explorer-suggestion-EMP-010"));
    await waitFor(() =>
      expect(screen.getByTestId("attendly-explorer-selected-employee")).toBeInTheDocument()
    );
    first.unmount();

    // Simulates switching to another report section and back (or a refresh).
    render(<AttendlyAttendanceExplorer projectId="proj-1" detail={DETAIL} />);
    await waitFor(() =>
      expect(screen.getByTestId("attendly-explorer-selected-employee")).toHaveTextContent(
        "EMP-010"
      )
    );
    expect(screen.getByTestId("attendly-explorer-employee-header")).toBeInTheDocument();
  });
});
