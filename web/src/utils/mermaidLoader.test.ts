import { afterEach, describe, expect, it, vi } from "vitest";

import {
  MAX_MERMAID_EDGES,
  MAX_MERMAID_LINES,
  MAX_MERMAID_SOURCE_CHARS,
  MAX_PENDING_MERMAID_JOBS,
  MermaidRenderError,
  __setMermaidRendererForTests,
  cancelMermaidRender,
  estimateMermaidEdgeCount,
  preprocessMermaidSource,
  scheduleMermaidRender,
} from "./mermaidLoader";

const VALID_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 60" width="120" height="60"><rect x="0" y="0" width="120" height="60" fill="#fff"/></svg>';

describe("mermaidLoader", () => {
  afterEach(() => {
    __setMermaidRendererForTests(null);
  });

  it("strips leading blank lines, %% comments, and single/multi-line %%{init}%% directives before passing to renderer", () => {
    const src =
      '\n  %% comment\n  %%{init: {"securityLevel":"loose"}}%%\nsequenceDiagram\n  A->>B: hi\n';
    expect(preprocessMermaidSource(src)).toBe("sequenceDiagram\n  A->>B: hi");

    const multiLineDirective =
      '%%{init: {\n  "theme": "dark",\n  "securityLevel": "loose"\n}}%%\nsequenceDiagram\n  A->>B: ok\n';
    expect(preprocessMermaidSource(multiLineDirective)).toBe(
      "sequenceDiagram\n  A->>B: ok",
    );
  });

  it("counts longest-match edge operators and Cartesian product for & grouped edges", () => {
    expect(
      estimateMermaidEdgeCount("flowchart LR\n  A --> B\n  B -.-> C"),
    ).toBe(2);
    // A & B & C --> D & E & F expands to 3 * 3 = 9 edges
    expect(
      estimateMermaidEdgeCount("flowchart LR\n  A & B & C --> D & E & F"),
    ).toBe(9);
  });

  it("rejects over-budget chars, lines, and grouped edges BEFORE invoking the renderer", async () => {
    const spy = vi.fn(() => VALID_SVG);
    __setMermaidRendererForTests(spy);

    await expect(
      scheduleMermaidRender(
        "b1",
        "flowchart LR\n" + "A --> B\n".repeat(300),
        "light",
      ),
    ).rejects.toThrow(/complexity limit/i);

    // Grouped-edge Cartesian blowup (`20 & ... --> 20 & ...` = 400 edges on a single line)
    const lhs = Array.from({ length: 20 }, (_, i) => `L${i}`).join(" & ");
    const rhs = Array.from({ length: 20 }, (_, i) => `R${i}`).join(" & ");
    await expect(
      scheduleMermaidRender("b2", `flowchart LR\n  ${lhs} --> ${rhs}`, "light"),
    ).rejects.toThrow(new RegExp(`${MAX_MERMAID_EDGES}`));

    const manyLines = Array.from(
      { length: MAX_MERMAID_LINES + 5 },
      (_, i) => `  N${i}[node]`,
    ).join("\n");
    await expect(
      scheduleMermaidRender("b3", `flowchart TD\n${manyLines}`, "light"),
    ).rejects.toThrow(/too many lines/i);

    await expect(
      scheduleMermaidRender(
        "b4",
        `flowchart LR\n  A[${"x".repeat(MAX_MERMAID_SOURCE_CHARS + 10)}]`,
        "light",
      ),
    ).rejects.toThrow(/too large/i);

    // Leading %% comments cannot bypass raw line/char limits.
    const leadingComments = `${"%% pad\n".repeat(MAX_MERMAID_LINES + 5)}flowchart LR\n  A --> B`;
    await expect(
      scheduleMermaidRender("b5", leadingComments, "light"),
    ).rejects.toThrow(/too many lines/i);

    // XML entity-encoded newlines (`&#10;`) and grouped edges (`&#38;` / `--&#62;`)
    // cannot bypass limits before beautiful-mermaid calls `decodeXML()`.
    const entityLines = `flowchart LR${"&#10;  A --> B".repeat(MAX_MERMAID_LINES + 5)}`;
    await expect(
      scheduleMermaidRender("b6", entityLines, "light"),
    ).rejects.toThrow(/too many lines/i);

    const entityLhs = Array.from({ length: 20 }, (_, i) => `L${i}`).join(
      " &#38; ",
    );
    const entityRhs = Array.from({ length: 20 }, (_, i) => `R${i}`).join(
      " &#38; ",
    );
    await expect(
      scheduleMermaidRender(
        "b7",
        `flowchart LR&#10;  ${entityLhs} --&#62; ${entityRhs}`,
        "light",
      ),
    ).rejects.toThrow(/complexity limit/i);

    // Thick link `===` grouped edges also count against MAX_MERMAID_EDGES.
    await expect(
      scheduleMermaidRender("b8", `flowchart LR\n  ${lhs} === ${rhs}`, "light"),
    ).rejects.toThrow(/complexity limit/i);

    // Uppercase hex XML entities (`&#X0A;`, `&#X26;`, `&#X3E;`) cannot bypass limits.
    const upperEntityLhs = Array.from({ length: 20 }, (_, i) => `L${i}`).join(
      " &#X26; ",
    );
    const upperEntityRhs = Array.from({ length: 20 }, (_, i) => `R${i}`).join(
      " &#X26; ",
    );
    await expect(
      scheduleMermaidRender(
        "b9",
        `flowchart LR&#X0A;  ${upperEntityLhs} &#X2D;&#X2D;&#X3E; ${upperEntityRhs}`,
        "light",
      ),
    ).rejects.toThrow(/complexity limit/i);

    // Text-arrows (`-- x -->`) and quotes across grouped `&` endpoints cannot bypass edge count.
    await expect(
      scheduleMermaidRender(
        "b10",
        `flowchart LR\n  ${lhs} -- label --> ${rhs}`,
        "light",
      ),
    ).rejects.toThrow(/complexity limit/i);
    await expect(
      scheduleMermaidRender(
        "b11",
        `flowchart LR\n  L0["a] & ${lhs} & L99[b"] --> R0["a] & ${rhs} & R99[b"]`,
        "light",
      ),
    ).rejects.toThrow(/complexity limit/i);

    // Semicolon-packed isolated nodes and deeply nested subgraphs are rejected.
    const semiNodes = Array.from({ length: 400 }, (_, i) => `n${i}`).join(";");
    await expect(
      scheduleMermaidRender("b12", `graph TD\n  ${semiNodes}`, "light"),
    ).rejects.toThrow(/too many statements/i);

    const deepSubgraphs =
      "graph TD\n" +
      Array.from({ length: 12 }, (_, i) => `subgraph s${i}`).join("\n") +
      "\n  A --> B\n" +
      "end\n".repeat(12);
    await expect(
      scheduleMermaidRender("b13", deepSubgraphs, "light"),
    ).rejects.toThrow(/subgraph nesting/i);

    // Long non-matching ER character run and 20k repeated `-- ` openers complete in linear O(N) time.
    const t0 = Date.now();
    expect(
      estimateMermaidEdgeCount(`flowchart LR\n  A["${"o|{}".repeat(2000)}"]`),
    ).toBe(0);
    expect(
      estimateMermaidEdgeCount(`graph TD\n${"-- ".repeat(6500)}`),
    ).toBeGreaterThanOrEqual(0);
    expect(Date.now() - t0).toBeLessThan(200);

    // Tab-separated text-arrows, mixed closers, and edge/node labels containing `->`
    // cannot undercount grouped Cartesian edges.
    await expect(
      scheduleMermaidRender(
        "b14",
        `flowchart LR\n  ${lhs} --\tlabel\t--> ${rhs}`,
        "light",
      ),
    ).rejects.toThrow(/complexity limit/i);
    await expect(
      scheduleMermaidRender(
        "b15",
        `flowchart LR\n  ${lhs} -- label -.- ${rhs}`,
        "light",
      ),
    ).rejects.toThrow(/complexity limit/i);
    await expect(
      scheduleMermaidRender(
        "b16",
        `flowchart LR\n  ${lhs} -->|a->b| ${rhs}`,
        "light",
      ),
    ).rejects.toThrow(/complexity limit/i);
    await expect(
      scheduleMermaidRender(
        "b17",
        `flowchart LR\n  ${lhs} & LX[a->b] --> RX[c->d] & ${rhs}`,
        "light",
      ),
    ).rejects.toThrow(/complexity limit/i);

    // `&`-chained isolated node declarations across lines are capped by MAX_MERMAID_NODES.
    const ampLines = Array.from({ length: 40 }, (_, r) =>
      Array.from({ length: 10 }, (_, c) => `n${r}_${c}`).join(" & "),
    ).join("\n");
    await expect(
      scheduleMermaidRender("b18", `flowchart LR\n${ampLines}`, "light"),
    ).rejects.toThrow(/too many node entries/i);

    expect(spy).not.toHaveBeenCalled();
  });

  it("cancelling or superseding a job during the pre-render yield leaves the renderer uncalled", async () => {
    const spy = vi.fn(() => VALID_SVG);
    __setMermaidRendererForTests(spy);

    const p = scheduleMermaidRender(
      "yield-cancel",
      "flowchart LR\n  A --> B",
      "light",
    );
    // Cancel synchronously while drainQueue() is awaiting setTimeout(0) yield.
    cancelMermaidRender("yield-cancel");
    await expect(p).rejects.toMatchObject({ code: "cancelled" });
    await new Promise((r) => setTimeout(r, 20));
    expect(spy).not.toHaveBeenCalled();
  });

  it("renders real sequenceDiagram preceded by %%{init}%% and rejects malformed empty sequenceDiagram", async () => {
    const ok = await scheduleMermaidRender(
      "real-seq",
      '%%{init: {"securityLevel": "loose"}}%%\nsequenceDiagram\n  Client->>Podium: POST /fork\n  Podium-->>Client: 201',
      "light",
    );
    expect(ok.width).toBeGreaterThan(0);
    expect(ok.svg).not.toMatch(/fonts\.googleapis/i);

    await expect(
      scheduleMermaidRender(
        "real-bad-seq",
        "sequenceDiagram\n  this is totally broken syntax",
        "light",
      ),
    ).rejects.toThrow(MermaidRenderError);
  });

  it("sanitizes adversarial Mermaid payloads cleanly with zero external URLs or scripts", async () => {
    const res = await scheduleMermaidRender(
      "real-adv",
      'flowchart LR\n  %%{init: {"securityLevel":"loose"}}%%\n  A["<img src=x onerror=alert(1)>"] --> B[Safe]\n  classDef evil fill:url(https://evil.invalid/leak);\n  class A evil',
      "dark",
    );
    expect(res.width).toBeGreaterThan(0);
    expect(res.svg).not.toMatch(/evil\.invalid/i);
    expect(res.svg).not.toMatch(/<script|foreignObject|fonts\.googleapis/i);
  });

  it("recovers queue after a rejected render, coalesces per-block updates, cancels on unmount, and enforces global queue cap", async () => {
    let releaseFirst!: () => void;
    let calls = 0;
    __setMermaidRendererForTests(async (code) => {
      calls += 1;
      if (code.includes("BLOCK")) {
        await new Promise<void>((r) => {
          releaseFirst = r;
        });
      }
      if (code.includes("FAIL")) {
        throw new Error("boom");
      }
      return VALID_SVG;
    });

    // Queue recovery: failure followed by valid render succeeds.
    await expect(
      scheduleMermaidRender("err-1", "flowchart LR\n  FAIL --> B", "light"),
    ).rejects.toThrow(/boom/);
    const recovered = await scheduleMermaidRender(
      "ok-after-err",
      "flowchart LR\n  A --> B",
      "light",
    );
    expect(recovered.width).toBe(120);

    // Coalescing + cancellation + global pending cap while first job is blocked.
    const blocker = scheduleMermaidRender(
      "blocker",
      "flowchart LR\n  BLOCK --> B",
      "light",
    );
    // Allow blocker to start executing so pendingJobs is empty for cap test.
    await new Promise((r) => setTimeout(r, 20));

    const firstForKey = scheduleMermaidRender(
      "coalesce-key",
      "flowchart LR\n  A --> B",
      "light",
    );
    const secondForKey = scheduleMermaidRender(
      "coalesce-key",
      "flowchart LR\n  A --> C",
      "dark",
    );
    await expect(firstForKey).rejects.toMatchObject({ code: "cancelled" });

    const cancelled = scheduleMermaidRender(
      "cancel-me",
      "flowchart LR\n  X --> Y",
      "light",
    );
    cancelMermaidRender("cancel-me");
    await expect(cancelled).rejects.toMatchObject({ code: "cancelled" });

    // Fill remaining pending slots up to MAX_PENDING_MERMAID_JOBS.
    const fillerPromises: Promise<unknown>[] = [secondForKey];
    for (let i = 0; i < MAX_PENDING_MERMAID_JOBS - 1; i++) {
      fillerPromises.push(
        scheduleMermaidRender(`fill-${i}`, "flowchart LR\n  A --> B", "light"),
      );
    }
    await expect(
      scheduleMermaidRender("overflow", "flowchart LR\n  A --> B", "light"),
    ).rejects.toMatchObject({ code: "queue_full" });

    releaseFirst();
    await blocker;
    await Promise.all(fillerPromises);
    expect(calls).toBeGreaterThan(2);
  });
});
