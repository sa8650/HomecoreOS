import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TimezoneContext } from "@/lib/timezone";
import { jsonResponse } from "@/test/http";
import { AdminAccountsStaffPage } from "./admin/AdminAccountsAndBoardsPages";
import { CustomerAuthPage } from "./auth/CustomerAuthPage";

/**
 * Phase 1 removes the manual "Account name" field from both Create Account
 * forms. The account name and slug are derived on the server from the
 * owner's full name ("Alex Rivera's Homecore"), so the payloads must not
 * carry a client-supplied name at all.
 */

const originalFetch = globalThis.fetch;

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

type Call = { url: string; method: string; body: Record<string, unknown> | null };

function installFetchMock() {
  const calls: Call[] = [];
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    calls.push({ url, method, body });

    if (url.includes("/api/admin/accounts") && method === "POST") {
      return jsonResponse({ account: { id: "acc-new", name: "Sam Rivera's Homecore" } }, 201);
    }
    if (url.includes("/api/admin/accounts")) return jsonResponse({ accounts: [] });
    if (url.includes("/api/admin/platform-staff")) return jsonResponse({ platformStaff: [] });
    if (url.includes("/api/auth/register")) {
      return jsonResponse(
        {
          verificationRequired: true,
          email: "sam@rivera.local",
          expiresInSeconds: 600,
          resendCooldownSeconds: 60,
        },
        201
      );
    }
    if (url.includes("/api/auth/email-verification/verify")) {
      return jsonResponse({ user: {}, account: {}, onboarding: {} });
    }
    return jsonResponse({});
  }) as typeof fetch;
  return calls;
}

describe("Create Account forms without an Account Name field", () => {
  it("customer registration has no Account name input and sends no accountName", async () => {
    const calls = installFetchMock();
    const onAuthenticated = vi.fn();
    const user = userEvent.setup();
    render(<CustomerAuthPage initialTab="register" onAuthenticated={onAuthenticated} />);

    // The Account name field is gone; the Primary Home name field remains.
    expect(screen.queryByLabelText(/Account name/i)).not.toBeInTheDocument();
    const homeField = screen.getByLabelText(/Primary home name/i);
    expect(homeField).toBeInTheDocument();

    await user.type(screen.getByLabelText(/Full name/i), "Sam Rivera");
    await user.type(screen.getByLabelText(/Email address/i), "sam@rivera.local");
    await user.clear(homeField);
    await user.type(homeField, "Rivera House");
    await user.type(screen.getByLabelText(/^Password$/i), "Sup3rSecret!pw");
    await user.click(screen.getByRole("button", { name: /Create Customer Account/i }));

    // Registration stops at the email-verification step: no session yet, the
    // destination address is shown, and the code must be entered first.
    const verification = await screen.findByTestId("email-verification");
    expect(within(verification).getByText(/sam@rivera\.local/)).toBeInTheDocument();
    expect(onAuthenticated).not.toHaveBeenCalled();

    await user.type(within(verification).getByLabelText(/Six-digit code/i), "123456");
    await user.click(
      within(verification).getByRole("button", { name: /Verify & Sign In/i })
    );

    await waitFor(() => expect(onAuthenticated).toHaveBeenCalledTimes(1));
    expect(
      calls.find((c) => c.url.includes("/api/auth/email-verification/verify"))
    ).toMatchObject({
      method: "POST",
      body: { email: "sam@rivera.local", otp: "123456", purpose: "registration" },
    });
    const register = calls.find((c) => c.url.includes("/api/auth/register"))!;
    expect(register.body).not.toHaveProperty("accountName");
    expect(register.body).toMatchObject({
      fullName: "Sam Rivera",
      homeName: "Rivera House",
    });
  });

  it("admin provisioning has no Account Name input and sends no accountName", async () => {
    const calls = installFetchMock();
    const user = userEvent.setup();
    render(
      <TimezoneContext.Provider value="UTC">
        <AdminAccountsStaffPage isSuperAdmin onNavigate={vi.fn()} />
      </TimezoneContext.Provider>
    );

    // Header action (the empty state renders a second button with the same label).
    await waitFor(() => {
      expect(
        screen.getAllByRole("button", { name: /Provision Customer Account/i }).length
      ).toBeGreaterThan(0);
    });
    await user.click(
      screen.getAllByRole("button", { name: /Provision Customer Account/i })[0]!
    );

    const dialog = await screen.findByRole("dialog");
    // Owner fields only — no account name input anywhere in the dialog.
    expect(within(dialog).queryByLabelText(/Account Name/i)).not.toBeInTheDocument();
    expect(within(dialog).getByLabelText(/Owner Full Name/i)).toBeInTheDocument();
    expect(within(dialog).getByLabelText(/Owner Email/i)).toBeInTheDocument();
    expect(within(dialog).getByLabelText(/Initial Password/i)).toBeInTheDocument();

    await user.type(within(dialog).getByLabelText(/Owner Full Name/i), "Sam Rivera");
    await user.type(within(dialog).getByLabelText(/Owner Email/i), "sam@rivera.local");
    await user.type(within(dialog).getByLabelText(/Initial Password/i), "Sup3rSecret!pw");
    await user.click(
      within(dialog).getByRole("button", { name: /Create Customer Account/i })
    );

    await waitFor(() => {
      const post = calls.find(
        (c) => c.url.includes("/api/admin/accounts") && c.method === "POST"
      );
      expect(post).toBeDefined();
    });
    const post = calls.find(
      (c) => c.url.includes("/api/admin/accounts") && c.method === "POST"
    )!;
    expect(post.body).not.toHaveProperty("accountName");
    expect(post.body).toMatchObject({
      ownerFullName: "Sam Rivera",
      ownerEmail: "sam@rivera.local",
      ownerPassword: "Sup3rSecret!pw",
    });
  });
});
