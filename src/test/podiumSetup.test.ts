import * as assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { mock } from "node:test";
import * as vscode from "vscode";

import {
  addressFromPortRow,
  registerPodiumSetupCommands,
} from "../commands/podiumSetupCommands";
import {
  guideCommands,
  podiumAddress,
  podiumSetupHtml,
} from "../commands/podiumSetupGuide";
import { registerProxyCommands } from "../commands/proxyCommands";
import { ProxyServer } from "../server/ProxyServer";
import { ADMIN_API_KEY_SECRET_KEY } from "../utils/constant";

suite("Podium setup", () => {
  suiteSetup(async function () {
    // Finish real command registration before the tests stub the shared VS Code API.
    this.timeout(10_000);
    const extension = vscode.extensions.getExtension("Joouis.agent-maestro");
    assert.ok(extension);
    await extension.activate();
  });

  const fonts = {
    href: "https://file+.vscode-resource.vscode-cdn.net/extension/dist/web/assets/setup-fonts.css",
    cspSource: "https://*.vscode-cdn.net",
  };
  const port = 33489;
  const origin = "https://example-33489.usw2.devtunnels.ms";
  const expected = origin + "/podium";
  const row = {
    remotePort: port,
    remoteHost: "localhost",
    localAddress: origin + "/",
  };

  test("offers setup in the existing startup notification and waits for an explicit choice", async () => {
    const register = vscode.commands.registerCommand;
    const execute = vscode.commands.executeCommand;
    const info = vscode.window.showInformationMessage;
    let start!: () => Promise<void>;
    let answer!: (choice?: string) => void;
    const offers: unknown[][] = [];
    const opened: string[] = [];
    try {
      vscode.commands.registerCommand = (id, handler) => {
        if (id === "agent-maestro.startProxyServer") {
          start = handler;
        }
        return new vscode.Disposable(() => {});
      };
      vscode.window.showInformationMessage = ((
        _message: string,
        ...actions: unknown[]
      ) => {
        offers.push(actions);
        return new Promise<string | undefined>((resolve) => {
          answer = resolve;
        });
      }) as typeof info;
      vscode.commands.executeCommand = (async (id: string) => {
        opened.push(id);
      }) as typeof execute;
      registerProxyCommands(
        {
          start: async () => ({ started: true }),
          getOpenApiUrl: () => "http://localhost:33489/openapi.json",
        } as unknown as ProxyServer,
        { subscriptions: [] } as unknown as vscode.ExtensionContext,
      );
      await start();
      assert.deepEqual(offers, [["Podium Anywhere"]]);
      assert.deepEqual(opened, []);
      answer();
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.deepEqual(opened, []);
      await start();
      answer("Podium Anywhere");
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.deepEqual(opened, [guideCommands.open]);
    } finally {
      vscode.commands.registerCommand = register;
      vscode.commands.executeCommand = execute;
      vscode.window.showInformationMessage = info;
    }
  });

  const waitFor = async (condition: () => boolean, message: string) => {
    const deadline = Date.now() + 3_000;
    while (!condition() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(condition(), message);
  };

  test("selects an existing setup tab after the extension host loses its panel reference", async function () {
    this.timeout(10_000);
    const groups = vscode.window.tabGroups;
    const tabs = () => groups.all.flatMap((group) => group.tabs);
    const info = vscode.window.showInformationMessage;
    const actions: unknown[] = [];
    let answer: ((choice?: string) => void) | undefined;
    const other = vscode.window.createWebviewPanel(
      "test.unrelated",
      "Podium Setup",
      vscode.ViewColumn.Active,
    );
    const original = vscode.window.createWebviewPanel(
      "agent-maestro.podiumSetup",
      "Podium Setup",
      vscode.ViewColumn.Beside,
    );
    let cover: vscode.WebviewPanel | undefined;
    try {
      vscode.window.showInformationMessage = ((_: string, action: unknown) => {
        actions.push(action);
        return new Promise<string | undefined>((resolve) => {
          answer = resolve;
        });
      }) as typeof info;
      await waitFor(
        () =>
          original.active &&
          original.viewColumn !== undefined &&
          groups.activeTabGroup.viewColumn === original.viewColumn,
        "expected the original panel to open beside the unrelated webview",
      );
      const first = groups.activeTabGroup.activeTab;
      assert.ok(first);
      cover = vscode.window.createWebviewPanel(
        "test.cover",
        "Cover",
        first.group.viewColumn,
      );
      other.reveal(other.viewColumn);
      await waitFor(
        () =>
          other.active &&
          !original.visible &&
          !!cover?.visible &&
          !first.group.isActive &&
          !first.isActive,
        "expected setup to be hidden in another group",
      );
      const before = tabs();
      const open = () => vscode.commands.executeCommand(guideCommands.open);
      await Promise.all([open(), open()]);
      await waitFor(
        () => original.active,
        "expected the original setup panel to regain focus",
      );
      assert.equal(groups.activeTabGroup.activeTab, first);
      await open();
      assert.deepEqual(tabs(), before);
      assert.deepEqual(actions, ["Reopen Setup"]);
      assert.ok(answer);
      answer();
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.deepEqual(tabs(), before);
      await open();
      answer("Reopen Setup");
      await waitFor(
        () =>
          !tabs().includes(first) &&
          tabs().some((tab) => !before.includes(tab)),
        "expected a fresh panel only after choosing Reopen Setup",
      );
      const added = tabs().filter((tab) => !before.includes(tab));
      assert.equal(added.length, 1);
      assert.equal(added[0].label, "Podium Setup");
      other.reveal(other.viewColumn);
      await waitFor(
        () => other.active && !added[0].group.isActive,
        "expected focus to leave the live setup group",
      );
      await open();
      await waitFor(
        () => groups.activeTabGroup.activeTab === added[0],
        "expected the live setup tab to regain focus",
      );
      await groups.close(added);
      await waitFor(
        () => !tabs().includes(added[0]),
        "setup tab did not close",
      );
    } finally {
      answer?.();
      vscode.window.showInformationMessage = info;
      cover?.dispose();
      other.dispose();
      original.dispose();
    }
  });

  test("reflects the running server and applied Admin status while the guide stays visible", async () => {
    const commands = new Map<string, (...args: unknown[]) => Promise<void>>();
    const closed = new vscode.EventEmitter<void>();
    const webview = {
      html: "",
      cspSource: fonts.cspSource,
      asWebviewUri: () => vscode.Uri.parse(fonts.href),
    };
    let locked = true;
    let configured = true;
    const context = {
      subscriptions: [],
      extensionUri: vscode.Uri.file(process.cwd()),
      secrets: {
        async get(key: string) {
          if (key !== ADMIN_API_KEY_SECRET_KEY) {
            return undefined;
          }
          if (locked) {
            throw new Error("Storage unavailable");
          }
          return configured ? "test-only-admin-value" : undefined;
        },
      },
    } as unknown as vscode.ExtensionContext;
    const queueHome = await mkdtemp(path.join(os.tmpdir(), "am-setup-q-"));
    const proxy = new ProxyServer(0, context, {
      hostname: "127.0.0.1",
      queueHome,
    });
    const register = vscode.commands.registerCommand;
    const createPanel = vscode.window.createWebviewPanel;
    const execute = vscode.commands.executeCommand;
    const warn = vscode.window.showWarningMessage;
    try {
      vscode.commands.registerCommand = (id, handler) => {
        commands.set(id, handler);
        return new vscode.Disposable(() => commands.delete(id));
      };
      vscode.window.showWarningMessage = async () => undefined;
      const forwarded: string[] = [];
      let dismiss!: () => void;
      let reads = 0;
      vscode.commands.executeCommand = (async (id: string) => {
        if (id === "remote.tunnel.forwardCommandPalette") {
          forwarded.push(id);
          await new Promise<void>((resolve) => {
            dismiss = resolve;
          });
        }
      }) as typeof execute;
      vscode.window.createWebviewPanel = (_type, _title, _column, options) => {
        assert.equal(options?.enableScripts, false);
        assert.deepEqual(options?.localResourceRoots, [
          vscode.Uri.joinPath(context.extensionUri, "dist", "web", "assets"),
        ]);
        assert.deepEqual(
          options?.enableCommandUris,
          Object.values(guideCommands),
        );
        return {
          active: true,
          webview,
          reveal() {},
          onDidChangeViewState() {},
          onDidDispose: closed.event,
          dispose: () => closed.fire(),
        } as unknown as vscode.WebviewPanel;
      };
      registerPodiumSetupCommands(proxy, context, {
        async writeText() {
          assert.fail("Unexpected clipboard write");
        },
        async readText() {
          reads++;
          return "";
        },
      });
      const open = commands.get(guideCommands.open)!;
      await open();
      assert.match(webview.html, /Start server/);
      await proxy.refreshApiKey("admin");
      await proxy.start();
      assert.match(webview.html, /Unlock VS Code/);
      locked = false;
      await open();
      assert.match(webview.html, /Forward port <bdi>0<\/bdi>/);
      const connect = webview.html;
      const opening = commands.get(guideCommands.forward)!();
      assert.deepEqual(forwarded, ["remote.tunnel.forwardCommandPalette"]);
      assert.equal(webview.html, connect);
      assert.equal(reads, 0);
      dismiss();
      await opening;
      assert.match(webview.html, /aria-current="step">\s*<span>3<\/span>/);
      assert.match(webview.html, /role="status"/);
      assert.equal(webview.html.match(/class="done"/g)?.length, 1);
      assert.doesNotMatch(
        webview.html,
        /<img|Copy Address and Show QR Code|Paste Forwarded Address/,
      );
      configured = false;
      await proxy.refreshApiKey("admin");
      assert.doesNotMatch(webview.html, /role="status"/);
      configured = true;
      await proxy.refreshApiKey("admin");
      assert.equal(webview.html, connect);
      const reattempt = commands.get(guideCommands.forward)!();
      await commands.get(guideCommands.qr)!({
        remotePort: 0,
        localAddress: "https://sample-0.usw2.devtunnels.ms/",
      });
      dismiss();
      await reattempt;
      assert.match(webview.html, /aria-current="step">\s*<span>4<\/span>/);
      assert.match(webview.html, /<img/);
      const selected = webview.html;
      await commands.get(guideCommands.qr)!(row);
      assert.equal(webview.html, selected);
      configured = false;
      await proxy.refreshApiKey("admin");
      assert.match(webview.html, /Set Admin API Key/);
      assert.doesNotMatch(webview.html, /<img/);
      configured = true;
      await proxy.refreshApiKey("admin");
      assert.match(webview.html, /<img/);
      await proxy.stop();
      assert.match(webview.html, /Start server/);
      assert.doesNotMatch(webview.html, /<img/);
      await proxy.start();
      assert.equal(webview.html, connect);
      closed.fire();
      const closedHtml = webview.html;
      await proxy.stop();
      assert.equal(webview.html, closedHtml);
    } finally {
      vscode.window.createWebviewPanel = createPanel;
      vscode.commands.executeCommand = execute;
      vscode.window.showWarningMessage = warn;
      vscode.commands.registerCommand = register;
      for (const sub of context.subscriptions) {
        sub.dispose();
      }
      closed.dispose();
      if (proxy.getStatus().isRunning) {
        await proxy.stop();
      }
      await rm(queueHome, { recursive: true, force: true });
    }
  });

  suite("forwarded address lookup", () => {
    const handlers = new Map<string, (...args: unknown[]) => Promise<void>>();
    let closePanel: () => void;
    let deactivatePanel: () => void;
    const windowState = new vscode.EventEmitter<vscode.WindowState>();
    const status = new vscode.EventEmitter<void>();
    const proxy = {
      getStatus: () => ({ port, isRunning: true }),
      getApiKeys: () => ({ admin: { status: "set" } }),
      onDidChangePodiumStatus: status.event,
    } as unknown as ProxyServer;
    const context = {
      subscriptions: [],
      extensionUri: vscode.Uri.file(process.cwd()),
    } as unknown as vscode.ExtensionContext;
    const webview = {
      html: "",
      cspSource: fonts.cspSource,
      asWebviewUri: () => vscode.Uri.parse(fonts.href),
    };
    let active: boolean;
    let contents: string;
    let replacement: string | undefined;
    let pasted: string | undefined;
    let reads: number;
    let denied: boolean;
    let forwardUnavailable: boolean;
    let blockCopy: Promise<void> | undefined;
    const copies: unknown[] = [];
    const prompts: vscode.InputBoxOptions[] = [];
    const register = vscode.commands.registerCommand;
    const execute = vscode.commands.executeCommand;
    const createPanel = vscode.window.createWebviewPanel;
    const input = vscode.window.showInputBox;
    const copy = () => handlers.get(guideCommands.copy)!();
    const open = () => handlers.get(guideCommands.open)!();
    const forward = () => handlers.get(guideCommands.forward)!();
    const manual = () => handlers.get(guideCommands.manual)!();
    const back = () => handlers.get(guideCommands.back)!();
    const tick = async (ms: number) => {
      mock.timers.tick(ms);
      // Drain the copy promises without running unrelated extension-host I/O on the mocked clock.
      await new Promise<void>((resolve) => process.nextTick(resolve));
    };

    setup(() => {
      active = true;
      contents = origin;
      replacement = origin;
      pasted = undefined;
      reads = 0;
      denied = false;
      forwardUnavailable = false;
      blockCopy = undefined;
      copies.length = prompts.length = 0;
      mock.method(vscode.window, "onDidChangeWindowState", windowState.event);
      vscode.commands.registerCommand = (id, fn) => {
        handlers.set(id, fn);
        return new vscode.Disposable(() => handlers.delete(id));
      };
      vscode.commands.executeCommand = (async (id: string, item: unknown) => {
        if (
          id === "remote.tunnel.forwardCommandPalette" &&
          forwardUnavailable
        ) {
          throw new Error("Forward command unavailable");
        }
        if (id === "remote.tunnel.copyAddressInline") {
          copies.push(item);
          if (blockCopy) {
            await blockCopy;
          }
          if (replacement === undefined) {
            throw new Error("Missing command");
          }
          contents = replacement;
        }
      }) as typeof execute;
      vscode.window.createWebviewPanel = () => {
        const closed = new vscode.EventEmitter<void>();
        const changed =
          new vscode.EventEmitter<vscode.WebviewPanelOnDidChangeViewStateEvent>();
        closePanel = () => {
          closed.fire();
          closed.dispose();
          changed.dispose();
        };
        const panel = {
          get active() {
            return active;
          },
          visible: true,
          webview,
          reveal() {},
          onDidChangeViewState: changed.event,
          onDidDispose: closed.event,
          dispose: closePanel,
        } as unknown as vscode.WebviewPanel;
        deactivatePanel = () => {
          active = false;
          changed.fire({ webviewPanel: panel });
        };
        return panel;
      };
      vscode.window.showInputBox = async (opts) => {
        prompts.push(opts!);
        return pasted;
      };
      registerPodiumSetupCommands(proxy, context, {
        writeText: async (value) => {
          contents = value;
        },
        readText: async () => {
          reads++;
          if (denied) {
            throw new Error("Clipboard unavailable");
          }
          return contents;
        },
      });
    });

    teardown(() => {
      for (const sub of context.subscriptions.splice(0)) {
        sub.dispose();
      }
      mock.reset();
      vscode.commands.registerCommand = register;
      vscode.commands.executeCommand = execute;
      vscode.window.createWebviewPanel = createPanel;
      vscode.window.showInputBox = input;
    });
    suiteTeardown(() => {
      windowState.dispose();
      status.dispose();
    });

    test("dismissed setup recovery does not carry a Ports address into a new tab", async () => {
      const retained = createPanel(
        "agent-maestro.podiumSetup",
        "Podium Setup",
        vscode.ViewColumn.Active,
      );
      const info = vscode.window.showInformationMessage;
      let offered = false;
      try {
        vscode.window.showInformationMessage = (async () => {
          offered = true;
          return undefined;
        }) as typeof info;
        const groups = vscode.window.tabGroups;
        await waitFor(() => {
          const input = groups.activeTabGroup.activeTab?.input;
          return (
            retained.active &&
            input instanceof vscode.TabInputWebview &&
            input.viewType.endsWith("agent-maestro.podiumSetup")
          );
        }, "expected a retained setup tab");
        const tab = groups.activeTabGroup.activeTab;
        assert.ok(tab);
        await handlers.get(guideCommands.qr)!(row);
        assert.ok(offered);
        await groups.close(tab);
        await waitFor(
          () => groups.all.every((group) => !group.tabs.includes(tab)),
          "retained tab did not close",
        );
        await open();
        assert.doesNotMatch(webview.html, /Scan to open Podium/);
        assert.match(webview.html, /Forward a Port/);
      } finally {
        vscode.window.showInformationMessage = info;
        retained.dispose();
      }
    });

    test("Copy link only writes the displayed Podium URL from the active guide", async () => {
      const copyLink = () =>
        handlers.get(guideCommands.copyLink)!("https://unrelated.example/");
      await open();
      contents = "unchanged";
      await copyLink();
      assert.equal(contents, "unchanged");
      await handlers.get(guideCommands.qr)!(row);
      assert.match(webview.html, /Copy link/);
      active = false;
      await copyLink();
      assert.equal(contents, "unchanged");
      active = true;
      await copyLink();
      assert.equal(contents, expected);
      assert.equal(reads, 0);
      closePanel();
      contents = "after close";
      await copyLink();
      assert.equal(contents, "after close");
    });

    test("skipping to an existing port and returning never touches the clipboard", async () => {
      await open();
      const original = webview.html;
      await manual();
      assert.match(webview.html, /Copy Address and Show QR Code/);
      assert.doesNotMatch(webview.html, /role="status"/);
      await back();
      assert.equal(webview.html, original);
      assert.equal(reads, 0);
      assert.equal(copies.length, 0);
      assert.equal(prompts.length, 0);
    });

    test("manual copy works for existing ports and offers paste when there is no fresh address", async () => {
      active = false;
      await open();
      // A command dispatched from a different editor must not read the clipboard.
      await copy();
      await forward();
      await copy();
      assert.equal(reads, 0);
      assert.equal(copies.length, 0);
      assert.equal(prompts.length, 0);
      active = true;
      await manual();
      const cancelled = copy();
      closePanel();
      await cancelled;
      assert.equal(copies.length, 0);
      assert.equal(prompts.length, 0);
      await open();
      await manual();
      const connect = webview.html;
      // A port may already be forwarded before the guide is opened.
      for (replacement of [
        origin,
        origin + "/",
        origin.replace("33489", "3000"),
        "unrelated text",
        undefined,
      ]) {
        const before: number = prompts.length;
        await copy();
        assert.equal(prompts.length, before + 1);
        assert.match(prompts.at(-1)?.prompt ?? "", /No new address/);
        assert.equal(webview.html, connect);
      }
      assert.deepEqual(copies[0], {
        remoteHost: "localhost",
        remotePort: port,
        tunnelType: "Forwarded",
        source: { source: 0, description: "User Forwarded" },
      });
      const count = prompts.length;
      replacement = origin;
      await Promise.all([copy(), copy()]);
      assert.equal(prompts.length, count);
      assert.equal(copies.length, count + 1);
      assert.ok(webview.html.includes(expected));
      closePanel();
      await open();
      await manual();
      denied = true;
      pasted = origin;
      await copy();
      assert.equal(copies.length, count + 1);
      assert.equal(prompts.length, count + 1);
      assert.ok(webview.html.includes(expected));
    });

    test("falls back to manual setup when the native forward command fails", async () => {
      await open();
      const original = webview.html;
      const info = mock.method(
        vscode.window,
        "showInformationMessage",
        async () => undefined,
      );
      forwardUnavailable = true;
      await forward();
      assert.equal(reads, 0);
      assert.equal(prompts.length, 0);
      assert.match(webview.html, /Paste Forwarded Address/);
      assert.match(String(info.mock.calls[0]?.arguments[0]), /enter 33489/);
      await back();
      assert.equal(webview.html, original);
    });

    test("Back cancels a pending manual copy and ignores its result", async () => {
      await open();
      const original = webview.html;
      await manual();
      let finish!: () => void;
      blockCopy = new Promise<void>((resolve) => {
        finish = resolve;
      });
      replacement = origin.replace("example", "late");
      const pending = copy();
      await Promise.resolve();
      assert.equal(copies.length, 1);
      await back();
      assert.equal(webview.html, original);
      finish();
      await pending;
      assert.equal(webview.html, original);
      assert.equal(prompts.length, 0);
    });

    test("polls every 500 ms and displays a matching fresh address without another click", async () => {
      mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"] });
      await open();
      assert.equal(reads, 0);
      await forward();
      await tick(0);
      assert.match(webview.html, /role="status".*up to 10 seconds/);
      assert.equal(copies.length, 1);
      replacement = origin.replace("33489", "3000");
      await tick(499);
      assert.equal(copies.length, 1);
      await tick(1);
      assert.equal(copies.length, 2);
      assert.doesNotMatch(webview.html, /<img/);
      replacement = origin;
      await tick(500);
      assert.ok(webview.html.includes(expected));
      assert.match(webview.html, /aria-current="step">\s*<span>4<\/span>/);
      await tick(10_000);
      assert.equal(copies.length, 3);
      assert.equal(prompts.length, 0);
    });

    test("an address on the last poll at 9.5 seconds still opens the QR code automatically", async () => {
      mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"] });
      await open();
      await forward();
      await tick(0);
      for (let n = 0; n < 18; n++) {
        await tick(500);
      }
      assert.match(webview.html, /role="status"/);
      replacement = origin.replace("example", "slow");
      await tick(500);
      await tick(500);
      assert.ok(webview.html.includes(replacement + "/podium"));
      assert.equal(copies.length, 20);
      assert.equal(prompts.length, 0);
    });

    test("an unchanged address reveals only the manual controls at ten seconds without a prompt", async () => {
      mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"] });
      await open();
      await manual();
      const manualPage = webview.html;
      await back();
      await forward();
      await tick(0);
      for (let n = 0; n < 19; n++) {
        await tick(500);
      }
      await tick(499);
      assert.match(webview.html, /role="status"/);
      assert.equal(copies.length, 20);
      await tick(1);
      assert.equal(webview.html, manualPage);
      await tick(2000);
      assert.equal(copies.length, 20);
      assert.equal(prompts.length, 0);
      replacement = origin.replace("example", "new");
      await copy();
      assert.ok(webview.html.includes(replacement + "/podium"));
    });

    for (const end of [
      "timeout",
      "close",
      "deactivate",
      "window blur",
      "port selection",
    ] as const) {
      test(`a slow copy cannot overlap or override ${end}`, async () => {
        mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"] });
        let finish!: () => void;
        blockCopy = new Promise<void>((resolve) => {
          finish = resolve;
        });
        replacement = origin.replace("example", "late");
        await open();
        await forward();
        await tick(1000);
        assert.equal(copies.length, 1);
        if (end === "close") {
          closePanel();
          await open();
        }
        if (end === "deactivate") {
          deactivatePanel();
        }
        if (end === "window blur") {
          windowState.fire({ focused: false, active: true });
          assert.match(webview.html, /Copy Address and Show QR Code/);
        }
        if (end === "port selection") {
          await handlers.get(guideCommands.qr)!(row);
        }
        if (end === "timeout") {
          await tick(9_000);
        }
        assert.doesNotMatch(webview.html, /role="status"/);
        finish();
        await tick(5000);
        assert.equal(copies.length, 1);
        assert.equal(prompts.length, 0);
        assert.doesNotMatch(webview.html, /late-33489/);
        assert.equal(webview.html.includes(expected), end === "port selection");
      });
    }
  });

  test("uses the active AM port and a single forwarded row or pasted address", () => {
    assert.equal(addressFromPortRow(row, port), expected);
    assert.equal(addressFromPortRow([row], port), expected);
    assert.equal(
      addressFromPortRow(
        { remotePort: port, localUri: vscode.Uri.parse(origin) },
        port,
      ),
      expected,
    );
    assert.equal(
      addressFromPortRow(
        {
          remotePort: port,
          remoteHost: undefined,
          localAddress: "localhost:33489",
          localUri: vscode.Uri.parse(origin),
        },
        port,
      ),
      expected,
    );
    assert.equal(podiumAddress("  " + origin + "/  ", port), expected);
    assert.equal(addressFromPortRow(row, 23333), undefined);
    assert.equal(addressFromPortRow([row, row], port), undefined);
    assert.equal(
      addressFromPortRow({ ...row, remoteHost: "other" }, port),
      undefined,
    );
    assert.equal(addressFromPortRow(null, port), undefined);
  });

  test("accepts only the matching HTTPS Dev Tunnel origin without credentials or parameters", () => {
    for (const input of [
      undefined,
      {},
      origin.replace("https:", "http:"),
      origin.replace("33489", "23333"),
      origin.replace("example", "name@example"),
      origin + ".example.org",
      origin + ":8888",
      origin + "/other",
      origin + "?example=1",
      origin + "#example",
      origin + '"',
      "https://localhost:33489",
    ]) {
      assert.equal(podiumAddress(input, port), undefined);
      assert.equal(
        addressFromPortRow({ ...row, localAddress: input }, port),
        undefined,
      );
    }
  });

  test("keeps QR and forwarding controls gated on a running host with an Admin Key", () => {
    for (const [running, status, help] of [
      [false, "set", "Start server"],
      [true, "unset", "Set Admin API Key"],
      [true, "locked", "Unlock VS Code"],
    ] as const) {
      const html = podiumSetupHtml(fonts, port, running, status, expected);
      assert.equal(html.match(/<li\b/g)?.length, 4);
      assert.match(html, /aria-current="step">\s*<span>1<\/span>/);
      assert.ok(html.includes(help));
      assert.ok(!html.includes(origin));
      assert.ok(!html.includes("<img"));
      assert.ok(!html.includes(guideCommands.forward));
      assert.ok(!html.includes(guideCommands.copy));
      assert.ok(!html.includes(guideCommands.qr));
    }
  });

  test("keeps descriptions and actions inside the current step only", () => {
    for (const [html, step] of [
      [podiumSetupHtml(fonts, port, true, "unset"), 1],
      [podiumSetupHtml(fonts, port, true, "set"), 2],
      [podiumSetupHtml(fonts, port, true, "set", undefined, "checking"), 3],
      [podiumSetupHtml(fonts, port, true, "set", undefined, "manual"), 3],
      [podiumSetupHtml(fonts, port, true, "set", expected), 4],
    ] as const) {
      const items = html.match(/<li\b[^>]*>[\s\S]*?<\/li>/g)!;
      assert.equal(items.length, 4);
      items.forEach((item, i) => {
        assert.match(item, /<h2>/);
        assert.equal(item.includes('aria-current="step"'), i + 1 === step);
        if (i + 1 !== step) {
          assert.doesNotMatch(item, /<p\b|<a\b|<img\b/);
        }
      });
    }
  });

  test("shows port setup first and allows manual QR generation as a separate step", () => {
    const page = podiumSetupHtml(fonts, port, true, "set");
    const items = page.match(/<li\b[^>]*>[\s\S]*?<\/li>/g)!;
    assert.equal(items.length, 4);
    assert.match(items[1], /Forward port <bdi>33489<\/bdi>/);
    assert.ok(items[1].includes(`command:${guideCommands.forward}`));
    assert.match(
      items[1],
      /id="clipboard-notice"[^>]*>[^<]*reads and may replace your clipboard for up to 10 seconds[\s\S]*aria-describedby="clipboard-notice"[^>]*>Forward a Port/,
    );
    assert.match(items[2], /Get your QR code/);
    assert.match(items[3], /Ready to connect/);
    assert.match(page, /<title>Podium Setup<\/title>/);
    assert.match(page, /Agent Maestro/);
    assert.match(page, /<h1>Podium Anywhere<\/h1>/);
    assert.ok(!page.includes(guideCommands.copyLink));
    assert.doesNotMatch(page, /23333|<img|<script|<figure|<input/);
    assert.deepEqual(
      Array.from(page.matchAll(/href="command:([^"]+)"/g), (match) => match[1]),
      [guideCommands.forward, guideCommands.manual],
    );
    const options = podiumSetupHtml(
      fonts,
      port,
      true,
      "set",
      undefined,
      "manual",
    );
    assert.match(options, /Copy Address and Show QR Code/);
    assert.match(options, /phone icon/);
    assert.match(options, /choose Show Podium QR Code from the menu/);
    assert.match(options, /Paste Forwarded Address/);
    assert.deepEqual(
      Array.from(
        options.matchAll(/href="command:([^"]+)"/g),
        (match) => match[1],
      ),
      [guideCommands.copy, guideCommands.qr, guideCommands.back],
    );
  });

  test("the setup stylesheet uses the fonts from the Podium build", async () => {
    const extension = vscode.extensions.getExtension("Joouis.agent-maestro")!;
    const assets = path.join(extension.extensionPath, "dist/web/assets");
    const css = await readFile(path.join(assets, "setup-fonts.css"), "utf8");
    const urls = Array.from(
      css.matchAll(/url\("\.\/([^"]+\.woff2)"\)/g),
      ([, name]) => name,
    );
    assert.equal(urls.length, 3);
    for (const file of urls) {
      const font = await readFile(path.join(assets, file));
      assert.equal(font.toString("ascii", 0, 4), "wOF2");
    }
  });

  test("loads the shared fonts locally and keeps reload help available without scripts", () => {
    for (const page of [
      podiumSetupHtml(fonts, port, false, "unset"),
      podiumSetupHtml(fonts, port, true, "set"),
      podiumSetupHtml(fonts, port, true, "set", expected),
    ]) {
      assert.ok(page.includes(`href="${fonts.href}"`));
      assert.ok(page.includes(`font-src ${fonts.cspSource}`));
      assert.doesNotMatch(page, /<script|script-src|https?:\/\/fonts\./);
      assert.match(page, /<summary>.*reloading VS Code.*<\/summary>/);
      assert.match(
        page,
        /Stop Forwarding.*Forward port <bdi>33489<\/bdi> again/,
      );
      assert.doesNotMatch(page, /23333/);
    }
  });

  test("embeds the QR locally and displays the destination for verification", () => {
    const html = podiumSetupHtml(fonts, port, true, "set", expected);
    assert.equal(html.match(/<li\b/g)?.length, 4);
    assert.match(html, /aria-current="step">\s*<span>4<\/span>/);
    assert.ok(!html.includes(guideCommands.copy));
    assert.ok(!html.includes(guideCommands.forward));
    assert.ok(html.includes(`command:${guideCommands.qr}`));
    assert.ok(html.includes(`command:${guideCommands.authorizePrivateTunnel}`));
    assert.match(html, /Private.*HTTP/);
    assert.ok(html.includes(`<code>${expected}</code>`));
    assert.match(html, /default-src 'none'; img-src data:/);
    assert.doesNotMatch(html, /<script|src="https?:/);
    const encoded = /src="data:image\/svg\+xml;base64,([^"]+)"/.exec(html)?.[1];
    assert.ok(encoded);
    assert.match(Buffer.from(encoded, "base64").toString("utf8"), /<svg\b/);
  });
});
