const SVG_NS = "http://www.w3.org/2000/svg";
const XLINK_NS = "http://www.w3.org/1999/xlink";

const ALLOWED_SVG_ELEMENTS = new Set([
  "g",
  "defs",
  "style",
  "title",
  "desc",
  "path",
  "rect",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "text",
  "tspan",
  "marker",
  "clipPath",
  "linearGradient",
  "radialGradient",
  "stop",
  "pattern",
  "symbol",
  "use",
]);

const DRAWABLE_SVG_ELEMENTS = new Set([
  "path",
  "rect",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "text",
  "use",
]);

const ALLOWED_SVG_ATTRS = new Set([
  "xmlns",
  "viewBox",
  "width",
  "height",
  "x",
  "y",
  "x1",
  "y1",
  "x2",
  "y2",
  "cx",
  "cy",
  "r",
  "rx",
  "ry",
  "d",
  "points",
  "transform",
  "fill",
  "fill-opacity",
  "fill-rule",
  "stroke",
  "stroke-width",
  "stroke-dasharray",
  "stroke-dashoffset",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-miterlimit",
  "stroke-opacity",
  "opacity",
  "marker-start",
  "marker-mid",
  "marker-end",
  "markerWidth",
  "markerHeight",
  "refX",
  "refY",
  "orient",
  "markerUnits",
  "id",
  "class",
  "style",
  "text-anchor",
  "dominant-baseline",
  "alignment-baseline",
  "dy",
  "dx",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "letter-spacing",
  "text-decoration",
  "visibility",
  "display",
  "clip-path",
  "clip-rule",
  "shape-rendering",
  "text-rendering",
  "vector-effect",
  "offset",
  "stop-color",
  "stop-opacity",
  "gradientUnits",
  "gradientTransform",
  "preserveAspectRatio",
  "role",
  "aria-label",
  "href",
]);

const SAFE_FRAGMENT_ID_RE = /^#[A-Za-z0-9_.:-]+$/;
const FORBIDDEN_CSS_TOKEN_RE =
  /\\|expression\s*\(|behavior\s*:|-moz-binding|javascript\s*:|vbscript\s*:|data\s*:|https?\s*:|\/\/|(?:^|[^a-z-])(?:-webkit-)?image-set\s*\(|(?:^|[^a-z-])cross-fade\s*\(|(?:^|[^a-z-])image\s*\(|(?:^|[^a-z-])src\s*\(|(?:^|[^a-z-])element\s*\(|(?:^|[^a-z-])paint\s*\(|@import\b|@font-face\b|@charset\b/i;

export interface SanitizedSvgResult {
  svg: string;
  width: number;
  height: number;
  ariaLabel?: string;
}

/**
 * Validates that a CSS value or SVG attribute contains no forbidden tokens and
 * that EVERY `url(...)` call (including multi-value lists or malformed/unclosed
 * `url(` calls) strictly closes and targets only a local `#id` fragment.
 */
function isSafeFragmentUrlValue(rawValue: string): boolean {
  const trimmed = rawValue.trim();
  if (trimmed.includes("\\") || FORBIDDEN_CSS_TOKEN_RE.test(trimmed)) {
    return false;
  }

  const lower = trimmed.toLowerCase();
  let pos = 0;
  while (pos < lower.length) {
    const urlIdx = lower.indexOf("url", pos);
    if (urlIdx < 0) {
      break;
    }
    if (urlIdx > 0 && /[a-z0-9_-]/.test(lower[urlIdx - 1])) {
      pos = urlIdx + 3;
      continue;
    }
    let cursor = urlIdx + 3;
    while (cursor < lower.length && /\s/.test(lower[cursor])) {
      cursor += 1;
    }
    if (lower[cursor] !== "(") {
      pos = cursor;
      continue;
    }

    cursor += 1;
    let argStart = cursor;
    while (argStart < trimmed.length && /\s/.test(trimmed[argStart])) {
      argStart += 1;
    }

    let inner = "";
    if (trimmed[argStart] === "'" || trimmed[argStart] === '"') {
      const quote = trimmed[argStart];
      let endQuote = argStart + 1;
      while (endQuote < trimmed.length && trimmed[endQuote] !== quote) {
        if (trimmed[endQuote] === "\\") {
          return false;
        }
        endQuote += 1;
      }
      if (endQuote >= trimmed.length) {
        return false;
      }
      inner = trimmed.slice(argStart + 1, endQuote).trim();
      let closeParen = endQuote + 1;
      while (closeParen < trimmed.length && /\s/.test(trimmed[closeParen])) {
        closeParen += 1;
      }
      if (trimmed[closeParen] !== ")") {
        return false;
      }
      pos = closeParen + 1;
    } else {
      const closeParen = trimmed.indexOf(")", argStart);
      if (closeParen < 0) {
        return false;
      }
      inner = trimmed.slice(argStart, closeParen).trim();
      if (
        inner.includes("(") ||
        inner.includes("'") ||
        inner.includes('"') ||
        /\s/.test(inner)
      ) {
        return false;
      }
      pos = closeParen + 1;
    }

    if (!SAFE_FRAGMENT_ID_RE.test(inner)) {
      return false;
    }
  }

  return true;
}

function stripCssComments(rawCss: string): string {
  let out = "";
  let i = 0;
  let quote: "'" | '"' | null = null;
  while (i < rawCss.length) {
    const ch = rawCss[i];
    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < rawCss.length) {
        out += rawCss[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && rawCss[i + 1] === "*") {
      const end = rawCss.indexOf("*/", i + 2);
      if (end === -1) {
        break;
      }
      i = end + 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

// Restrict selectors to simple element/class/id/combinator forms (no quotes, parens, or attribute selectors).
// Note: rendering through `<img src="blob:...">` also provides the primary browser security boundary
// (zero script execution, zero external subresource loading).
const SAFE_CSS_SELECTOR_RE = /^[A-Za-z0-9_.\-#\s,>+~:*]+$/;

/**
 * Splits a declaration block by top-level `;` (respecting quotes and parens)
 * and keeps only safe property declarations (`--*` or `[a-z-]+`) whose values
 * contain no forbidden tokens or non-fragment `url(...)` references.
 */
function splitTopLevelDeclarations(rawDecls: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let quote: "'" | '"' | null = null;
  let parenDepth = 0;
  for (let i = 0; i < rawDecls.length; i++) {
    const ch = rawDecls[i];
    if (quote) {
      if (ch === "\\" && i + 1 < rawDecls.length) {
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
    } else if (ch === ";" && parenDepth === 0) {
      parts.push(rawDecls.slice(start, i));
      start = i + 1;
    }
  }
  if (start < rawDecls.length) {
    parts.push(rawDecls.slice(start));
  }
  return parts;
}

function sanitizeDeclarationList(rawDecls: string): string {
  const safeDecls: string[] = [];
  for (const part of splitTopLevelDeclarations(stripCssComments(rawDecls))) {
    const trimmed = part.trim();
    if (!trimmed) {
      continue;
    }
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx <= 0) {
      continue;
    }
    const prop = trimmed.slice(0, colonIdx).trim();
    const val = trimmed.slice(colonIdx + 1).trim();
    if (!prop || !val) {
      continue;
    }
    if (!/^(?:--[A-Za-z0-9_-]+|[a-z-]+)$/i.test(prop)) {
      continue;
    }
    if (FORBIDDEN_CSS_TOKEN_RE.test(prop) || !isSafeFragmentUrlValue(val)) {
      continue;
    }
    safeDecls.push(`${prop}: ${val}`);
  }
  return safeDecls.join("; ");
}

/**
 * Quote/paren/brace-aware CSS sanitizer for `<style>` inside SVG:
 * strips CSS comments, ALL `@`-rules (`@import`, `@font-face`, `@charset`,
 * etc. — safely handling semicolons inside quoted Google Fonts URLs),
 * backslash escapes, legacy script/behavior tokens, and any `url(...)` not
 * referencing a strict local `#id` fragment while preserving CSS custom
 * properties (`--*`), `var(...)`, and `color-mix(...)`.
 */
export function sanitizeSvgCss(rawCss: string): string {
  const css = stripCssComments(rawCss);
  const safeBlocks: string[] = [];
  let i = 0;

  const skipWhitespace = () => {
    while (i < css.length && /\s/.test(css[i])) {
      i += 1;
    }
  };

  const scanString = (quote: "'" | '"') => {
    i += 1; // opening quote
    while (i < css.length) {
      const ch = css[i];
      if (ch === "\\" && i + 1 < css.length) {
        i += 2;
        continue;
      }
      i += 1;
      if (ch === quote) {
        break;
      }
    }
  };

  const skipBalancedBlock = () => {
    // Assumes css[i] === '{'
    let depth = 0;
    while (i < css.length) {
      const ch = css[i];
      if (ch === "'" || ch === '"') {
        scanString(ch);
        continue;
      }
      if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        i += 1;
        if (depth <= 0) {
          break;
        }
        continue;
      }
      i += 1;
    }
  };

  while (i < css.length) {
    skipWhitespace();
    if (i >= css.length) {
      break;
    }

    // Skip any at-rule (`@import ...;`, `@font-face { ... }`, `@media { ... }`)
    // tracking quotes and parentheses so `;` inside `'...wght@400;500...'` does not prematurely end it.
    if (css[i] === "@") {
      let parenDepth = 0;
      while (i < css.length) {
        const ch = css[i];
        if (ch === "'" || ch === '"') {
          scanString(ch);
          continue;
        }
        if (ch === "(") {
          parenDepth += 1;
          i += 1;
          continue;
        }
        if (ch === ")" && parenDepth > 0) {
          parenDepth -= 1;
          i += 1;
          continue;
        }
        if (ch === ";" && parenDepth === 0) {
          i += 1;
          break;
        }
        if (ch === "{" && parenDepth === 0) {
          skipBalancedBlock();
          break;
        }
        i += 1;
      }
      continue;
    }

    // Parse selector up to `{` (ignoring stray `;` or `}`).
    const selStart = i;
    while (
      i < css.length &&
      css[i] !== "{" &&
      css[i] !== "}" &&
      css[i] !== ";"
    ) {
      const ch = css[i];
      if (ch === "'" || ch === '"') {
        scanString(ch);
        continue;
      }
      i += 1;
    }
    if (i >= css.length) {
      break;
    }
    if (css[i] !== "{") {
      i += 1;
      continue;
    }
    const selector = css.slice(selStart, i).trim();

    // Parse matching `{ ... }` body.
    const bodyStart = i + 1;
    skipBalancedBlock();
    const bodyEnd = css[i - 1] === "}" ? i - 1 : i;
    const body = css.slice(bodyStart, bodyEnd);

    if (
      !selector ||
      selector.includes("@") ||
      selector.includes(";") ||
      FORBIDDEN_CSS_TOKEN_RE.test(selector) ||
      !SAFE_CSS_SELECTOR_RE.test(selector)
    ) {
      continue;
    }
    const cleanedBody = sanitizeDeclarationList(body);
    if (cleanedBody) {
      safeBlocks.push(`${selector} { ${cleanedBody}; }`);
    }
  }

  return safeBlocks.join("\n");
}

function parsePositiveNumber(raw: string | null): number | undefined {
  if (!raw) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!/^\d+(?:\.\d+)?(?:px)?$/i.test(trimmed)) {
    return undefined;
  }
  const value = Number.parseFloat(trimmed);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

const STRICT_VIEWBOX_NUMBER_RE =
  /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/i;

function parseViewBoxDimensions(
  viewBox: string | null,
): { width: number; height: number } | undefined {
  if (!viewBox) {
    return undefined;
  }
  const tokens = viewBox.trim().split(/[\s,]+/);
  if (
    tokens.length !== 4 ||
    tokens.some((tok) => !STRICT_VIEWBOX_NUMBER_RE.test(tok))
  ) {
    return undefined;
  }
  const parts = tokens.map((p) => Number.parseFloat(p));
  if (parts.some((n) => !Number.isFinite(n))) {
    return undefined;
  }
  const [, , width, height] = parts;
  if (width <= 0 || height <= 0) {
    return undefined;
  }
  return { width, height };
}

function sanitizeElementTree(el: Element, isRoot: boolean): boolean {
  if (el.namespaceURI !== SVG_NS) {
    return false;
  }
  const localName = el.localName;
  if (isRoot) {
    if (localName !== "svg") {
      return false;
    }
  } else if (!ALLOWED_SVG_ELEMENTS.has(localName)) {
    return false;
  }

  // Sanitize attributes strictly against the allowlist (dropping xml:base,
  // xml:*, on*, data-*, and unrecognized namespaces/attributes).
  for (const attr of Array.from(el.attributes)) {
    const attrName = attr.localName;
    const attrNs = attr.namespaceURI;
    const rawName = attr.name;

    // Allow `xmlns` declaration on root <svg> only.
    if (rawName === "xmlns") {
      if (!isRoot || attr.value !== SVG_NS) {
        el.removeAttributeNode(attr);
      }
      continue;
    }
    if (rawName.startsWith("xmlns:") || rawName.startsWith("xml:")) {
      el.removeAttributeNode(attr);
      continue;
    }

    const isXlinkHref = attrNs === XLINK_NS && attrName === "href";
    if (attrNs !== null && !isXlinkHref) {
      el.removeAttributeNode(attr);
      continue;
    }

    if (/^on/i.test(attrName) || !ALLOWED_SVG_ATTRS.has(attrName)) {
      el.removeAttributeNode(attr);
      continue;
    }

    if (attrName === "href") {
      const trimmed = attr.value.trim();
      if (!SAFE_FRAGMENT_ID_RE.test(trimmed)) {
        el.removeAttributeNode(attr);
      } else if (isXlinkHref) {
        // Normalize xlink:href="#id" to SVG2 href="#id" so serialization needs no xlink ns.
        el.removeAttributeNode(attr);
        el.setAttribute("href", trimmed);
      }
      continue;
    }

    if (attrName === "style") {
      const cleanedStyle = sanitizeDeclarationList(attr.value);
      if (!cleanedStyle) {
        el.removeAttributeNode(attr);
      } else {
        el.setAttribute("style", cleanedStyle);
      }
      continue;
    }

    // Plain-text accessibility label does not participate in CSS/URL resolution.
    if (attrName === "aria-label" || attrName === "role") {
      continue;
    }

    if (!isSafeFragmentUrlValue(attr.value)) {
      el.removeAttributeNode(attr);
    }
  }

  if (localName === "style") {
    const cleanedCss = sanitizeSvgCss(el.textContent ?? "");
    el.textContent = cleanedCss;
    if (!cleanedCss) {
      return false;
    }
    return true;
  }

  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType === 1 /* ELEMENT_NODE */) {
      const keep = sanitizeElementTree(child as Element, false);
      if (!keep) {
        el.removeChild(child);
      }
    } else if (child.nodeType === 7 /* PROCESSING_INSTRUCTION_NODE */) {
      el.removeChild(child);
    }
  }

  return true;
}

function hasVisibleDrawable(el: Element): boolean {
  for (const child of Array.from(el.children)) {
    const name = child.localName;
    if (
      name === "defs" ||
      name === "style" ||
      name === "title" ||
      name === "desc" ||
      name === "symbol" ||
      name === "marker" ||
      name === "clipPath" ||
      name === "pattern"
    ) {
      continue;
    }
    if (DRAWABLE_SVG_ELEMENTS.has(name)) {
      return true;
    }
    if (hasVisibleDrawable(child)) {
      return true;
    }
  }
  return false;
}

/**
 * Parses and sanitizes an SVG string via strict XML/SVG element, namespace,
 * attribute, and CSS allowlisting, rejecting parser errors, zero-dimension
 * viewBoxes, and empty SVGs with no drawable elements.
 */
export function sanitizeMermaidSvg(rawSvg: string): SanitizedSvgResult {
  if (!rawSvg || typeof rawSvg !== "string") {
    throw new Error("Empty SVG output");
  }
  const parser = new DOMParser();
  const doc = parser.parseFromString(rawSvg, "image/svg+xml");

  if (
    doc.getElementsByTagName("parsererror").length > 0 ||
    doc.getElementsByTagNameNS("*", "parsererror").length > 0
  ) {
    throw new Error("SVG output failed XML parsing");
  }
  const root = doc.documentElement;
  if (!root || root.localName !== "svg" || root.namespaceURI !== SVG_NS) {
    throw new Error("Output is not a valid SVG document");
  }

  const kept = sanitizeElementTree(root, true);
  if (!kept) {
    throw new Error("SVG root failed sanitization");
  }

  const rawViewBox = root.getAttribute("viewBox");
  let vb: { width: number; height: number } | undefined;
  if (rawViewBox !== null) {
    vb = parseViewBoxDimensions(rawViewBox);
    if (!vb) {
      throw new Error("Diagram produced empty or zero-dimension SVG viewBox");
    }
  }

  const rawWidth = root.getAttribute("width");
  let width: number | undefined;
  if (rawWidth !== null) {
    width = parsePositiveNumber(rawWidth);
    if (!width) {
      throw new Error("Diagram produced empty or zero-dimension SVG width");
    }
  } else {
    width = vb?.width;
  }

  const rawHeight = root.getAttribute("height");
  let height: number | undefined;
  if (rawHeight !== null) {
    height = parsePositiveNumber(rawHeight);
    if (!height) {
      throw new Error("Diagram produced empty or zero-dimension SVG height");
    }
  } else {
    height = vb?.height;
  }

  if (!width || !height || width <= 0 || height <= 0) {
    throw new Error("Diagram produced empty or zero-dimension SVG");
  }
  if (!hasVisibleDrawable(root)) {
    throw new Error("Diagram produced no renderable shapes");
  }

  root.setAttribute("xmlns", SVG_NS);
  const titleEl = Array.from(root.children).find(
    (c) => c.localName === "title",
  );
  const ariaLabel = titleEl?.textContent?.trim() || undefined;

  const serializer = new XMLSerializer();
  const serialized = serializer.serializeToString(root);
  return {
    svg: serialized,
    width,
    height,
    ...(ariaLabel ? { ariaLabel } : {}),
  };
}
