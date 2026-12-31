#!/usr/bin/env node
/**
 * Dev/E2E standalone Agent Maestro peer harness.
 *
 * Installs a minimal runtime stub for the `"vscode"` module before requiring
 * the compiled `out/server/ProxyServer.js` (built via `pnpm run build-tests`),
 * then boots a real isolated `ProxyServer` on the requested port with an
 * in-memory `ExtensionContext`, distinct `nodeId`, explicit Admin API Key,
 * isolated `CODEX_HOME`, and open workspace folders.
 *
 * Excluded from production VSIX via `.vscodeignore` (0 bytes in VSIX).
 */

const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

function parseArgs(argv) {
  const args = {
    host: "127.0.0.1",
    port: 33334,
    adminKey: "",
    codexHome: "",
    claudeHome: "",
    copilotHome: "",
    agyHome: "",
    queueHome: "",
    workspace: "",
    hostname: "e2e-remote-peer",
    nodeId: randomUUID(),
    allowOutside: false,
    allowLoopbackPush: false,
    multiEndpoint: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const next = argv[i + 1];
    switch (flag) {
      case "--host":
        args.host = String(next ?? "127.0.0.1");
        i++;
        break;
      case "--port":
        args.port = Number(next);
        i++;
        break;
      case "--admin-key":
        args.adminKey = String(next ?? "");
        i++;
        break;
      case "--codex-home":
        args.codexHome = String(next ?? "");
        i++;
        break;
      case "--claude-home":
        args.claudeHome = String(next ?? "");
        i++;
        break;
      case "--copilot-home":
        args.copilotHome = String(next ?? "");
        i++;
        break;
      case "--agy-home":
        args.agyHome = String(next ?? "");
        i++;
        break;
      case "--queue-home":
        args.queueHome = String(next ?? "");
        i++;
        break;
      case "--workspace":
        args.workspace = String(next ?? "");
        i++;
        break;
      case "--hostname":
        args.hostname = String(next ?? "");
        i++;
        break;
      case "--node-id":
        args.nodeId = String(next ?? "");
        i++;
        break;
      case "--allow-outside":
        args.allowOutside = true;
        break;
      case "--allow-loopback-push":
        args.allowLoopbackPush = true;
        break;
      case "--multi-endpoint":
        args.multiEndpoint = true;
        break;
      default:
        break;
    }
  }
  return args;
}

const config = parseArgs(process.argv.slice(2));
const repoRoot = path.resolve(__dirname, "..");
const outProxyServerPath = path.join(
  repoRoot,
  "out",
  "server",
  "ProxyServer.js",
);

if (!fs.existsSync(outProxyServerPath)) {
  process.stderr.write(
    `Missing ${outProxyServerPath}. Run "pnpm run build-tests" first.\n`,
  );
  process.exit(1);
}

const workspaceFolders = config.workspace
  ? [
      {
        name: path.basename(config.workspace) || "remote-workspace",
        uri: { scheme: "file", fsPath: path.resolve(config.workspace) },
      },
    ]
  : [];

const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), "am-peer-empty-"));
const codexHome = config.codexHome || path.join(emptyHome, "codex");
const claudeHome = config.claudeHome || path.join(emptyHome, "claude");
const copilotHome = config.copilotHome || path.join(emptyHome, "copilot");
const agyHome = config.agyHome || path.join(emptyHome, "agy");
const queueHome = config.queueHome || path.join(emptyHome, "queue-home");
for (const dir of [codexHome, claudeHome, copilotHome, agyHome, queueHome]) {
  fs.mkdirSync(dir, { recursive: true });
}

const configValues = {
  proxyServerPort: config.port,
  allowOutsideWorkspaceAccess: config.allowOutside,
  fallbackModelId: "",
  proxyServerCorsOrigins: [],
  codexHome,
  claudeHome,
  copilotHome,
  agyHome,
};

const vscodeStub = {
  // The standalone peer has no VS Code views listening for Podium status changes.
  EventEmitter: class {
    event = () => ({ dispose() {} });
    fire() {}
  },
  window: {
    createOutputChannel: () => ({
      info: () => {},
      warn: () => {},
      error: () => {},
      debug: () => {},
      trace: () => {},
      clear: () => {},
      dispose: () => {},
      show: () => {},
      hide: () => {},
    }),
    showWarningMessage: () => Promise.resolve(undefined),
    showInformationMessage: () => Promise.resolve(undefined),
    showErrorMessage: () => Promise.resolve(undefined),
  },
  workspace: {
    isTrusted: true,
    workspaceFolders,
    getConfiguration: () => ({
      get: (key, defaultValue) =>
        key in configValues ? configValues[key] : defaultValue,
    }),
  },
  Uri: {
    file: (fsPath) => ({ scheme: "file", fsPath }),
  },
  lm: {
    selectChatModels: async () => [],
  },
  ExtensionMode: {
    Production: 1,
    Development: 2,
    Test: 3,
  },
  version: "1.142.0-harness",
};

const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === "vscode") {
    return vscodeStub;
  }
  return originalLoad.call(this, request, parent, isMain);
};

const { ProxyServer } = require(outProxyServerPath);
const pkgJson = JSON.parse(
  fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"),
);

const globalStore = new Map([["agent-maestro.podiumNodeId", config.nodeId]]);
const secretStore = new Map();
const secretListeners = new Set();

const fakeContext = {
  extensionPath: repoRoot,
  globalStorageUri: { fsPath: path.join(emptyHome, "storage") },
  extension: { packageJSON: { version: pkgJson.version || "0.0.0" } },
  subscriptions: [],
  globalState: {
    get: (key, defaultValue) =>
      globalStore.has(key) ? globalStore.get(key) : defaultValue,
    update: async (key, value) => {
      globalStore.set(key, value);
    },
    keys: () => Array.from(globalStore.keys()),
  },
  secrets: {
    get: async (key) => secretStore.get(key),
    store: async (key, value) => {
      secretStore.set(key, value);
      for (const listener of secretListeners) {
        listener({ key });
      }
    },
    delete: async (key) => {
      secretStore.delete(key);
      for (const listener of secretListeners) {
        listener({ key });
      }
    },
    onDidChange: (listener) => {
      secretListeners.add(listener);
      return { dispose: () => secretListeners.delete(listener) };
    },
  },
};

const server = new ProxyServer(config.port, fakeContext, {
  hostname: config.host,
  getCodexHome: () => codexHome,
  getClaudeHome: () => claudeHome,
  getCopilotHome: () => copilotHome,
  getAgyHome: () => agyHome,
  queueHome,
  getMultiEndpoint: () => config.multiEndpoint,
  getWorkspaceFolders: () =>
    workspaceFolders.map((w) => ({ name: w.name, path: w.uri.fsPath })),
  getAllowOutsideWorkspaceAccess: () => config.allowOutside,
  endpointManagerOptions: {
    hostname: config.hostname,
    version: pkgJson.version || "0.0.0",
    upstreamIdleGraceMs: 0,
    probeErrorFloorMs: 0,
  },
  notificationManagerOptions: {
    storageDir: path.join(emptyHome, "storage"),
    transportOptions: {
      allowLoopbackForTesting: config.allowLoopbackPush,
    },
  },
});

if (config.adminKey) {
  server.setAdminApiKey(config.adminKey);
}

let shuttingDown = false;
async function shutdown(exitCode = 0) {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  try {
    await server.stop();
  } catch {
    // Ignore shutdown errors.
  }
  try {
    fs.rmSync(emptyHome, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors.
  }
  process.exit(exitCode);
}

process.on("SIGINT", () => void shutdown(0));
process.on("SIGTERM", () => void shutdown(0));

(async () => {
  const result = await server.start();
  if (!result.started) {
    process.stderr.write(`Peer harness failed to start: ${result.reason}\n`);
    await shutdown(1);
    return;
  }
  const node = server.getEndpointManager().getLocalNodeInfo();
  process.stdout.write(
    `${JSON.stringify({ ready: true, host: config.host, port: config.port, url: `http://${config.host}:${config.port}`, node })}\n`,
  );
})().catch((err) => {
  process.stderr.write(`Peer harness error: ${err?.stack || String(err)}\n`);
  void shutdown(1);
});
