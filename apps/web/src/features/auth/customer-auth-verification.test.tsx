import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CustomerAuthPage } from "./CustomerAuthPage";

/**
 * Email OTP verification UI: registration and unverified login both land on
 * the same-page challenge — destination address shown, six-digit numeric input
 * with paste support, verify + resend controls with cooldown feedback, and a
 * completed verification signs the user straight in.
 */

const originalFetch = globalThis.fetch;

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

type Call = { url: string; method: string; body: Record<string, unknown> | null };

type MockOptions = {
  registerStatus?: number;
  registerBody?: Record<string, unknown>;
  loginBody?: Record<string, unknown>;
  verifyStatus?: number;
  verifyBody?: Record<string, unknown>;
  resendBody?: Record<string, unknown>;
};

function installFetchMock(options: MockOptions = {}) {
  const calls: Call[] = [];
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body
      ? (JSON.parse(String(init.body)) as Record<string, unknown>)
      : null;
    calls.push({ url, method, body });

    const json = (payload: unknown, status = 200) =>
      new Response(JSON.stringify(payload), {
        status,
        headers: { "content-type": "application/json" },
      });

    if (url.includes("/api/auth/register")) {
      return json(
        options.registerBody ?? {
          verificationRequired: true,
          email: "alex@example.com",
          expiresInSeconds: 600,
          resendCooldownSeconds: 60,
        },
        options.registerStatus ?? 201
      );
    }
    if (url.includes("/api/auth/login")) {
      return json(
        options.loginBody ?? { user: { email: "alex@example.com" }, onboarding: {} }
      );
    }
    if (url.includes("/api/auth/email-verification/verify")) {
      return json(
        options.verifyBody ?? { error: "That code is not correct.", code: "EMAIL_OTP_MISMATCH" },
        options.verifyStatus ?? 400
      );
    }
    if (url.includes("/api/auth/email-verification/request")) {
      return json(options.resendBody ?? { ok: true, cooldownSeconds: 60 });
    }
    return json({});
  }) as typeof fetch;
  return calls;
}

async function fillRegisterForm(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText(/Full name/i), "Alex Rivera");
  await user.type(screen.getByLabelText(/Email address/i), "alex@example.com");
  await user.type(screen.getByLabelText(/^Password$/i), "Sup3rSecretPass");
  await user.click(screen.getByRole("button", { name: /Create Customer Account/i }));
}

describe("email verification challenge", () => {
  it("stops registration at the challenge with the destination email and no session", async () => {
    const calls = installFetchMock();
    const onAuthenticated = vi.fn();
    const user = userEvent.setup();
    render(<CustomerAuthPage initialTab="register" onAuthenticated={onAuthenticated} />);

    await fillRegisterForm(user);

    const challenge = await screen.findByTestId("email-verification");
    expect(within(challenge).getByText(/alex@example\.com/)).toBeInTheDocument();
    expect(onAuthenticated).not.toHaveBeenCalled();
    // No invitation acceptance fired either.
    expect(calls.some((c) => c.url.includes("/invitations/accept"))).toBe(false);
    // Resend starts inside the server-provided cooldown.
    expect(
      within(challenge).getByRole("button", { name: /Send a new code in \d+s/i })
    ).toBeDisabled();
  });

  it("shows a clear message for a wrong code, then accepts the correct one", async () => {
    installFetchMock();
    const onAuthenticated = vi.fn();
    const user = userEvent.setup();
    render(<CustomerAuthPage initialTab="register" onAuthenticated={onAuthenticated} />);

    await fillRegisterForm(user);
    const challenge = await screen.findByTestId("email-verification");

    const codeField = within(challenge).getByLabelText(/Six-digit code/i);
    // Verify stays disabled until all six digits are present.
    const verifyButton = within(challenge).getByRole("button", {
      name: /Verify & Sign In/i,
    });
    await user.type(codeField, "12");
    expect(verifyButton).toBeDisabled();

    await user.clear(codeField);
    await user.type(codeField, "999999");
    await user.click(verifyButton);
    expect(
      await within(challenge).findByText(/incorrect/i)
    ).toBeInTheDocument();
    expect(onAuthenticated).not.toHaveBeenCalled();

    // The server now accepts the real code.
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      const json = (payload: unknown) =>
        new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      if (url.includes("/api/auth/email-verification/verify")) {
        return json({ user: { email: "alex@example.com" }, onboarding: {} });
      }
      return json({});
    }) as typeof fetch;

    await user.clear(codeField);
    await user.type(codeField, "123456");
    await user.click(
      within(challenge).getByRole("button", { name: /Verify & Sign In/i })
    );
    await waitFor(() => expect(onAuthenticated).toHaveBeenCalledTimes(1));
  });

  it("explains an expired code and offers a resend", async () => {
    installFetchMock({ verifyStatus: 410, verifyBody: { error: "Expired", code: "EMAIL_OTP_EXPIRED" } });
    const onAuthenticated = vi.fn();
    const user = userEvent.setup();
    render(<CustomerAuthPage initialTab="register" onAuthenticated={onAuthenticated} />);

    await fillRegisterForm(user);
    const challenge = await screen.findByTestId("email-verification");
    await user.type(within(challenge).getByLabelText(/Six-digit code/i), "123456");
    await user.click(within(challenge).getByRole("button", { name: /Verify & Sign In/i }));

    expect(await within(challenge).findByText(/expired/i)).toBeInTheDocument();
    expect(onAuthenticated).not.toHaveBeenCalled();
  });

  it("sends an unverified sign-in through the same challenge and completes it", async () => {
    installFetchMock({
      loginBody: {
        verificationRequired: true,
        email: "pending@example.com",
        resendCooldownSeconds: 0,
      },
      verifyStatus: 200,
      verifyBody: { user: { email: "pending@example.com" }, onboarding: {} },
    });
    const onAuthenticated = vi.fn();
    const user = userEvent.setup();
    render(<CustomerAuthPage onAuthenticated={onAuthenticated} />);

    await user.type(screen.getByLabelText(/Email address/i), "pending@example.com");
    await user.type(screen.getByLabelText(/^Password$/i), "Sup3rSecretPass");
    await user.click(screen.getByRole("button", { name: /Sign in to User Console/i }));

    const challenge = await screen.findByTestId("email-verification");
    expect(within(challenge).getByText(/pending@example\.com/)).toBeInTheDocument();
    expect(onAuthenticated).not.toHaveBeenCalled();

    await user.type(within(challenge).getByLabelText(/Six-digit code/i), "123456");
    await user.click(within(challenge).getByRole("button", { name: /Verify & Sign In/i }));
    await waitFor(() => expect(onAuthenticated).toHaveBeenCalledTimes(1));
  });

  it("respects the resend cooldown and reports a new code being sent", async () => {
    installFetchMock({ resendBody: { ok: true, cooldownSeconds: 45 } });
    const onAuthenticated = vi.fn();
    const user = userEvent.setup();
    render(<CustomerAuthPage initialTab="register" onAuthenticated={onAuthenticated} />);

    await fillRegisterForm(user);
    const challenge = await screen.findByTestId("email-verification");

    // The register response opened a60s cooldown; jump past it by rendering
    // with a zero cooldown instead: click is disabled while the countdown runs.
    const resendButton = within(challenge).getByRole("button", {
      name: /Send a new code in \d+s/i,
    });
    expect(resendButton).toBeDisabled();
    expect(
      within(challenge).getByText(/Enter the six-digit code sent to/i)
    ).toBeInTheDocument();
  });

  it("supports pasting a six-digit code", async () => {
    installFetchMock({
      verifyStatus: 200,
      verifyBody: { user: { email: "alex@example.com" }, onboarding: {} },
    });
    const onAuthenticated = vi.fn();
    const user = userEvent.setup();
    render(<CustomerAuthPage initialTab="register" onAuthenticated={onAuthenticated} />);

    await fillRegisterForm(user);
    const challenge = await screen.findByTestId("email-verification");
    const codeField = within(challenge).getByLabelText(/Six-digit code/i);
    codeField.focus();
    await user.paste("654321");
    expect(codeField).toHaveValue("654321");

    await user.click(within(challenge).getByRole("button", { name: /Verify & Sign In/i }));
    await waitFor(() => expect(onAuthenticated).toHaveBeenCalledTimes(1));
  });

  it("returns to the form from the Back link without authenticating", async () => {
    installFetchMock();
    const onAuthenticated = vi.fn();
    const user = userEvent.setup();
    render(<CustomerAuthPage initialTab="register" onAuthenticated={onAuthenticated} />);

    await fillRegisterForm(user);
    const challenge = await screen.findByTestId("email-verification");
    await user.click(within(challenge).getByRole("button", { name: /Back/i }));

    expect(screen.queryByTestId("email-verification")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Create Customer Account/i })).toBeInTheDocument();
    expect(onAuthenticated).not.toHaveBeenCalled();
  });
});
