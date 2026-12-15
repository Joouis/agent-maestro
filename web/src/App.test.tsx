import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { App } from "./App";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("keeps Podium data and streams closed on status failure and missing Admin setup", async () => {
  const fetcher = vi.fn().mockRejectedValueOnce(new Error("offline"));
  for (const configured of [false, true])
    fetcher.mockResolvedValueOnce(
      Response.json({
        authRequired: true,
        authenticated: false,
        adminKeyConfigured: configured,
      }),
    );
  const stream = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  vi.stubGlobal("EventSource", stream);
  render(<App />);
  await screen.findByText("Could not check access");
  fireEvent.click(screen.getByText("Try again"));
  await screen.findByText("Agent Maestro: Set Admin API Key");
  expect(screen.queryByLabelText("Admin API Key")).toBeNull();
  fireEvent.click(screen.getByText("Try again"));
  await screen.findByLabelText("Admin API Key");
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual(
    Array(3).fill("/api/v1/auth/status"),
  );
  expect(stream).not.toHaveBeenCalled();
});

it("keeps a verified view on a network interruption and locks it after an HTTP refusal", async () => {
  const statuses = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({
        authRequired: true,
        authenticated: true,
        adminKeyConfigured: true,
      }),
    )
    .mockRejectedValueOnce(new TypeError("offline"))
    .mockResolvedValueOnce(new Response(null, { status: 502 }))
    .mockResolvedValueOnce(new Response(null, { status: 504 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  vi.stubGlobal("fetch", (url: string) =>
    url.endsWith("/auth/status")
      ? statuses()
      : Promise.resolve(
          Response.json(
            url.includes("agents") || url.includes("sessions") ? [] : null,
          ),
        ),
  );
  let disconnect: () => void;
  vi.stubGlobal(
    "EventSource",
    class extends EventTarget {
      onerror?: () => void;
      constructor() {
        super();
        disconnect = () => this.onerror?.();
      }
      close() {}
    },
  );
  render(<App />);
  const filter = await screen.findByLabelText("Filter sessions");
  vi.useFakeTimers();
  const reconnect = async () => {
    act(() => disconnect());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });
  };
  for (let i = 0; i < 3; i++) {
    await reconnect();
    expect(screen.getByLabelText("Filter sessions")).toBe(filter);
  }
  await reconnect();
  expect(screen.queryByLabelText("Filter sessions")).toBeNull();
  expect(screen.getByText("Could not check access")).toBeTruthy();
});
