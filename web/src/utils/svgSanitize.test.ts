import { renderMermaidSVG } from "beautiful-mermaid";
import { describe, expect, it } from "vitest";

import { sanitizeMermaidSvg, sanitizeSvgCss } from "./svgSanitize";

describe("svgSanitize", () => {
  it("preserves all 6 beautiful-mermaid diagram types while stripping external Google Fonts @import", () => {
    const diagrams = [
      "flowchart LR\n  A[Client] --> B{Auth}\n  B -->|OK| C[Podium]",
      "sequenceDiagram\n  Client->>Podium: POST /fork\n  Podium-->>Client: 201",
      "stateDiagram-v2\n  [*] --> Idle\n  Idle --> Running",
      "classDiagram\n  class SessionHub {\n    +forkSession()\n  }\n  SessionHub --> Driver",
      "erDiagram\n  SESSION ||--o{ EVENT : contains",
      'xychart-beta\n  title "Latency"\n  x-axis [a, b, c]\n  bar [10, 20, 30]',
    ];

    for (const src of diagrams) {
      const raw = renderMermaidSVG(src, {
        bg: "#ffffff",
        fg: "#0f172a",
        font: "Inter",
        transparent: false,
      });
      const result = sanitizeMermaidSvg(raw);
      expect(result.width).toBeGreaterThan(0);
      expect(result.height).toBeGreaterThan(0);
      expect(result.svg).toContain("<svg");
      expect(result.svg).not.toMatch(/fonts\.googleapis\.com/i);
      expect(result.svg).not.toMatch(/@import/i);
      expect(result.svg).not.toContain("display=swap");
      expect(result.svg).not.toContain("500;600;700");
      expect(
        result.svg.replaceAll('xmlns="http://www.w3.org/2000/svg"', ""),
      ).not.toMatch(/https?:\/\//i);
    }
  });

  it("strips dangerous elements, namespaces, xml:base, event handlers, external url(), and CSS bypasses", () => {
    const hostile = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" xml:base="https://evil.invalid/" viewBox="0 0 200 100" width="200" height="100" onload="alert(1)">
      <style>
        @import url('https://evil.invalid/leak.css');
        /* bypass */
        .bad { background: \\75 rl(https://evil.invalid/x); behavior: url(#x); }
        .ok { --bg: #fff; fill: var(--bg); stroke: color-mix(in srgb, #000 50%, #fff); }
        .ext { background-image: url("https://evil.invalid/img.png"); }
        .rel { fill: url(/api/v1/sessions); }
        .frag { marker-end: url(#arrowhead); }
      </style>
      <script>alert(1)</script>
      <foreignObject width="100" height="100"><div xmlns="http://www.w3.org/1999/xhtml">bad</div></foreignObject>
      <image href="https://evil.invalid/pixel.png" width="10" height="10" />
      <a href="javascript:alert(1)"><rect x="0" y="0" width="50" height="50" /></a>
      <svg width="10" height="10"><rect width="10" height="10" /></svg>
      <defs>
        <marker id="arrowhead" markerWidth="8" markerHeight="5" refX="7" refY="2.5" orient="auto">
          <polygon points="0 0, 8 2.5, 0 5" />
        </marker>
      </defs>
      <rect x="10" y="10" width="80" height="40" onclick="alert(2)" fill="url(https://evil.invalid/leak)" filter="url(//evil.invalid/f)" stroke="#333" marker-end="url(#arrowhead)" />
      <use xlink:href="#arrowhead" />
      <use href="https://evil.invalid/ext.svg#bad" />
    </svg>`;

    const result = sanitizeMermaidSvg(hostile);
    expect(result.svg).not.toMatch(/<script/i);
    expect(result.svg).not.toMatch(/foreignObject/i);
    expect(result.svg).not.toMatch(/<image/i);
    expect(result.svg).not.toMatch(/<a\b/i);
    expect(result.svg).not.toMatch(/xml:base/i);
    expect(result.svg).not.toMatch(/onload|onclick/i);
    expect(result.svg).not.toMatch(/evil\.invalid/i);
    expect(result.svg).not.toMatch(/\/api\/v1\/sessions/i);
    expect(result.svg).not.toMatch(/javascript:/i);
    // Legitimate SVG constructs are preserved
    expect(result.svg).toContain('marker-end="url(#arrowhead)"');
    expect(result.svg).toContain('href="#arrowhead"');
    expect(result.svg).toContain("var(--bg)");
    expect(result.svg).toContain("color-mix(");
  });

  it("rejects malformed XML (including descendant parsererror), zero-dimension SVGs, explicitly invalid dimensions, and shape-empty SVGs", () => {
    expect(() => sanitizeMermaidSvg("<svg><unclosed>")).toThrow();
    expect(() =>
      sanitizeMermaidSvg(
        '<svg xmlns="http://www.w3.org/2000/svg" width="0" height="0" viewBox="0 0 0 0"></svg>',
      ),
    ).toThrow(/empty|zero-dimension/i);
    // Explicitly zero width must fail even when viewBox is positive
    expect(() =>
      sanitizeMermaidSvg(
        '<svg xmlns="http://www.w3.org/2000/svg" width="0" height="100" viewBox="0 0 100 100"><rect width="10" height="10"/></svg>',
      ),
    ).toThrow(/empty|zero-dimension/i);
    // Explicitly degenerate or non-numeric viewBox must fail even when width/height are positive
    expect(() =>
      sanitizeMermaidSvg(
        '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100" viewBox="0 0 0 100"><rect width="10" height="10"/></svg>',
      ),
    ).toThrow(/empty|zero-dimension/i);
    expect(() =>
      sanitizeMermaidSvg(
        '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100" viewBox="0 0 100px 100"><rect width="10" height="10"/></svg>',
      ),
    ).toThrow(/empty|zero-dimension/i);
    expect(() =>
      sanitizeMermaidSvg(
        '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100" viewBox="0 0 100 100"><defs><rect width="10" height="10"/></defs></svg>',
      ),
    ).toThrow(/no renderable shapes/i);
  });

  it("sanitizeSvgCss strips comments, @import, @font-face, escapes, unclosed url(), CSS image functions, and non-fragment urls", () => {
    const cleaned = sanitizeSvgCss(`
      @import url("https://fonts.googleapis.com/css2?family=Inter:wght@400;500&display=swap");
      @font-face { font-family: x; src: url(https://evil.invalid/f.woff2); }
      text { font-family: 'Inter', system-ui, sans-serif; /* ok */ }
      svg { --fg: #0f172a; --line: color-mix(in srgb, var(--fg) 50%, #fff); background: url(https://evil.invalid/bg); }
      .unclosed { background: url(#ok), url(https://evil.invalid/leak; }
      .imgfn { background-image: image("https://evil.invalid/x.png"); fill: paint(worklet); }
      .attr[href="https://evil.invalid"] { fill: red; }
    `);
    expect(cleaned).not.toMatch(
      /@import|@font-face|evil\.invalid|googleapis|paint\(|image\(/i,
    );
    expect(cleaned).not.toContain(".unclosed");
    expect(cleaned).not.toContain(".attr");
    expect(cleaned).toContain("font-family: 'Inter', system-ui, sans-serif");
    expect(cleaned).toContain("color-mix(in srgb, var(--fg) 50%, #fff)");
  });
});
