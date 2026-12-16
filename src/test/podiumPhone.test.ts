import * as assert from "node:assert/strict";
import * as vscode from "vscode";

import {
  addressFromPortRow,
  registerPodiumPhoneCommands,
} from "../commands/podiumPhoneCommands";
import {
  guideCommands,
  phoneGuideHtml,
  podiumAddress,
} from "../commands/podiumPhoneGuide";
import { registerProxyCommands } from "../commands/proxyCommands";
import { ProxyServer } from "../server/ProxyServer";
import { ADMIN_API_KEY_SECRET_KEY } from "../utils/constant";

suite("Podium phone setup", () => {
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
      assert.deepEqual(offers, [["Set up phone"]]);
      assert.deepEqual(opened, []);
      answer();
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.deepEqual(opened, []);
      await start();
      answer("Set up phone");
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.deepEqual(opened, [guideCommands.open]);
    } finally {
      vscode.commands.registerCommand = register;
      vscode.commands.executeCommand = execute;
      vscode.window.showInformationMessage = info;
    }
  });

  test("reflects the running server and applied Admin status while the guide stays visible", async () => {
    const commands = new Map<string, (...args: unknown[]) => Promise<void>>();
    const closed = new vscode.EventEmitter<void>();
    const webview = { html: "" };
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
    const proxy = new ProxyServer(0, context, { hostname: "127.0.0.1" });
    const register = vscode.commands.registerCommand;
    const createPanel = vscode.window.createWebviewPanel;
    const warn = vscode.window.showWarningMessage;
    try {
      vscode.commands.registerCommand = (id, handler) => {
        commands.set(id, handler);
        return new vscode.Disposable(() => commands.delete(id));
      };
      vscode.window.showWarningMessage = async () => undefined;
      vscode.window.createWebviewPanel = () =>
        ({
          webview,
          reveal() {},
          onDidChangeViewState() {},
          onDidDispose: closed.event,
          dispose: () => closed.fire(),
        }) as unknown as vscode.WebviewPanel;
      registerPodiumPhoneCommands(proxy, context);
      const open = commands.get(guideCommands.open)!;
      await open();
      assert.match(webview.html, /Start server/);
      await proxy.refreshApiKey("admin");
      await proxy.start();
      assert.match(webview.html, /Unlock VS Code/);
      locked = false;
      await open();
      assert.match(webview.html, /Forward a Port/);
      await commands.get(guideCommands.qr)!({
        remotePort: 0,
        localAddress: "https://sample-0.usw2.devtunnels.ms/",
      });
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
      assert.match(webview.html, /Forward a Port/);
      assert.doesNotMatch(webview.html, /<img/);
      closed.fire();
      const closedHtml = webview.html;
      await proxy.stop();
      assert.equal(webview.html, closedHtml);
    } finally {
      vscode.window.createWebviewPanel = createPanel;
      vscode.window.showWarningMessage = warn;
      vscode.commands.registerCommand = register;
      for (const sub of context.subscriptions) {
        sub.dispose();
      }
      closed.dispose();
      if (proxy.getStatus().isRunning) {
        await proxy.stop();
      }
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
      const html = phoneGuideHtml(port, running, status, expected);
      assert.ok(html.includes(help));
      assert.ok(!html.includes(origin));
      assert.ok(!html.includes("<img"));
      assert.ok(!html.includes(guideCommands.forward));
    }
    const prompt = phoneGuideHtml(port, true, "set");
    assert.ok(prompt.includes(`command:${guideCommands.forward}`));
    assert.ok(prompt.includes(`command:${guideCommands.qr}`));
    assert.match(prompt, /Forward port 33489/);
    assert.doesNotMatch(prompt, /<img/);
  });

  test("embeds the QR locally and displays the destination for verification", () => {
    const html = phoneGuideHtml(port, true, "set", expected);
    assert.match(html, /Private.*HTTP/);
    assert.ok(html.includes(`<code>${expected}</code>`));
    assert.match(html, /default-src 'none'; img-src data:/);
    assert.doesNotMatch(html, /<script|src="https?:/);
    const encoded = /src="data:image\/svg\+xml;base64,([^"]+)"/.exec(html)?.[1];
    assert.ok(encoded);
    assert.match(Buffer.from(encoded, "base64").toString("utf8"), /<svg\b/);
  });
});
