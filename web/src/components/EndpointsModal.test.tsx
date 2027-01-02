import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "../api";
import type {
  EndpointPublicView,
  EndpointTestResult,
  PodiumNodeInfo,
} from "../types";
import { EndpointsModal } from "./EndpointsModal";

const jsqrMock = vi.hoisted(() => vi.fn());
vi.mock("jsqr", () => ({ default: jsqrMock }));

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
      screen.getByText("Private Dev Tunnel access").closest("details")?.open,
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

  it("discovers active Dev Tunnels from VS Code account, populates URL, and enters waiting card on sign-in required with auto-continue", async () => {
    const onDiscoverTunnels = vi
      .fn()
      .mockResolvedValueOnce({
        tunnels: [
          {
            origin: "https://devbox-23333.usw2.devtunnels.ms",
            port: 23333,
            cluster: "usw2",
            tunnelId: "devbox",
            provider: "github" as const,
            matchesDefaultPort: true,
          },
          {
            origin: REMOTE_ENDPOINT.baseUrl,
            port: 23333,
            cluster: "usw2",
            tunnelId: "mac",
            provider: "github" as const,
            alreadyPairedName: "MacBook Pro",
            matchesDefaultPort: true,
          },
        ],
      })
      .mockRejectedValueOnce(
        new ApiError(
          502,
          "Sign in or allow Dev Tunnels access in VS Code on the Podium host.",
          "tunnel_sign_in_required",
        ),
      )
      .mockResolvedValueOnce({
        tunnels: [
          {
            origin: "https://devbox-23333.usw2.devtunnels.ms",
            port: 23333,
            cluster: "usw2",
            tunnelId: "devbox",
            provider: "github" as const,
            matchesDefaultPort: true,
          },
        ],
      });

    const { rerender } = render(
      <EndpointsModal
        open={true}
        localNode={{ ...LOCAL_NODE, authRequired: true }}
        endpoints={[REMOTE_ENDPOINT]}
        federationAllowed={true}
        tunnelAuthVersion={0}
        onClose={vi.fn()}
        onDiscoverTunnels={onDiscoverTunnels}
        onTestCandidate={vi.fn()}
        onTestSaved={vi.fn()}
        onCreateEndpoint={vi.fn()}
        onUpdateEndpoint={vi.fn()}
        onDeleteEndpoint={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId("open-add-endpoint-button"));
    fireEvent.click(screen.getByTestId("discover-tunnels-button"));

    const candidateBtn = await screen.findByTestId(
      "discovered-tunnel-devbox-23333",
    );
    expect(screen.getByText("Paired (MacBook Pro)")).toBeTruthy();

    fireEvent.click(candidateBtn);
    expect(
      (screen.getByLabelText("Endpoint URL") as HTMLInputElement).value,
    ).toBe("https://devbox-23333.usw2.devtunnels.ms");
    expect(
      (screen.getByLabelText("Display Name") as HTMLInputElement).value,
    ).toBe("devbox");

    // Refresh triggers tunnel_sign_in_required -> calm waiting card (not red error).
    fireEvent.click(screen.getByTestId("discover-tunnels-button"));
    const waiting = await screen.findByTestId("discover-tunnel-auth-waiting");
    expect(waiting.getAttribute("role")).toBe("status");
    expect(waiting.textContent).toMatch(
      /Waiting for GitHub access in VS Code/i,
    );
    expect(waiting.textContent).toMatch(/Notifications bell/i);

    // Host broadcasts tunnel_auth_ready -> version bump auto-retries Discover and shows tunnels.
    rerender(
      <EndpointsModal
        open={true}
        localNode={{ ...LOCAL_NODE, authRequired: true }}
        endpoints={[REMOTE_ENDPOINT]}
        federationAllowed={true}
        tunnelAuthVersion={1}
        onClose={vi.fn()}
        onDiscoverTunnels={onDiscoverTunnels}
        onTestCandidate={vi.fn()}
        onTestSaved={vi.fn()}
        onCreateEndpoint={vi.fn()}
        onUpdateEndpoint={vi.fn()}
        onDeleteEndpoint={vi.fn()}
      />,
    );
    await screen.findByTestId("discovered-tunnel-devbox-23333");
    expect(screen.queryByTestId("discover-tunnel-auth-waiting")).toBeNull();
    expect(onDiscoverTunnels).toHaveBeenCalledTimes(3);
  });

  it("shows waiting card on Test awaitingSignIn, auto-continues once on tunnelAuthVersion bump (including mid-request approval), cancels on URL edit, and never auto-submits Save", async () => {
    let resolveFirstTest!: (value: EndpointTestResult) => void;
    const onTestCandidate = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<EndpointTestResult>((resolve) => {
            resolveFirstTest = resolve;
          }),
      )
      .mockResolvedValueOnce({
        ok: true,
        node: { ...LOCAL_NODE, hostname: "remote-wsl", version: "3.3.0" },
        latencyMs: 18,
      })
      .mockResolvedValueOnce({
        ok: false,
        code: "tunnel_sign_in_required",
        message: "Sign in or allow Dev Tunnels access in VS Code.",
        awaitingSignIn: true,
      })
      .mockRejectedValueOnce(new Error("429 rate limited"))
      .mockResolvedValueOnce({
        ok: true,
        node: { ...LOCAL_NODE, hostname: "remote-wsl", version: "3.3.0" },
        latencyMs: 21,
      });
    const onCreateEndpoint = vi
      .fn()
      .mockRejectedValueOnce(
        new ApiError(
          502,
          "Sign in or allow Dev Tunnels access in VS Code.",
          "tunnel_sign_in_required",
        ),
      );

    const makeProps = (tunnelAuthVersion: number) => ({
      open: true,
      localNode: { ...LOCAL_NODE, authRequired: true },
      endpoints: [] as EndpointPublicView[],
      federationAllowed: true,
      tunnelAuthVersion,
      onClose: vi.fn(),
      onTestCandidate,
      onTestSaved: vi.fn(),
      onCreateEndpoint,
      onUpdateEndpoint: vi.fn(),
      onDeleteEndpoint: vi.fn(),
    });

    const { rerender } = render(<EndpointsModal {...makeProps(0)} />);
    fireEvent.click(screen.getByTestId("open-add-endpoint-button"));
    fireEvent.change(screen.getByLabelText("Endpoint URL"), {
      target: { value: "https://remote-23333.usw2.devtunnels.ms" },
    });
    fireEvent.change(screen.getByLabelText(/Remote Admin API Key/), {
      target: { value: "remote-key" },
    });

    // 1) Approval lands mid-request (version bumps 0 -> 1 before first Test resolves):
    // when Test settles with awaitingSignIn, modal auto-continues immediately without requiring another event.
    fireEvent.click(screen.getByTestId("test-endpoint-button"));
    expect(onTestCandidate).toHaveBeenCalledTimes(1);
    rerender(<EndpointsModal {...makeProps(1)} />);
    resolveFirstTest({
      ok: false,
      code: "tunnel_sign_in_required",
      message: "Sign in or allow Dev Tunnels access in VS Code.",
      awaitingSignIn: true,
    });
    await waitFor(() => {
      expect(onTestCandidate).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId("endpoint-test-result").textContent).toMatch(
        /Connected to remote-wsl/i,
      );
    });
    expect(screen.queryByTestId("endpoint-tunnel-auth-waiting")).toBeNull();

    // 2) Test returns awaitingSignIn -> shows calm waiting card (not red error, TunnelHelp collapsed),
    // transient auto-retry throw keeps waiting card calm, and editing URL cancels wait so next bump does not fire.
    fireEvent.click(screen.getByTestId("test-endpoint-button"));
    const waitCard = await screen.findByTestId("endpoint-tunnel-auth-waiting");
    expect(waitCard.getAttribute("role")).toBe("status");
    expect(screen.queryByTestId("endpoint-test-result")).toBeNull();
    expect(
      screen.getByText("Private Dev Tunnel access").closest("details")?.open,
    ).toBe(false);

    // Auto-retry #4 throws transient error -> keeps waiting card instead of red formError.
    rerender(<EndpointsModal {...makeProps(2)} />);
    await waitFor(() => expect(onTestCandidate).toHaveBeenCalledTimes(4));
    expect(screen.getByTestId("endpoint-tunnel-auth-waiting")).toBeTruthy();
    expect(screen.queryByTestId("endpoint-form-error")).toBeNull();

    // Editing URL cancels waiting; subsequent version bump must NOT trigger a retry.
    fireEvent.change(screen.getByLabelText("Endpoint URL"), {
      target: { value: "https://other-23333.usw2.devtunnels.ms" },
    });
    expect(screen.queryByTestId("endpoint-tunnel-auth-waiting")).toBeNull();
    rerender(<EndpointsModal {...makeProps(3)} />);
    await new Promise((r) => setTimeout(r, 20));
    expect(onTestCandidate).toHaveBeenCalledTimes(4);

    // 3) Save hitting tunnel_sign_in_required hands off to non-mutating Test wait and NEVER auto-submits Save.
    fireEvent.change(screen.getByLabelText("Display Name"), {
      target: { value: "Remote WSL" },
    });
    fireEvent.click(screen.getByTestId("save-endpoint-button"));
    await screen.findByTestId("endpoint-tunnel-auth-waiting");
    expect(screen.queryByTestId("endpoint-form-error")).toBeNull();
    expect(onCreateEndpoint).toHaveBeenCalledTimes(1);

    // Auth becomes ready -> runs non-mutating Test (#5) and shows Connected; Save count stays 1!
    rerender(<EndpointsModal {...makeProps(4)} />);
    await waitFor(() => {
      expect(onTestCandidate).toHaveBeenCalledTimes(5);
      expect(screen.getByTestId("endpoint-test-result").textContent).toMatch(
        /Connected to remote-wsl/i,
      );
    });
    expect(onCreateEndpoint).toHaveBeenCalledTimes(1);

    // 4) Key-only Edit Save on an existing private-tunnel endpoint hitting tunnel_sign_in_required
    //    hands off to non-mutating Test waiting card and auto-continues Test without auto-saving.
    const savedPrivate: EndpointPublicView = {
      ...REMOTE_ENDPOINT,
      privateTunnel: true,
    };
    const onUpdateEndpoint = vi
      .fn()
      .mockRejectedValueOnce(
        new ApiError(
          502,
          "Dev Tunnels rejected your VS Code GitHub token.",
          "tunnel_sign_in_required",
        ),
      );
    const onTestSaved = vi.fn().mockResolvedValueOnce({
      ok: true,
      node: { ...LOCAL_NODE, hostname: "macbook-pro", version: "3.3.0" },
      latencyMs: 17,
    });
    const makeEditProps = (tunnelAuthVersion: number) => ({
      ...makeProps(tunnelAuthVersion),
      endpoints: [savedPrivate],
      onUpdateEndpoint,
      onTestSaved,
    });
    rerender(<EndpointsModal {...makeEditProps(4)} />);
    fireEvent.click(screen.getByText("Cancel"));
    fireEvent.click(
      screen.getByRole("button", { name: `Edit ${savedPrivate.name}` }),
    );
    fireEvent.change(screen.getByLabelText(/Remote Admin API Key/), {
      target: { value: "rotated-admin-key" },
    });
    fireEvent.click(screen.getByTestId("save-endpoint-button"));
    await screen.findByTestId("endpoint-tunnel-auth-waiting");
    expect(screen.queryByTestId("endpoint-form-error")).toBeNull();
    expect(onUpdateEndpoint).toHaveBeenCalledTimes(1);

    rerender(<EndpointsModal {...makeEditProps(5)} />);
    await waitFor(() => {
      expect(onTestSaved).toHaveBeenCalledTimes(1);
      expect(onTestSaved).toHaveBeenCalledWith(savedPrivate.id, {
        apiKey: "rotated-admin-key",
      });
      expect(screen.getByTestId("endpoint-test-result").textContent).toMatch(
        /Connected to macbook-pro/i,
      );
    });
    expect(onUpdateEndpoint).toHaveBeenCalledTimes(1);
  });

  it("shows waiting card on list Reconnect awaitingSignIn, auto-continues on tunnelAuthVersion bump, and supports Cancel", async () => {
    const onTestSaved = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        code: "tunnel_sign_in_required",
        message: "Sign in or allow Dev Tunnels access in VS Code.",
        awaitingSignIn: true,
      })
      .mockResolvedValueOnce({
        ok: true,
        node: { ...LOCAL_NODE, hostname: "macbook-pro", version: "3.3.0" },
        latencyMs: 19,
      })
      .mockResolvedValueOnce({
        ok: false,
        code: "tunnel_sign_in_required",
        message: "Sign in or allow Dev Tunnels access in VS Code.",
        awaitingSignIn: true,
      });
    const disconnectedTunnel: EndpointPublicView = {
      ...REMOTE_ENDPOINT,
      privateTunnel: false,
      status: "auth_error",
      lastErrorCode: "tunnel_sign_in_required",
      lastError: "Sign in or allow Dev Tunnels access in VS Code.",
    };
    const makeProps = (tunnelAuthVersion: number) => ({
      open: true,
      localNode: { ...LOCAL_NODE, authRequired: true },
      endpoints: [disconnectedTunnel],
      federationAllowed: true,
      tunnelAuthVersion,
      onClose: vi.fn(),
      onTestCandidate: vi.fn(),
      onTestSaved,
      onCreateEndpoint: vi.fn(),
      onUpdateEndpoint: vi.fn(),
      onDeleteEndpoint: vi.fn(),
    });
    const { rerender } = render(<EndpointsModal {...makeProps(0)} />);
    fireEvent.click(
      screen.getByTestId(`reconnect-tunnel-${disconnectedTunnel.id}`),
    );
    const waitCard = await screen.findByTestId("list-tunnel-auth-waiting");
    expect(waitCard.getAttribute("role")).toBe("status");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(onTestSaved).toHaveBeenCalledTimes(1);

    // Host signals tunnel_auth_ready -> auto-retries Reconnect and shows success notice.
    rerender(<EndpointsModal {...makeProps(1)} />);
    await waitFor(() => {
      expect(onTestSaved).toHaveBeenCalledTimes(2);
      expect(onTestSaved).toHaveBeenNthCalledWith(2, disconnectedTunnel.id, {
        reconnectPrivateTunnel: true,
      });
      expect(
        screen.getByText(/MacBook Pro: private tunnel reconnected/i),
      ).toBeTruthy();
    });
    expect(screen.queryByTestId("list-tunnel-auth-waiting")).toBeNull();

    // Cancel dismisses the list waiting card and prevents subsequent auto-retries.
    fireEvent.click(
      screen.getByTestId(`reconnect-tunnel-${disconnectedTunnel.id}`),
    );
    await screen.findByTestId("list-tunnel-auth-waiting");
    fireEvent.click(screen.getByTestId("list-tunnel-auth-waiting-cancel"));
    expect(screen.queryByTestId("list-tunnel-auth-waiting")).toBeNull();
    rerender(<EndpointsModal {...makeProps(2)} />);
    await new Promise((r) => setTimeout(r, 20));
    expect(onTestSaved).toHaveBeenCalledTimes(3);

    // Explicit Disconnect (privateTunnel: true -> false) while waiting must cancel pending
    // auto-retry so approval never silently re-persists a revoked grant.
    const existingPrivateTunnel: EndpointPublicView = {
      ...REMOTE_ENDPOINT,
      privateTunnel: true,
      status: "auth_error",
      lastErrorCode: "tunnel_sign_in_required",
      lastError: "Sign in or allow Dev Tunnels access in VS Code.",
    };
    onTestSaved.mockResolvedValueOnce({
      ok: false,
      code: "tunnel_sign_in_required",
      message: "Sign in or allow Dev Tunnels access in VS Code.",
      awaitingSignIn: true,
    });
    rerender(
      <EndpointsModal {...makeProps(2)} endpoints={[existingPrivateTunnel]} />,
    );
    fireEvent.click(
      screen.getByTestId(`reconnect-tunnel-${existingPrivateTunnel.id}`),
    );
    await screen.findByTestId("list-tunnel-auth-waiting");
    expect(onTestSaved).toHaveBeenCalledTimes(4);

    rerender(
      <EndpointsModal
        {...makeProps(3)}
        endpoints={[
          {
            ...existingPrivateTunnel,
            privateTunnel: false,
            status: "connecting",
          },
        ]}
      />,
    );
    await waitFor(() => {
      expect(screen.queryByTestId("list-tunnel-auth-waiting")).toBeNull();
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(onTestSaved).toHaveBeenCalledTimes(4);
  });

  it("handles Edit-mode dryRun Save handoff, permanent 404 auto-retry errors, Retry now stability, Discover Cancel/edit cancellation, and 120s timeout", async () => {
    const disconnectedTunnel: EndpointPublicView = {
      ...REMOTE_ENDPOINT,
      privateTunnel: false,
      status: "auth_error",
      lastErrorCode: "tunnel_auth_required",
      lastError: "Sign in to Dev Tunnels on the Podium host.",
    };
    const onUpdateEndpoint = vi
      .fn()
      .mockRejectedValueOnce(
        new ApiError(
          502,
          "Sign in or allow Dev Tunnels access in VS Code.",
          "tunnel_sign_in_required",
        ),
      );
    let resolveManualRetry!: (value: EndpointTestResult) => void;
    const onTestSaved = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        node: { ...LOCAL_NODE, hostname: "macbook-pro", version: "3.3.0" },
        latencyMs: 12,
      })
      .mockResolvedValueOnce({
        ok: false,
        code: "tunnel_sign_in_required",
        message: "Sign in or allow Dev Tunnels access in VS Code.",
        awaitingSignIn: true,
      })
      .mockImplementationOnce(
        () =>
          new Promise<EndpointTestResult>((resolve) => {
            resolveManualRetry = resolve;
          }),
      )
      .mockRejectedValueOnce(
        new ApiError(404, "Endpoint not found", "endpoint_not_found"),
      );
    const onDiscoverTunnels = vi
      .fn()
      .mockRejectedValue(
        new ApiError(
          502,
          "Sign in or allow Dev Tunnels access in VS Code.",
          "tunnel_sign_in_required",
        ),
      );

    const makeProps = (tunnelAuthVersion: number) => ({
      open: true,
      localNode: { ...LOCAL_NODE, authRequired: true },
      endpoints: [disconnectedTunnel],
      federationAllowed: true,
      tunnelAuthVersion,
      onClose: vi.fn(),
      onDiscoverTunnels,
      onTestCandidate: vi.fn(),
      onTestSaved,
      onCreateEndpoint: vi.fn(),
      onUpdateEndpoint,
      onDeleteEndpoint: vi.fn(),
    });

    const { rerender, unmount } = render(<EndpointsModal {...makeProps(0)} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit MacBook Pro" }));
    fireEvent.click(screen.getByTestId("edit-reconnect-tunnel-checkbox"));

    // 1) Save hitting tunnel_sign_in_required hands off to non-mutating dryRun Test wait;
    //    auto-continue calls onTestSaved with { reconnectPrivateTunnel: true, dryRun: true } and never re-calls Save.
    fireEvent.click(screen.getByTestId("save-endpoint-button"));
    await screen.findByTestId("endpoint-tunnel-auth-waiting");
    expect(onUpdateEndpoint).toHaveBeenCalledTimes(1);

    rerender(<EndpointsModal {...makeProps(1)} />);
    await waitFor(() => {
      expect(onTestSaved).toHaveBeenCalledWith(disconnectedTunnel.id, {
        reconnectPrivateTunnel: true,
        dryRun: true,
      });
      expect(screen.getByTestId("endpoint-test-result").textContent).toMatch(
        /Connected to macbook-pro/i,
      );
    });
    expect(onUpdateEndpoint).toHaveBeenCalledTimes(1);

    // 2) Manual Retry now keeps waiting card mounted with disabled Retry button;
    //    permanent 404 on subsequent auto-retry exits waiting card and surfaces endpoint-form-error.
    fireEvent.click(screen.getByTestId("test-endpoint-button"));
    await screen.findByTestId("endpoint-tunnel-auth-waiting");
    fireEvent.click(screen.getByTestId("endpoint-tunnel-auth-waiting-retry"));
    expect(screen.getByTestId("endpoint-tunnel-auth-waiting")).toBeTruthy();
    expect(
      (
        screen.getByTestId(
          "endpoint-tunnel-auth-waiting-retry",
        ) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    resolveManualRetry({
      ok: false,
      code: "tunnel_sign_in_required",
      message: "Sign in or allow Dev Tunnels access in VS Code.",
      awaitingSignIn: true,
    });
    await waitFor(() => {
      expect(
        (
          screen.getByTestId(
            "endpoint-tunnel-auth-waiting-retry",
          ) as HTMLButtonElement
        ).disabled,
      ).toBe(false);
    });

    rerender(<EndpointsModal {...makeProps(2)} />);
    await waitFor(() => {
      expect(screen.getByTestId("endpoint-form-error").textContent).toMatch(
        /Endpoint not found/i,
      );
    });
    expect(screen.queryByTestId("endpoint-tunnel-auth-waiting")).toBeNull();

    // 3) Discover waiting Cancel closes empty panel; editing URL also cancels pending Discover wait.
    fireEvent.click(screen.getByTestId("discover-tunnels-button"));
    await screen.findByTestId("discover-tunnel-auth-waiting");
    fireEvent.click(screen.getByTestId("discover-tunnel-auth-waiting-cancel"));
    expect(screen.queryByTestId("discovered-tunnels-panel")).toBeNull();

    fireEvent.click(screen.getByTestId("discover-tunnels-button"));
    await screen.findByTestId("discover-tunnel-auth-waiting");
    const discoverCallsBeforeEdit = onDiscoverTunnels.mock.calls.length;
    fireEvent.change(screen.getByLabelText("Endpoint URL"), {
      target: { value: "https://edited-23333.usw2.devtunnels.ms" },
    });
    expect(screen.queryByTestId("discovered-tunnels-panel")).toBeNull();
    rerender(<EndpointsModal {...makeProps(3)} />);
    await new Promise((r) => setTimeout(r, 20));
    expect(onDiscoverTunnels).toHaveBeenCalledTimes(discoverCallsBeforeEdit);
    unmount();

    // 4) 120s timeout transitions the waiting card heading to "Still waiting".
    vi.useFakeTimers();
    try {
      const timeoutTestCandidate = vi.fn().mockResolvedValue({
        ok: false,
        code: "tunnel_sign_in_required",
        message: "Sign in or allow Dev Tunnels access in VS Code.",
        awaitingSignIn: true,
      });
      render(
        <EndpointsModal
          open={true}
          localNode={{ ...LOCAL_NODE, authRequired: true }}
          endpoints={[]}
          federationAllowed={true}
          onClose={vi.fn()}
          onTestCandidate={timeoutTestCandidate}
          onTestSaved={vi.fn()}
          onCreateEndpoint={vi.fn()}
          onUpdateEndpoint={vi.fn()}
          onDeleteEndpoint={vi.fn()}
        />,
      );
      fireEvent.click(screen.getByTestId("open-add-endpoint-button"));
      fireEvent.change(screen.getByLabelText("Endpoint URL"), {
        target: { value: "https://slow-23333.usw2.devtunnels.ms" },
      });
      fireEvent.click(screen.getByTestId("test-endpoint-button"));
      await act(async () => {
        await Promise.resolve();
      });
      expect(
        screen.getByTestId("endpoint-tunnel-auth-waiting").textContent,
      ).toMatch(/Waiting for GitHub access in VS Code/i);
      await act(async () => {
        vi.advanceTimersByTime(120_000);
      });
      expect(
        screen.getByTestId("endpoint-tunnel-auth-waiting").textContent,
      ).toMatch(/Still waiting for GitHub access in VS Code/i);
    } finally {
      vi.useRealTimers();
    }
  });

  it("tests rotated Private Dev Tunnel URL in Edit mode via onTestSaved({ baseUrl }) and requires key for non-tunnel URL change", async () => {
    const onTestCandidate = vi.fn().mockResolvedValue({
      ok: true,
      node: { ...LOCAL_NODE, hostname: "lan-host" },
      latencyMs: 11,
    });
    const onTestSaved = vi.fn().mockResolvedValue({
      ok: true,
      node: { ...LOCAL_NODE, hostname: "macbook-pro" },
      latencyMs: 19,
    });

    render(
      <EndpointsModal
        open={true}
        localNode={{ ...LOCAL_NODE, authRequired: true }}
        endpoints={[{ ...REMOTE_ENDPOINT, privateTunnel: true }]}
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
    const urlInput = screen.getByLabelText("Endpoint URL");

    // Change to another Dev Tunnel URL -> label indicates saved key reuse, Test calls onTestSaved with { baseUrl }.
    fireEvent.change(urlInput, {
      target: { value: "https://mac-new-23333.usw2.devtunnels.ms" },
    });
    expect(
      screen.getByLabelText(
        /leave blank to reuse saved key for the same machine/i,
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByTestId("test-endpoint-button"));
    await waitFor(() => {
      expect(onTestSaved).toHaveBeenCalledWith(REMOTE_ENDPOINT.id, {
        baseUrl: "https://mac-new-23333.usw2.devtunnels.ms",
      });
    });
    expect(onTestCandidate).not.toHaveBeenCalled();

    // Change to a non-tunnel URL -> label requires key and Test uses onTestCandidate.
    fireEvent.change(urlInput, {
      target: { value: "https://lan.example.com:23333" },
    });
    expect(screen.getByLabelText(/required when changing URL/i)).toBeTruthy();
    fireEvent.click(screen.getByTestId("test-endpoint-button"));
    await waitFor(() => {
      expect(onTestCandidate).toHaveBeenCalledWith({
        baseUrl: "https://lan.example.com:23333",
      });
    });
  });

  it("shows Reconnect button for disconnected Dev Tunnel endpoints and Incompatible badge for protocol mismatch", async () => {
    const onTestSaved = vi.fn().mockResolvedValue({
      ok: true,
      node: { ...LOCAL_NODE, hostname: "macbook-pro" },
      latencyMs: 22,
    });
    const disconnectedTunnel: EndpointPublicView = {
      ...REMOTE_ENDPOINT,
      privateTunnel: false,
      status: "auth_error",
      lastErrorCode: "tunnel_auth_required",
      lastError: "Sign in to Dev Tunnels on the Podium host.",
    };
    const incompatiblePeer: EndpointPublicView = {
      ...REMOTE_ENDPOINT,
      id: "ep-incompat",
      name: "Future Box",
      baseUrl: "https://future.example.com",
      status: "auth_error",
      lastErrorCode: "endpoint_incompatible",
      lastError:
        'Remote host "future-box" uses Podium protocol v2. Update Agent Maestro on this Podium host, then run Test Connection.',
    };

    render(
      <EndpointsModal
        open={true}
        localNode={{ ...LOCAL_NODE, authRequired: true }}
        endpoints={[disconnectedTunnel, incompatiblePeer]}
        federationAllowed={true}
        onClose={vi.fn()}
        onTestCandidate={vi.fn()}
        onTestSaved={onTestSaved}
        onCreateEndpoint={vi.fn()}
        onUpdateEndpoint={vi.fn()}
        onDeleteEndpoint={vi.fn()}
      />,
    );

    expect(screen.getByText("Incompatible")).toBeTruthy();
    fireEvent.click(
      screen.getByTestId(`reconnect-tunnel-${disconnectedTunnel.id}`),
    );
    await waitFor(() => {
      expect(onTestSaved).toHaveBeenCalledWith(disconnectedTunnel.id, {
        reconnectPrivateTunnel: true,
      });
      expect(
        screen.getByText(/MacBook Pro: private tunnel reconnected/i),
      ).toBeTruthy();
    });
  });

  it("supports explicit reconnectPrivateTunnel with a new key on both Test and Save in Edit mode, keeps checkbox visible when ticked after failed test, hides Reconnect on healthy public tunnel, and requires key on keyless primary URL rotation", async () => {
    const onTestSaved = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        code: "tunnel_auth_required",
        message: "Sign in to Dev Tunnels on the Podium host.",
      })
      .mockResolvedValueOnce({
        ok: true,
        node: { ...LOCAL_NODE, hostname: "macbook-pro" },
        latencyMs: 17,
      });
    const onUpdateEndpoint = vi.fn().mockResolvedValue({
      ...REMOTE_ENDPOINT,
      privateTunnel: true,
    });
    const onTestCandidate = vi.fn();
    const disconnectedTunnel: EndpointPublicView = {
      ...REMOTE_ENDPOINT,
      privateTunnel: false,
      status: "auth_error",
      lastErrorCode: "tunnel_auth_required",
    };
    const healthyPublicTunnel: EndpointPublicView = {
      ...REMOTE_ENDPOINT,
      id: "ep-pub-healthy",
      name: "Healthy Public",
      privateTunnel: false,
      status: "connected",
    };

    const { unmount } = render(
      <EndpointsModal
        open={true}
        localNode={{ ...LOCAL_NODE, authRequired: true }}
        endpoints={[disconnectedTunnel, healthyPublicTunnel]}
        federationAllowed={true}
        onClose={vi.fn()}
        onTestCandidate={onTestCandidate}
        onTestSaved={onTestSaved}
        onCreateEndpoint={vi.fn()}
        onUpdateEndpoint={onUpdateEndpoint}
        onDeleteEndpoint={vi.fn()}
      />,
    );

    // Healthy public Dev Tunnel does NOT show a Reconnect button.
    expect(screen.queryByTestId("reconnect-tunnel-ep-pub-healthy")).toBeNull();
    expect(
      screen.getByTestId(`reconnect-tunnel-${disconnectedTunnel.id}`),
    ).toBeTruthy();

    // Edit healthy public tunnel that later became private: Test fails with tunnel_auth_required,
    // checkbox appears, ticking it keeps it visible even though testResult cleared.
    fireEvent.click(
      screen.getByRole("button", { name: "Edit Healthy Public" }),
    );
    expect(screen.queryByTestId("edit-reconnect-tunnel-checkbox")).toBeNull();
    fireEvent.change(screen.getByLabelText(/Remote Admin API Key/), {
      target: { value: "rotated-remote-key" },
    });
    // Unchecked Test uses onTestSaved with { apiKey } (NOT onTestCandidate), matching Save policy!
    fireEvent.click(screen.getByTestId("test-endpoint-button"));
    await waitFor(() => {
      expect(onTestSaved).toHaveBeenNthCalledWith(1, healthyPublicTunnel.id, {
        apiKey: "rotated-remote-key",
      });
    });
    expect(onTestCandidate).not.toHaveBeenCalled();

    // Checkbox appeared due to failed testResult; ticking it clears testResult yet keeps checkbox visible.
    const checkbox = await screen.findByTestId(
      "edit-reconnect-tunnel-checkbox",
    );
    fireEvent.click(checkbox);
    expect(
      (screen.getByTestId("edit-reconnect-tunnel-checkbox") as HTMLInputElement)
        .checked,
    ).toBe(true);

    // Checked Test passes BOTH apiKey and reconnectPrivateTunnel: true.
    fireEvent.click(screen.getByTestId("test-endpoint-button"));
    await waitFor(() => {
      expect(onTestSaved).toHaveBeenNthCalledWith(2, healthyPublicTunnel.id, {
        apiKey: "rotated-remote-key",
        reconnectPrivateTunnel: true,
      });
    });

    // Save passes the exact same reconnectPrivateTunnel + apiKey payload.
    fireEvent.click(screen.getByTestId("save-endpoint-button"));
    await waitFor(() => {
      expect(onUpdateEndpoint).toHaveBeenCalledWith(healthyPublicTunnel.id, {
        name: "Healthy Public",
        apiKey: "rotated-remote-key",
        reconnectPrivateTunnel: true,
      });
    });

    unmount();

    // Keyless primary must NOT promise saved-key reuse on Dev Tunnel URL rotation.
    const keylessCandidate = vi.fn().mockResolvedValue({
      ok: false,
      code: "tunnel_auth_required",
      message: "Sign in required.",
    });
    const keylessSaved = vi.fn();
    render(
      <EndpointsModal
        open={true}
        localNode={{ ...LOCAL_NODE, authRequired: false }}
        endpoints={[REMOTE_ENDPOINT]}
        federationAllowed={true}
        onClose={vi.fn()}
        onTestCandidate={keylessCandidate}
        onTestSaved={keylessSaved}
        onCreateEndpoint={vi.fn()}
        onUpdateEndpoint={vi.fn()}
        onDeleteEndpoint={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Edit MacBook Pro" }));
    fireEvent.change(screen.getByLabelText("Endpoint URL"), {
      target: { value: "https://mac-other-23333.usw2.devtunnels.ms" },
    });
    expect(screen.getByLabelText(/required when changing URL/i)).toBeTruthy();
    fireEvent.click(screen.getByTestId("test-endpoint-button"));
    await waitFor(() => {
      expect(keylessCandidate).toHaveBeenCalledWith({
        baseUrl: "https://mac-other-23333.usw2.devtunnels.ms",
      });
    });
    expect(keylessSaved).not.toHaveBeenCalled();
  });

  it("shows calm Offline badge for tunnel_offline without TunnelHelp or Tunnel access label", () => {
    const sleepingPeer: EndpointPublicView = {
      ...REMOTE_ENDPOINT,
      privateTunnel: true,
      status: "unreachable",
      lastErrorCode: "tunnel_offline",
      lastError:
        "Machine may be offline or its forwarded port stopped. Will retry automatically; if the URL changed, edit the endpoint.",
    };
    render(
      <EndpointsModal
        open
        localNode={{ ...LOCAL_NODE, authRequired: true }}
        endpoints={[sleepingPeer]}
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
    expect(screen.queryByText("Private Dev Tunnel access")).toBeNull();
    expect(
      screen.getByText(/Machine may be offline or its forwarded port stopped/),
    ).toBeTruthy();
  });

  it("hides Scan QR when camera getUserMedia is unavailable, and scans via native BarcodeDetector with full track cleanup", async () => {
    const origMediaDevices = navigator.mediaDevices;
    const origBarcodeDetector = (
      window as Window & { BarcodeDetector?: unknown }
    ).BarcodeDetector;
    const origVisibility = Object.getOwnPropertyDescriptor(
      document,
      "visibilityState",
    );

    const restoreAll = () => {
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: origMediaDevices,
      });
      if (origBarcodeDetector === undefined) {
        delete (window as Window & { BarcodeDetector?: unknown })
          .BarcodeDetector;
      } else {
        (window as Window & { BarcodeDetector?: unknown }).BarcodeDetector =
          origBarcodeDetector;
      }
      if (origVisibility) {
        Object.defineProperty(document, "visibilityState", origVisibility);
      } else {
        delete (document as unknown as Record<string, unknown>).visibilityState;
      }
    };

    try {
      // 1. Without navigator.mediaDevices.getUserMedia -> Scan QR button is hidden.
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: undefined,
      });
      const onTestCandidate = vi.fn();
      const onCreateEndpoint = vi.fn();
      const onClose = vi.fn();
      const { unmount } = render(
        <EndpointsModal
          open
          localNode={{ ...LOCAL_NODE, authRequired: true }}
          endpoints={[]}
          federationAllowed
          onClose={onClose}
          onTestCandidate={onTestCandidate}
          onTestSaved={vi.fn()}
          onCreateEndpoint={onCreateEndpoint}
          onUpdateEndpoint={vi.fn()}
          onDeleteEndpoint={vi.fn()}
        />,
      );
      fireEvent.click(screen.getByTestId("open-add-endpoint-button"));
      expect(screen.queryByTestId("scan-qr-button")).toBeNull();
      unmount();

      // 2. With getUserMedia + native BarcodeDetector supporting qr_code.
      const stopTrack = vi.fn();
      const mockStream = Object.assign(
        typeof MediaStream === "function" ? new MediaStream() : {},
        { getTracks: () => [{ stop: stopTrack }] },
      ) as unknown as MediaStream;
      const getUserMedia = vi.fn().mockResolvedValue(mockStream);
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: { getUserMedia },
      });

      const detectMock = vi
        .fn()
        .mockResolvedValueOnce([{ rawValue: "javascript:alert(1)" }])
        .mockResolvedValueOnce([
          { rawValue: "https://qrbox-23333.usw2.devtunnels.ms/podium" },
        ]);
      class FakeBarcodeDetector {
        static getSupportedFormats = vi.fn().mockResolvedValue(["qr_code"]);
        detect = detectMock;
      }
      (window as Window & { BarcodeDetector?: unknown }).BarcodeDetector =
        FakeBarcodeDetector;

      const origPlay = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
      try {
        const view = render(
          <EndpointsModal
            open
            localNode={{ ...LOCAL_NODE, authRequired: true }}
            endpoints={[]}
            federationAllowed
            onClose={onClose}
            onTestCandidate={onTestCandidate}
            onTestSaved={vi.fn()}
            onCreateEndpoint={onCreateEndpoint}
            onUpdateEndpoint={vi.fn()}
            onDeleteEndpoint={vi.fn()}
          />,
        );
        fireEvent.click(screen.getByTestId("open-add-endpoint-button"));
        fireEvent.click(screen.getByTestId("scan-qr-button"));

        const video = (await screen.findByTestId(
          "qr-scanner-video",
        )) as HTMLVideoElement;
        expect(video.hasAttribute("playsinline")).toBe(true);
        expect(video.muted).toBe(true);
        Object.defineProperty(video, "readyState", {
          configurable: true,
          value: 4,
        });
        Object.defineProperty(video, "videoWidth", {
          configurable: true,
          value: 640,
        });
        Object.defineProperty(video, "videoHeight", {
          configurable: true,
          value: 480,
        });

        await waitFor(() => {
          expect(getUserMedia).toHaveBeenCalledWith({
            video: { facingMode: { ideal: "environment" } },
            audio: false,
          });
        });

        // First frame returns invalid javascript: payload -> shows error, keeps scanning.
        await waitFor(() => {
          expect(
            screen.getByTestId("qr-scanner-payload-error").textContent,
          ).toMatch(/Only http:\/\/ and https:\/\//);
        });

        // Second frame returns valid /podium devtunnel QR -> populates origin, closes overlay, stops tracks, NEVER auto-tests/saves.
        await waitFor(() => {
          expect(screen.queryByTestId("qr-scanner-overlay")).toBeNull();
        });
        expect(
          (screen.getByLabelText("Endpoint URL") as HTMLInputElement).value,
        ).toBe("https://qrbox-23333.usw2.devtunnels.ms");
        expect(stopTrack).toHaveBeenCalledTimes(1);
        expect(onTestCandidate).not.toHaveBeenCalled();
        expect(onCreateEndpoint).not.toHaveBeenCalled();

        // 3. Reopen scanner and press Escape -> closes overlay ONLY (not modal) and stops tracks.
        fireEvent.click(screen.getByTestId("scan-qr-button"));
        await screen.findByTestId("qr-scanner-overlay");
        await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(2));
        fireEvent.keyDown(window, { key: "Escape" });
        await waitFor(() => {
          expect(screen.queryByTestId("qr-scanner-overlay")).toBeNull();
        });
        expect(onClose).not.toHaveBeenCalled();
        expect(stopTrack).toHaveBeenCalledTimes(2);

        // 4. Reopen scanner and background page (`visibilityState === "hidden"`) -> stops tracks & closes overlay.
        fireEvent.click(screen.getByTestId("scan-qr-button"));
        await screen.findByTestId("qr-scanner-overlay");
        await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(3));
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          value: "hidden",
        });
        document.dispatchEvent(new Event("visibilitychange"));
        await waitFor(() => {
          expect(screen.queryByTestId("qr-scanner-overlay")).toBeNull();
        });
        expect(stopTrack).toHaveBeenCalledTimes(3);

        view.unmount();
      } finally {
        HTMLMediaElement.prototype.play = origPlay;
      }
    } finally {
      restoreAll();
    }
  });

  it("falls back to lazy jsQR when BarcodeDetector does not support qr_code", async () => {
    const origMediaDevices = navigator.mediaDevices;
    const origBarcodeDetector = (
      window as Window & { BarcodeDetector?: unknown }
    ).BarcodeDetector;
    const origPlay = HTMLMediaElement.prototype.play;
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    jsqrMock.mockReset();

    const stopTrack = vi.fn();
    const fallbackStream = Object.assign(
      typeof MediaStream === "function" ? new MediaStream() : {},
      { getTracks: () => [{ stop: stopTrack }] },
    ) as unknown as MediaStream;
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi.fn().mockResolvedValue(fallbackStream),
      },
    });
    class BarcodeDetectorWithoutQr {
      static getSupportedFormats = vi.fn().mockResolvedValue(["ean_13"]);
      detect = vi.fn();
    }
    (window as Window & { BarcodeDetector?: unknown }).BarcodeDetector =
      BarcodeDetectorWithoutQr;
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLCanvasElement.prototype.getContext = vi.fn().mockReturnValue({
      drawImage: vi.fn(),
      getImageData: vi.fn().mockReturnValue({
        data: new Uint8ClampedArray(16),
        width: 2,
        height: 2,
      }),
    }) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    jsqrMock.mockReturnValue({ data: "https://192.168.1.77:23333/" });

    const onTestCandidate = vi.fn();
    try {
      render(
        <EndpointsModal
          open
          localNode={{ ...LOCAL_NODE, authRequired: true }}
          endpoints={[]}
          federationAllowed
          onClose={vi.fn()}
          onTestCandidate={onTestCandidate}
          onTestSaved={vi.fn()}
          onCreateEndpoint={vi.fn()}
          onUpdateEndpoint={vi.fn()}
          onDeleteEndpoint={vi.fn()}
        />,
      );
      fireEvent.click(screen.getByTestId("open-add-endpoint-button"));
      fireEvent.click(screen.getByTestId("scan-qr-button"));

      const video = (await screen.findByTestId(
        "qr-scanner-video",
      )) as HTMLVideoElement;
      Object.defineProperty(video, "readyState", {
        configurable: true,
        value: 4,
      });
      Object.defineProperty(video, "videoWidth", {
        configurable: true,
        value: 320,
      });
      Object.defineProperty(video, "videoHeight", {
        configurable: true,
        value: 240,
      });

      await waitFor(() => {
        expect(screen.queryByTestId("qr-scanner-overlay")).toBeNull();
      });
      expect(jsqrMock).toHaveBeenCalled();
      expect(
        (screen.getByLabelText("Endpoint URL") as HTMLInputElement).value,
      ).toBe("https://192.168.1.77:23333");
      expect(stopTrack).toHaveBeenCalledTimes(1);
      expect(onTestCandidate).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: origMediaDevices,
      });
      if (origBarcodeDetector === undefined) {
        delete (window as Window & { BarcodeDetector?: unknown })
          .BarcodeDetector;
      } else {
        (window as Window & { BarcodeDetector?: unknown }).BarcodeDetector =
          origBarcodeDetector;
      }
      HTMLMediaElement.prototype.play = origPlay;
      HTMLCanvasElement.prototype.getContext = origGetContext;
    }
  });

  it("handles camera track ended interruption, pending getUserMedia unmount cleanup, and Edit mode Scan QR", async () => {
    const origMediaDevices = navigator.mediaDevices;
    const origBarcodeDetector = (
      window as Window & { BarcodeDetector?: unknown }
    ).BarcodeDetector;
    const origPlay = HTMLMediaElement.prototype.play;

    let resolvePendingMedia!: (stream: MediaStream) => void;
    const trackListeners = new Map<string, Set<() => void>>();
    const endedStop = vi.fn();
    const endedTrack = {
      stop: endedStop,
      addEventListener: (type: string, fn: () => void) => {
        const set = trackListeners.get(type) ?? new Set<() => void>();
        set.add(fn);
        trackListeners.set(type, set);
      },
      removeEventListener: (type: string, fn: () => void) => {
        trackListeners.get(type)?.delete(fn);
      },
    };
    const streamWithEnded = Object.assign(
      typeof MediaStream === "function" ? new MediaStream() : {},
      {
        getTracks: () => [endedTrack],
        getVideoTracks: () => [endedTrack],
      },
    ) as unknown as MediaStream;

    const pendingStop = vi.fn();
    const pendingStream = Object.assign(
      typeof MediaStream === "function" ? new MediaStream() : {},
      {
        getTracks: () => [{ stop: pendingStop }],
        getVideoTracks: () => [{ stop: pendingStop }],
      },
    ) as unknown as MediaStream;

    const getUserMedia = vi
      .fn()
      .mockResolvedValueOnce(streamWithEnded)
      .mockImplementationOnce(
        () =>
          new Promise<MediaStream>((resolve) => {
            resolvePendingMedia = resolve;
          }),
      );

    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia },
    });
    delete (window as Window & { BarcodeDetector?: unknown }).BarcodeDetector;
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);

    try {
      const view = render(
        <EndpointsModal
          open
          localNode={{ ...LOCAL_NODE, authRequired: true }}
          endpoints={[REMOTE_ENDPOINT]}
          federationAllowed
          onClose={vi.fn()}
          onTestCandidate={vi.fn()}
          onTestSaved={vi.fn()}
          onCreateEndpoint={vi.fn()}
          onUpdateEndpoint={vi.fn()}
          onDeleteEndpoint={vi.fn()}
        />,
      );

      // Edit mode also exposes Scan QR.
      fireEvent.click(
        screen.getByRole("button", { name: `Edit ${REMOTE_ENDPOINT.name}` }),
      );
      fireEvent.click(screen.getByTestId("scan-qr-button"));
      await screen.findByTestId("qr-scanner-video");
      await waitFor(() => expect(trackListeners.get("ended")?.size).toBe(1));

      // Simulate unexpected camera track ended (OS call/revoke).
      for (const fn of trackListeners.get("ended") ?? []) {
        fn();
      }
      await waitFor(() => {
        expect(screen.getByTestId("qr-scanner-error").textContent).toMatch(
          /ended unexpectedly/i,
        );
      });
      expect(endedStop).toHaveBeenCalledTimes(1);

      // Close and reopen scanner, then unmount while getUserMedia is still pending.
      fireEvent.click(screen.getByTestId("close-qr-scanner-button"));
      expect(screen.queryByTestId("qr-scanner-overlay")).toBeNull();
      fireEvent.click(screen.getByTestId("scan-qr-button"));
      await screen.findByTestId("qr-scanner-overlay");
      view.unmount();

      // Late getUserMedia resolution after unmount MUST immediately stop all tracks.
      resolvePendingMedia(pendingStream);
      await waitFor(() => expect(pendingStop).toHaveBeenCalledTimes(1));

      // Blocked video.play() MUST immediately release camera tracks and show an error.
      const blockedStop = vi.fn();
      const blockedStream = Object.assign(
        typeof MediaStream === "function" ? new MediaStream() : {},
        {
          getTracks: () => [{ stop: blockedStop }],
          getVideoTracks: () => [{ stop: blockedStop }],
        },
      ) as unknown as MediaStream;
      getUserMedia.mockResolvedValueOnce(blockedStream);
      HTMLMediaElement.prototype.play = vi.fn().mockRejectedValue(
        Object.assign(new Error("Playback blocked by autoplay policy"), {
          name: "NotAllowedError",
        }),
      );
      render(
        <EndpointsModal
          open
          localNode={{ ...LOCAL_NODE, authRequired: true }}
          endpoints={[]}
          federationAllowed
          onClose={vi.fn()}
          onTestCandidate={vi.fn()}
          onTestSaved={vi.fn()}
          onCreateEndpoint={vi.fn()}
          onUpdateEndpoint={vi.fn()}
          onDeleteEndpoint={vi.fn()}
        />,
      );
      fireEvent.click(screen.getByTestId("open-add-endpoint-button"));
      fireEvent.click(screen.getByTestId("scan-qr-button"));
      await waitFor(() => {
        expect(screen.getByTestId("qr-scanner-error")).toBeTruthy();
      });
      expect(blockedStop).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: origMediaDevices,
      });
      if (origBarcodeDetector === undefined) {
        delete (window as Window & { BarcodeDetector?: unknown })
          .BarcodeDetector;
      } else {
        (window as Window & { BarcodeDetector?: unknown }).BarcodeDetector =
          origBarcodeDetector;
      }
      HTMLMediaElement.prototype.play = origPlay;
    }
  });

  it("exports and imports metadata-only fleet manifests when Admin auth is set and badges confirmation_required peers", async () => {
    const onExportManifest = vi.fn().mockResolvedValue({
      format: "agent-maestro-fleet-manifest",
      version: 1,
      exportedAt: "2026-12-31T00:00:00.000Z",
      sourceNode: {
        nodeId: LOCAL_NODE.nodeId,
        name: LOCAL_NODE.hostname,
      },
      endpoints: [
        {
          name: "MacBook Pro",
          baseUrl: "https://mac-23333.usw2.devtunnels.ms",
          nodeId: "22222222-2222-4222-8222-222222222222",
          enabled: true,
        },
      ],
    });
    const onImportManifest = vi.fn().mockResolvedValue({
      importedCount: 0,
      needsKeyCount: 1,
      skippedSelfCount: 1,
      skippedDuplicateCount: 0,
      failedCount: 0,
      items: [
        {
          name: "Old Primary",
          baseUrl: "",
          outcome: "skipped_no_url",
          message:
            "Previous Primary was exported without a reachable URL; add it manually in Endpoints if needed.",
        },
      ],
    });

    const createObjectURL = vi.fn().mockReturnValue("blob:manifest");
    const revokeObjectURL = vi.fn();
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = createObjectURL;
    URL.revokeObjectURL = revokeObjectURL;

    const confirmKeyPeer: EndpointPublicView = {
      ...REMOTE_ENDPOINT,
      id: "ep-confirm",
      name: "Legacy Imported",
      status: "auth_error",
      lastErrorCode: "confirmation_required",
      pendingVerification: true,
    };

    try {
      render(
        <EndpointsModal
          open
          localNode={{ ...LOCAL_NODE, authRequired: true }}
          endpoints={[confirmKeyPeer]}
          federationAllowed
          onClose={vi.fn()}
          onExportManifest={onExportManifest}
          onImportManifest={onImportManifest}
          onTestCandidate={vi.fn()}
          onTestSaved={vi.fn()}
          onCreateEndpoint={vi.fn()}
          onUpdateEndpoint={vi.fn()}
          onDeleteEndpoint={vi.fn()}
        />,
      );

      expect(screen.getByText("Confirm key")).toBeTruthy();

      fireEvent.click(screen.getByTestId("export-manifest-button"));
      await waitFor(() => {
        expect(onExportManifest).toHaveBeenCalledTimes(1);
        const text = screen.getByRole("status").textContent ?? "";
        expect(text).toMatch(/metadata-only manifest/i);
        expect(text).toMatch(/localhost Primary URL was omitted/i);
      });

      const manifestInput = screen.getByTestId(
        "import-manifest-input",
      ) as HTMLInputElement;
      expect(manifestInput.tabIndex).toBe(-1);
      expect(manifestInput.getAttribute("aria-hidden")).toBe("true");
      const manifestFile = new File(
        [
          JSON.stringify({
            format: "agent-maestro-fleet-manifest",
            version: 1,
            exportedAt: "2026-12-31T00:00:00.000Z",
            endpoints: [
              {
                name: "Workstation",
                baseUrl: "https://ws-23333.usw2.devtunnels.ms",
              },
            ],
          }),
        ],
        "fleet.json",
        { type: "application/json" },
      );
      fireEvent.change(manifestInput, { target: { files: [manifestFile] } });
      await waitFor(() => {
        expect(onImportManifest).toHaveBeenCalledTimes(1);
        const text = screen.getByRole("status").textContent ?? "";
        expect(text).toMatch(/1 imported \(enter Admin keys to connect\)/i);
        expect(text).toMatch(/1 previous Primary omitted/i);
      });
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });
});
