import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "../api";
import type { EndpointPublicView, PodiumNodeInfo } from "../types";
import { EndpointsModal } from "./EndpointsModal";

const LOCAL_NODE: PodiumNodeInfo = {
  nodeId: "11111111-1111-4111-8111-111111111111",
  hostname: "local-devbox",
  version: "3.0.0",
  platform: "linux",
  pathSeparator: "/",
  protocolVersion: 1,
  authRequired: false,
};

const REMOTE_ENDPOINT: EndpointPublicView = {
  id: "ep12345678",
  name: "MacBook Pro",
  baseUrl: "https://mac-23333.usw2.devtunnels.ms",
  enabled: true,
  hasApiKey: true,
  status: "connected",
  latencyMs: 24,
  nodeId: "22222222-2222-4222-8222-222222222222",
  hostname: "macbook-pro",
  version: "3.0.0",
  platform: "darwin",
  pathSeparator: "/",
  createdAt: "2026-12-11T00:00:00.000Z",
  updatedAt: "2026-12-11T00:00:00.000Z",
};

describe("EndpointsModal", () => {
  afterEach(() => {
    cleanup();
    const root = document.getElementById("root") as
      (HTMLElement & { inert?: boolean }) | null;
    if (root) {
      root.inert = false;
      root.remove();
    }
  });

  it("shows a temporary private connection outage without prompting to pair again", () => {
    const endpoint = {
      ...REMOTE_ENDPOINT,
      status: "unreachable" as const,
      lastErrorCode: "tunnel_access_unavailable",
      lastError: "Temporarily offline",
    };
    render(
      <EndpointsModal
        open
        localNode={LOCAL_NODE}
        endpoints={[endpoint]}
        federationAllowed
        onClose={vi.fn()}
        onTestCandidate={vi.fn()}
        onTestSaved={vi.fn()}
        onCreateEndpoint={vi.fn()}
        onUpdateEndpoint={vi.fn()}
        onDeleteEndpoint={vi.fn()}
      />,
    );
    expect(screen.getByText("Offline")).toBeTruthy();
    expect(screen.queryByText("Tunnel access")).toBeNull();
    expect(screen.getByText("Temporarily offline")).toBeTruthy();
  });

  it("recognizes copied Podium links and shows private access on the primary without sending a tunnel credential", async () => {
    const onTestCandidate = vi.fn().mockResolvedValue({
      ok: false,
      code: "tunnel_auth_required",
      message: "Sign in on the primary.",
    });
    const onCreateEndpoint = vi.fn().mockResolvedValue(REMOTE_ENDPOINT);
    render(
      <EndpointsModal
        open
        localNode={LOCAL_NODE}
        endpoints={[]}
        federationAllowed
        onClose={vi.fn()}
        onTestCandidate={onTestCandidate}
        onTestSaved={vi.fn()}
        onCreateEndpoint={onCreateEndpoint}
        onUpdateEndpoint={vi.fn()}
        onDeleteEndpoint={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTestId("open-add-endpoint-button"));
    const input = screen.getByLabelText("Endpoint URL");
    fireEvent.change(input, {
      target: { value: REMOTE_ENDPOINT.baseUrl + "/podium?key=example" },
    });
    expect(screen.getByTestId("test-endpoint-button")).toHaveProperty(
      "disabled",
      true,
    );
    expect(screen.getByText(/Remove credentials/)).toBeTruthy();
    fireEvent.change(input, {
      target: { value: REMOTE_ENDPOINT.baseUrl + "/podium" },
    });
    fireEvent.change(screen.getByLabelText("Display Name"), {
      target: { value: "Remote" },
    });
    fireEvent.click(screen.getByTestId("test-endpoint-button"));
    await screen.findByText("Sign in on the primary.");
    expect(
      screen.getByText("Set up private access").closest("details")?.open,
    ).toBe(true);
    expect(
      screen.getByText("Agent Maestro: Connect Private Dev Tunnel")
        .parentElement?.textContent,
    ).toContain(LOCAL_NODE.hostname);
    expect(onTestCandidate).toHaveBeenCalledWith({
      baseUrl: REMOTE_ENDPOINT.baseUrl,
    });
    fireEvent.change(screen.getByLabelText(/Remote Admin API Key/), {
      target: { value: "example-key" },
    });
    fireEvent.click(screen.getByTestId("save-endpoint-button"));
    await waitFor(() =>
      expect(onCreateEndpoint).toHaveBeenCalledWith({
        name: "Remote",
        baseUrl: REMOTE_ENDPOINT.baseUrl,
        apiKey: "example-key",
      }),
    );
  });

  it("sets #root inert, traps focus, and closes on Escape", () => {
    const rootDiv = document.createElement("div");
    rootDiv.id = "root";
    document.body.appendChild(rootDiv);

    const onClose = vi.fn();
    render(
      <EndpointsModal
        open={true}
        localNode={LOCAL_NODE}
        endpoints={[REMOTE_ENDPOINT]}
        federationAllowed={true}
        onClose={onClose}
        onTestCandidate={vi.fn()}
        onTestSaved={vi.fn()}
        onCreateEndpoint={vi.fn()}
        onUpdateEndpoint={vi.fn()}
        onDeleteEndpoint={vi.fn()}
      />,
    );

    expect(screen.getByRole("dialog")).toBeTruthy();
    expect((rootDiv as HTMLElement & { inert?: boolean }).inert).toBe(true);
    expect(screen.getByText("MacBook Pro")).toBeTruthy();
    // Keyless tip appears when localNode.authRequired is false
    expect(
      screen.getByText(
        /Set an Admin API Key in VS Code to access Podium remotely/i,
      ),
    ).toBeTruthy();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("shows federation key required notice when federationAllowed is false", () => {
    render(
      <EndpointsModal
        open={true}
        localNode={LOCAL_NODE}
        endpoints={[]}
        federationAllowed={false}
        onClose={vi.fn()}
        onTestCandidate={vi.fn()}
        onTestSaved={vi.fn()}
        onCreateEndpoint={vi.fn()}
        onUpdateEndpoint={vi.fn()}
        onDeleteEndpoint={vi.fn()}
      />,
    );

    expect(screen.getByTestId("federation-key-required-notice")).toBeTruthy();
    expect(screen.queryByTestId("open-add-endpoint-button")).toBeNull();
  });

  it("supports testing, unauthenticated remote confirmation, and creating an endpoint", async () => {
    const onTestCandidate = vi.fn().mockResolvedValue({
      ok: true,
      node: {
        nodeId: "33333333-3333-4333-8333-333333333333",
        hostname: "lan-box",
        version: "3.0.0",
        platform: "linux",
        pathSeparator: "/",
        protocolVersion: 1,
        authRequired: false,
      },
      latencyMs: 12,
      unauthenticatedRemoteWarning: true,
    });
    const onCreateEndpoint = vi
      .fn()
      .mockRejectedValueOnce(
        new ApiError(
          400,
          "Configure an Admin API Key or confirm unauthenticated access.",
          "remote_auth_recommended",
        ),
      )
      .mockResolvedValueOnce(REMOTE_ENDPOINT);

    render(
      <EndpointsModal
        open={true}
        localNode={{ ...LOCAL_NODE, authRequired: true }}
        endpoints={[]}
        federationAllowed={true}
        onClose={vi.fn()}
        onTestCandidate={onTestCandidate}
        onTestSaved={vi.fn()}
        onCreateEndpoint={onCreateEndpoint}
        onUpdateEndpoint={vi.fn()}
        onDeleteEndpoint={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId("open-add-endpoint-button"));
    fireEvent.change(screen.getByLabelText("Endpoint URL"), {
      target: { value: "http://192.168.1.50:23333" },
    });
    fireEvent.click(screen.getByTestId("test-endpoint-button"));

    await waitFor(() => {
      expect(screen.getByTestId("endpoint-test-result")).toBeTruthy();
    });
    // Auto-populated display name from hostname + unauthenticated checkbox surfaced
    expect(
      (screen.getByLabelText("Display Name") as HTMLInputElement).value,
    ).toBe("lan-box");
    const allowCheckbox = screen.getByRole("checkbox");
    expect(allowCheckbox).toBeTruthy();

    fireEvent.click(screen.getByTestId("save-endpoint-button"));
    await waitFor(() => {
      expect(screen.getByTestId("endpoint-form-error")).toBeTruthy();
    });

    fireEvent.click(allowCheckbox);
    fireEvent.click(screen.getByTestId("save-endpoint-button"));
    await waitFor(() => {
      expect(onCreateEndpoint).toHaveBeenCalledTimes(2);
    });
    expect(onCreateEndpoint).toHaveBeenLastCalledWith(
      expect.objectContaining({
        name: "lan-box",
        baseUrl: "http://192.168.1.50:23333",
        allowUnauthenticatedRemote: true,
      }),
    );
  });

  it("tests saved endpoint via onTestSaved and deletes via onDeleteEndpoint", async () => {
    const onTestSaved = vi.fn().mockResolvedValue({
      ok: true,
      node: { ...LOCAL_NODE, hostname: "macbook-pro" },
      latencyMs: 18,
    });
    const onDeleteEndpoint = vi.fn().mockResolvedValue({ deleted: true });

    render(
      <EndpointsModal
        open={true}
        localNode={LOCAL_NODE}
        endpoints={[REMOTE_ENDPOINT]}
        federationAllowed={true}
        onClose={vi.fn()}
        onTestCandidate={vi.fn()}
        onTestSaved={onTestSaved}
        onCreateEndpoint={vi.fn()}
        onUpdateEndpoint={vi.fn()}
        onDeleteEndpoint={onDeleteEndpoint}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Test MacBook Pro" }));
    await waitFor(() => {
      expect(onTestSaved).toHaveBeenCalledWith(REMOTE_ENDPOINT.id);
      expect(screen.getByText(/MacBook Pro: reachable/)).toBeTruthy();
    });

    fireEvent.click(
      screen.getByTestId(`remove-endpoint-${REMOTE_ENDPOINT.id}`),
    );
    expect(onDeleteEndpoint).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByTestId(`confirm-remove-endpoint-${REMOTE_ENDPOINT.id}`),
    );
    await waitFor(() => {
      expect(onDeleteEndpoint).toHaveBeenCalledWith(REMOTE_ENDPOINT.id);
    });
  });

  it("tests an unchanged saved endpoint in Edit mode using onTestSaved when API key is blank", async () => {
    const onTestCandidate = vi.fn();
    const onTestSaved = vi.fn().mockResolvedValue({
      ok: true,
      node: { ...LOCAL_NODE, hostname: "macbook-pro" },
      latencyMs: 15,
    });

    render(
      <EndpointsModal
        open={true}
        localNode={LOCAL_NODE}
        endpoints={[REMOTE_ENDPOINT]}
        federationAllowed={true}
        onClose={vi.fn()}
        onTestCandidate={onTestCandidate}
        onTestSaved={onTestSaved}
        onCreateEndpoint={vi.fn()}
        onUpdateEndpoint={vi.fn()}
        onDeleteEndpoint={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Edit MacBook Pro" }));
    fireEvent.click(screen.getByTestId("test-endpoint-button"));

    await waitFor(() => {
      expect(onTestSaved).toHaveBeenCalledWith(REMOTE_ENDPOINT.id);
    });
    expect(onTestCandidate).not.toHaveBeenCalled();
  });

  it("does not show plain-HTTP remote warning for 127.0.0.2 or localhost.", () => {
    render(
      <EndpointsModal
        open={true}
        localNode={LOCAL_NODE}
        endpoints={[]}
        federationAllowed={true}
        onClose={vi.fn()}
        onTestCandidate={vi.fn()}
        onTestSaved={vi.fn()}
        onCreateEndpoint={vi.fn()}
        onUpdateEndpoint={vi.fn()}
        onDeleteEndpoint={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId("open-add-endpoint-button"));
    const urlInput = screen.getByLabelText("Endpoint URL");

    fireEvent.change(urlInput, { target: { value: "http://127.0.0.2:23333" } });
    expect(
      screen.queryByText(/Plain HTTP sends the Admin API Key/i),
    ).toBeNull();

    fireEvent.change(urlInput, {
      target: { value: "http://localhost.:23333" },
    });
    expect(
      screen.queryByText(/Plain HTTP sends the Admin API Key/i),
    ).toBeNull();

    fireEvent.change(urlInput, {
      target: { value: "http://192.168.1.25:23333" },
    });
    expect(
      screen.getByText(/Plain HTTP sends the Admin API Key/i),
    ).toBeTruthy();
  });
});
