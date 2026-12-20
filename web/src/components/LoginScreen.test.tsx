import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import * as api from "../api";
import { LoginScreen } from "./LoginScreen";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function mountLogin() {
  render(
    <LoginScreen
      adminKeyConfigured
      theme="system"
      onCycleTheme={vi.fn()}
      onCheckAccess={vi.fn()}
    />,
  );
  const field = screen.getByLabelText("Admin API Key") as HTMLInputElement;
  fireEvent.change(field, { target: { value: "example-only" } });
  return field;
}

it("hides the key on submit and explains how to recover from a rejected key", async () => {
  vi.spyOn(api, "loginWithAdminKey").mockRejectedValue(
    new api.ApiError(401, "Unauthorized"),
  );
  const field = mountLogin();
  expect(field.type).toBe("password");
  fireEvent.click(screen.getByRole("button", { name: "Show key" }));
  expect(field.type).toBe("text");
  fireEvent.click(screen.getByRole("button", { name: "Continue to Podium" }));
  expect((await screen.findByRole("alert")).textContent).toContain(
    "Agent Maestro: Set Admin API Key",
  );
  expect(field.type).toBe("password");
  expect(field.getAttribute("aria-invalid")).toBe("true");
  fireEvent.change(field, { target: { value: "corrected" } });
  expect(screen.queryByRole("alert")).toBeNull();
});

it("keeps connection failures distinct from invalid keys", async () => {
  vi.spyOn(api, "loginWithAdminKey").mockRejectedValue(
    new TypeError("offline"),
  );
  mountLogin();
  fireEvent.click(screen.getByRole("button", { name: "Continue to Podium" }));
  expect((await screen.findByRole("alert")).textContent).toContain(
    "Unable to reach",
  );
});
