import * as dns from "node:dns";
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";

import {
  type NormalizedEndpointUrl,
  PeerSsrfError,
  isBlockedPeerIp,
  normalizeAndValidateEndpointUrl,
} from "./urlSafety";

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export type PeerDnsResolver = (hostname: string) => Promise<ResolvedAddress[]>;

export interface PeerTransportOptions {
  /** Custom DNS resolver for deterministic SSRF/rebinding tests. */
  dnsResolver?: PeerDnsResolver;
  /** Override `process.env` lookup for proxy-env hint tests. */
  env?: NodeJS.ProcessEnv;
}

export class PeerTransportError extends Error {
  readonly code:
    | "timeout"
    | "response_too_large"
    | "aborted"
    | "ssrf_blocked"
    | "network_error";
  /**
   * True when the request was already dispatched onto a live TCP/TLS socket
   * before failing (so a remote mutation's outcome is unknown).
   */
  readonly afterDispatch: boolean;
  readonly causeError?: unknown;

  constructor(
    code: PeerTransportError["code"],
    message: string,
    options?: { afterDispatch?: boolean; cause?: unknown },
  ) {
    super(message);
    this.name = "PeerTransportError";
    this.code = code;
    this.afterDispatch = Boolean(options?.afterDispatch);
    this.causeError = options?.cause;
  }
}

export interface PeerJsonRequestInput {
  baseUrl: string;
  /** Relative route path starting with `/` (already URI-encoded where needed). */
  path: string;
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs: number;
  maxBodyBytes: number;
  signal?: AbortSignal;
}

export interface PeerRawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  bodyText: string;
  target: NormalizedEndpointUrl;
}

export interface ParsedSseFrame {
  event: string;
  id?: string;
  data: string;
}

export interface PeerSseStreamControls {
  pause: () => void;
  resume: () => void;
}

export interface PeerSseRequestInput {
  baseUrl: string;
  path: string;
  headers?: Record<string, string>;
  connectTimeoutMs: number;
  idleTimeoutMs: number;
  maxFrameBytes: number;
  signal?: AbortSignal;
  onOpen?: (
    response: {
      status: number;
      headers: http.IncomingHttpHeaders;
    },
    controls: PeerSseStreamControls,
  ) => void;
  onFrame: (frame: ParsedSseFrame) => void;
}

const defaultDnsResolver: PeerDnsResolver = async (hostname) => {
  const results = await dns.promises.lookup(hostname, {
    all: true,
    verbatim: true,
  });
  return results.map((entry) => ({
    address: entry.address,
    family: entry.family === 6 ? 6 : 4,
  }));
};

function buildSafeLookup(
  resolver: PeerDnsResolver,
): NonNullable<http.RequestOptions["lookup"]> {
  return (hostname, options, callback) => {
    const wantsAll =
      typeof options === "object" && options !== null && options.all === true;
    const bare =
      hostname.startsWith("[") && hostname.endsWith("]")
        ? hostname.slice(1, -1)
        : hostname;

    if (bare.includes("%")) {
      callback(
        new PeerSsrfError("Endpoint hostname contains an IPv6 zone ID"),
        "",
        4,
      );
      return;
    }

    if (net.isIP(bare) !== 0) {
      if (isBlockedPeerIp(bare)) {
        callback(
          new PeerSsrfError("Endpoint IP address is in a blocked range"),
          "",
          4,
        );
        return;
      }
      const family: 4 | 6 = net.isIPv6(bare) ? 6 : 4;
      if (wantsAll) {
        (
          callback as (
            err: NodeJS.ErrnoException | null,
            addresses: dns.LookupAddress[],
          ) => void
        )(null, [{ address: bare, family }]);
      } else {
        callback(null, bare, family);
      }
      return;
    }

    void resolver(bare).then(
      (addresses) => {
        if (!addresses || addresses.length === 0) {
          const err = new Error(`DNS lookup returned no addresses for ${bare}`);
          callback(err, "", 4);
          return;
        }
        // Fail closed if ANY resolved record points into a blocked range
        // (defends against dual-homed DNS rebinding).
        for (const entry of addresses) {
          if (isBlockedPeerIp(entry.address)) {
            callback(
              new PeerSsrfError(
                `Resolved address for endpoint is in a blocked range`,
              ),
              "",
              4,
            );
            return;
          }
        }
        if (wantsAll) {
          (
            callback as (
              err: NodeJS.ErrnoException | null,
              addresses: dns.LookupAddress[],
            ) => void
          )(
            null,
            addresses.map((entry) => ({
              address: entry.address,
              family: entry.family,
            })),
          );
        } else {
          const first = addresses[0]!;
          callback(null, first.address, first.family);
        }
      },
      (err: unknown) => {
        callback(err instanceof Error ? err : new Error(String(err)), "", 4);
      },
    );
  };
}

function buildRequestPath(basePath: string, routePath: string): string {
  const normalizedRoute = routePath.startsWith("/")
    ? routePath
    : `/${routePath}`;
  return `${basePath}${normalizedRoute}`;
}

/**
 * Performs a DNS-pinned, non-redirecting HTTP/HTTPS request with a full-body
 * timeout covering connection, headers, and full response consumption, plus a
 * hard streaming byte cap.
 */
export async function safePeerJsonRequest(
  input: PeerJsonRequestInput,
  transportOptions: PeerTransportOptions = {},
): Promise<PeerRawResponse> {
  const target = normalizeAndValidateEndpointUrl(input.baseUrl);
  const resolver = transportOptions.dnsResolver ?? defaultDnsResolver;
  const method = input.method ?? "GET";
  const serializedBody =
    input.body !== undefined ? JSON.stringify(input.body) : undefined;
  const bodyBuffer =
    serializedBody !== undefined
      ? Buffer.from(serializedBody, "utf8")
      : undefined;

  const headers: Record<string, string> = {
    Accept: "application/json",
    ...(input.headers ?? {}),
  };
  if (bodyBuffer !== undefined) {
    headers["Content-Type"] = "application/json";
    headers["Content-Length"] = String(bodyBuffer.byteLength);
  }

  return await new Promise<PeerRawResponse>((resolve, reject) => {
    let settled = false;
    let transportReady = false;
    let finished = false;
    let dispatched = false;
    let req: http.ClientRequest | undefined;
    let timer: NodeJS.Timeout | undefined;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      input.signal?.removeEventListener("abort", onAbort);
    };

    const fail = (err: PeerTransportError) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      if (req && !req.destroyed) {
        req.destroy();
      }
      reject(err);
    };

    const succeed = (res: PeerRawResponse) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(res);
    };

    const onAbort = () => {
      fail(
        new PeerTransportError("aborted", "Peer request was aborted", {
          afterDispatch: dispatched,
        }),
      );
    };

    if (input.signal?.aborted) {
      fail(
        new PeerTransportError("aborted", "Peer request was aborted", {
          afterDispatch: false,
        }),
      );
      return;
    }

    input.signal?.addEventListener("abort", onAbort, { once: true });

    timer = setTimeout(() => {
      fail(
        new PeerTransportError(
          "timeout",
          `Peer request timed out after ${input.timeoutMs}ms`,
          { afterDispatch: dispatched },
        ),
      );
    }, input.timeoutMs);
    timer.unref?.();

    const requestFn =
      target.protocol === "https:" ? https.request : http.request;

    const reqOptions: https.RequestOptions = {
      protocol: target.protocol,
      hostname: target.bareHostname,
      port: target.port,
      path: buildRequestPath(target.basePath, input.path),
      method,
      headers,
      agent: false,
      lookup: buildSafeLookup(resolver),
      ...(target.protocol === "https:"
        ? {
            servername:
              net.isIP(target.bareHostname) === 0
                ? target.bareHostname
                : undefined,
          }
        : {}),
    };

    try {
      req = requestFn(reqOptions, (res) => {
        dispatched = true;
        const chunks: Buffer[] = [];
        let totalBytes = 0;

        res.on("data", (chunk: Buffer | string) => {
          const buf =
            typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
          totalBytes += buf.byteLength;
          if (totalBytes > input.maxBodyBytes) {
            // fail settles before destroying the request. Destroying the response
            // first can synchronously misreport this as a network abort.
            fail(
              new PeerTransportError(
                "response_too_large",
                `Peer response exceeded ${input.maxBodyBytes} byte limit`,
                { afterDispatch: true },
              ),
            );
            return;
          }
          chunks.push(buf);
        });

        res.on("aborted", () => {
          fail(
            new PeerTransportError(
              "network_error",
              "Peer closed connection before completing response",
              { afterDispatch: true },
            ),
          );
        });

        res.on("error", (err) => {
          fail(
            new PeerTransportError(
              "network_error",
              err.message || "Peer response stream error",
              { afterDispatch: true, cause: err },
            ),
          );
        });

        res.on("end", () => {
          if (settled) {
            return;
          }
          if (!res.complete) {
            fail(
              new PeerTransportError(
                "network_error",
                "Peer connection terminated mid-response",
                { afterDispatch: true },
              ),
            );
            return;
          }
          succeed({
            status: res.statusCode ?? 0,
            headers: res.headers,
            bodyText: Buffer.concat(chunks, totalBytes).toString("utf8"),
            target,
          });
        });
      });
    } catch (err) {
      fail(
        err instanceof PeerSsrfError
          ? new PeerTransportError("ssrf_blocked", err.message, {
              afterDispatch: false,
              cause: err,
            })
          : new PeerTransportError(
              "network_error",
              err instanceof Error ? err.message : String(err),
              { afterDispatch: false, cause: err },
            ),
      );
      return;
    }

    req.on("socket", (socket) => {
      // For HTTPS, only treat the transport as ready after TLS handshake & cert
      // verification (`secureConnect`), not raw TCP `connect`, so TLS cert errors
      // are never misclassified as post-dispatch unknown outcomes.
      const readyEvent =
        target.protocol === "https:" ? "secureConnect" : "connect";
      socket.once(readyEvent, () => {
        transportReady = true;
        if (finished) {
          dispatched = true;
        }
      });
    });

    req.on("finish", () => {
      finished = true;
      if (transportReady) {
        dispatched = true;
      }
    });

    req.on("error", (err) => {
      if (err instanceof PeerSsrfError) {
        fail(
          new PeerTransportError("ssrf_blocked", err.message, {
            afterDispatch: false,
            cause: err,
          }),
        );
        return;
      }
      fail(
        new PeerTransportError(
          "network_error",
          err.message || "Peer network error",
          { afterDispatch: dispatched, cause: err },
        ),
      );
    });

    if (bodyBuffer !== undefined) {
      req.end(bodyBuffer);
    } else {
      req.end();
    }
  });
}

export class PeerSseStatusError extends Error {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly bodyText: string;

  constructor(
    status: number,
    headers: http.IncomingHttpHeaders,
    bodyText: string,
  ) {
    super(`Peer SSE stream rejected with HTTP ${status}`);
    this.name = "PeerSseStatusError";
    this.status = status;
    this.headers = headers;
    this.bodyText = bodyText;
  }
}

/**
 * Opens a DNS-pinned SSE stream with separate connect/header deadline and
 * heartbeat-reset idle timeout, strict per-frame byte limit, and standard SSE
 * frame parsing. Resolves cleanly only on abort; throws `PeerSseStatusError` on
 * non-200 HTTP responses and `PeerTransportError` on transport/idle failures.
 */
export async function safePeerSseRequest(
  input: PeerSseRequestInput,
  transportOptions: PeerTransportOptions = {},
): Promise<void> {
  const target = normalizeAndValidateEndpointUrl(input.baseUrl);
  const resolver = transportOptions.dnsResolver ?? defaultDnsResolver;

  const headers: Record<string, string> = {
    Accept: "text/event-stream",
    "Cache-Control": "no-cache",
    ...(input.headers ?? {}),
  };

  return await new Promise<void>((resolve, reject) => {
    let settled = false;
    let req: http.ClientRequest | undefined;
    let res: http.IncomingMessage | undefined;
    let connectTimer: NodeJS.Timeout | undefined;
    let errorBodyTimer: NodeJS.Timeout | undefined;
    let idleTimer: NodeJS.Timeout | undefined;
    let pausedByConsumer = false;

    const cleanup = () => {
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = undefined;
      }
      if (errorBodyTimer) {
        clearTimeout(errorBodyTimer);
        errorBodyTimer = undefined;
      }
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
      input.signal?.removeEventListener("abort", onAbort);
    };

    const finishResolve = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      res?.destroy();
      req?.destroy();
      resolve();
    };

    const fail = (err: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      res?.destroy();
      req?.destroy();
      reject(err);
    };

    const clearIdleTimer = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
    };

    const resetIdleTimer = () => {
      clearIdleTimer();
      if (pausedByConsumer || input.idleTimeoutMs <= 0) {
        return;
      }
      idleTimer = setTimeout(() => {
        fail(
          new PeerTransportError(
            "timeout",
            `Peer SSE stream idle for ${input.idleTimeoutMs}ms`,
            { afterDispatch: true },
          ),
        );
      }, input.idleTimeoutMs);
      idleTimer.unref?.();
    };

    const onAbort = () => {
      finishResolve();
    };

    if (input.signal?.aborted) {
      finishResolve();
      return;
    }

    input.signal?.addEventListener("abort", onAbort, { once: true });

    connectTimer = setTimeout(() => {
      fail(
        new PeerTransportError(
          "timeout",
          `Peer SSE connect timed out after ${input.connectTimeoutMs}ms`,
          { afterDispatch: false },
        ),
      );
    }, input.connectTimeoutMs);
    connectTimer.unref?.();

    const requestFn =
      target.protocol === "https:" ? https.request : http.request;

    const reqOptions: https.RequestOptions = {
      protocol: target.protocol,
      hostname: target.bareHostname,
      port: target.port,
      path: buildRequestPath(target.basePath, input.path),
      method: "GET",
      headers,
      agent: false,
      lookup: buildSafeLookup(resolver),
      ...(target.protocol === "https:"
        ? {
            servername:
              net.isIP(target.bareHostname) === 0
                ? target.bareHostname
                : undefined,
          }
        : {}),
    };

    try {
      req = requestFn(reqOptions, (incoming) => {
        res = incoming;
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = undefined;
        }

        const status = incoming.statusCode ?? 0;
        const contentType = String(incoming.headers["content-type"] ?? "")
          .toLowerCase()
          .trim();

        if (status !== 200 || !contentType.startsWith("text/event-stream")) {
          const errChunks: Buffer[] = [];
          let errBytes = 0;
          const maxErrBytes = 32 * 1024;
          const finishErrorBody = () => {
            fail(
              new PeerSseStatusError(
                status,
                incoming.headers,
                Buffer.concat(errChunks, errBytes).toString("utf8"),
              ),
            );
          };
          const errDeadlineMs = Math.min(
            5_000,
            Math.max(500, input.connectTimeoutMs),
          );
          errorBodyTimer = setTimeout(() => {
            finishErrorBody();
          }, errDeadlineMs);
          errorBodyTimer.unref?.();

          incoming.on("data", (chunk: Buffer | string) => {
            if (settled) {
              return;
            }
            const buf =
              typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
            const remaining = maxErrBytes - errBytes;
            if (remaining > 0) {
              const slice = buf.subarray(0, remaining);
              errChunks.push(slice);
              errBytes += slice.byteLength;
            }
            if (errBytes >= maxErrBytes) {
              // Destroy immediately once byte cap is reached so a tarpit error
              // body can never hold the stream slot open indefinitely.
              finishErrorBody();
            }
          });
          incoming.on("end", () => {
            finishErrorBody();
          });
          incoming.on("aborted", () => {
            finishErrorBody();
          });
          incoming.on("error", (err) => {
            fail(
              new PeerTransportError(
                "network_error",
                err.message || "Peer SSE error response failed",
                { afterDispatch: true, cause: err },
              ),
            );
          });
          return;
        }

        let remainder = "";
        let remainderBytes = 0;
        let eventName = "message";
        let eventId: string | undefined;
        let dataLines: string[] = [];
        let frameBytes = 0;
        let drainingRemainder = false;
        let resumeScheduled = false;
        let streamEndedWhilePaused = false;

        const dispatchEvent = () => {
          if (dataLines.length === 0) {
            eventName = "message";
            eventId = undefined;
            frameBytes = 0;
            return;
          }
          const frame: ParsedSseFrame = {
            event: eventName || "message",
            ...(eventId !== undefined ? { id: eventId } : {}),
            data: dataLines.join("\n"),
          };
          eventName = "message";
          eventId = undefined;
          dataLines = [];
          frameBytes = 0;
          try {
            input.onFrame(frame);
          } catch (err) {
            fail(err instanceof Error ? err : new Error(String(err)));
          }
        };

        const processLine = (rawLine: string) => {
          const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
          if (line === "") {
            dispatchEvent();
            return;
          }
          if (line.startsWith(":")) {
            // Comment / keep-alive heartbeat — idle timer already reset on chunk.
            return;
          }
          frameBytes += Buffer.byteLength(line, "utf8") + 1;
          if (frameBytes > input.maxFrameBytes) {
            fail(
              new PeerTransportError(
                "response_too_large",
                `Peer SSE frame exceeded ${input.maxFrameBytes} byte limit`,
                { afterDispatch: true },
              ),
            );
            return;
          }

          const colonIdx = line.indexOf(":");
          const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
          let value = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
          if (value.startsWith(" ")) {
            value = value.slice(1);
          }

          if (field === "event") {
            eventName = value || "message";
          } else if (field === "data") {
            dataLines.push(value);
          } else if (field === "id") {
            if (!value.includes("\0")) {
              eventId = value;
            }
          }
        };

        const drainBufferedLines = () => {
          if (drainingRemainder || settled || pausedByConsumer) {
            return;
          }
          drainingRemainder = true;
          try {
            let newlineIdx = remainder.indexOf("\n");
            while (newlineIdx !== -1 && !settled && !pausedByConsumer) {
              const line = remainder.slice(0, newlineIdx);
              remainder = remainder.slice(newlineIdx + 1);
              remainderBytes = Math.max(
                0,
                remainderBytes - (Buffer.byteLength(line, "utf8") + 1),
              );
              processLine(line);
              newlineIdx = remainder.indexOf("\n");
            }
          } finally {
            drainingRemainder = false;
          }
          if (!settled && !pausedByConsumer && streamEndedWhilePaused) {
            fail(
              new PeerTransportError(
                "network_error",
                "Peer SSE stream ended unexpectedly",
                { afterDispatch: true },
              ),
            );
          }
        };

        const controls: PeerSseStreamControls = {
          pause: () => {
            if (settled || pausedByConsumer) {
              return;
            }
            pausedByConsumer = true;
            clearIdleTimer();
            incoming.pause();
          },
          resume: () => {
            if (settled || !pausedByConsumer) {
              return;
            }
            pausedByConsumer = false;
            resetIdleTimer();
            if (resumeScheduled) {
              return;
            }
            resumeScheduled = true;
            queueMicrotask(() => {
              resumeScheduled = false;
              if (settled || pausedByConsumer) {
                return;
              }
              drainBufferedLines();
              if (!settled && !pausedByConsumer) {
                incoming.resume();
              }
            });
          },
        };

        try {
          input.onOpen?.({ status, headers: incoming.headers }, controls);
        } catch (err) {
          fail(err instanceof Error ? err : new Error(String(err)));
          return;
        }

        resetIdleTimer();

        incoming.setEncoding("utf8");
        incoming.on("data", (chunk: string) => {
          if (settled) {
            return;
          }
          resetIdleTimer();
          const chunkBytes = Buffer.byteLength(chunk, "utf8");
          if (remainderBytes + chunkBytes > input.maxFrameBytes + 64 * 1024) {
            fail(
              new PeerTransportError(
                "response_too_large",
                `Peer SSE line exceeded ${input.maxFrameBytes} byte limit`,
                { afterDispatch: true },
              ),
            );
            return;
          }
          remainder += chunk;
          remainderBytes += chunkBytes;
          drainBufferedLines();
        });

        incoming.on("end", () => {
          if (settled) {
            return;
          }
          if (pausedByConsumer && remainder.includes("\n")) {
            streamEndedWhilePaused = true;
            return;
          }
          fail(
            new PeerTransportError(
              "network_error",
              "Peer SSE stream ended unexpectedly",
              { afterDispatch: true },
            ),
          );
        });

        incoming.on("aborted", () => {
          if (settled) {
            return;
          }
          fail(
            new PeerTransportError("network_error", "Peer SSE stream aborted", {
              afterDispatch: true,
            }),
          );
        });

        incoming.on("error", (err) => {
          if (settled) {
            return;
          }
          fail(
            new PeerTransportError(
              "network_error",
              err.message || "Peer SSE stream error",
              { afterDispatch: true, cause: err },
            ),
          );
        });
      });
    } catch (err) {
      fail(
        err instanceof PeerSsrfError
          ? new PeerTransportError("ssrf_blocked", err.message, {
              afterDispatch: false,
              cause: err,
            })
          : new PeerTransportError(
              "network_error",
              err instanceof Error ? err.message : String(err),
              { afterDispatch: false, cause: err },
            ),
      );
      return;
    }

    req.on("error", (err) => {
      if (err instanceof PeerSsrfError) {
        fail(
          new PeerTransportError("ssrf_blocked", err.message, {
            afterDispatch: false,
            cause: err,
          }),
        );
        return;
      }
      fail(
        new PeerTransportError(
          "network_error",
          err.message || "Peer SSE connection failed",
          { afterDispatch: false, cause: err },
        ),
      );
    });

    req.end();
  });
}
