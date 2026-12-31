const STRIPPED_TAGS =
  "script,iframe,frame,frameset,object,embed,applet,base,link,meta,portal,template,noscript,foreignObject,animate,animateTransform,set,feImage,input[type=file]";

const STRIPPED_ATTRS = new Set([
  "href",
  "src",
  "srcset",
  "srcdoc",
  "action",
  "formaction",
  "target",
  "download",
  "ping",
  "poster",
  "background",
  "autofocus",
  "contenteditable",
  "nonce",
  "integrity",
  "manifest",
  "data",
  "usemap",
]);

const SAFE_FRAGMENT_HREF = /^#[^#\s]+$/;

function sanitizeAttributes(element: Element): boolean {
  let sawHandler = false;
  const tag = element.localName.toLowerCase();
  for (const attr of Array.from(element.attributes)) {
    const name = attr.localName.toLowerCase();
    if (name.startsWith("on")) sawHandler = true;
    if (
      name === "src" &&
      tag === "img" &&
      /^data:image\/(?:png|jpeg|gif|webp);base64,/i.test(attr.value)
    ) {
      continue;
    }
    if (
      tag === "use" &&
      (name === "href" || attr.name.toLowerCase() === "xlink:href") &&
      SAFE_FRAGMENT_HREF.test(attr.value.trim())
    ) {
      continue;
    }
    if (name.startsWith("on") || STRIPPED_ATTRS.has(name)) {
      element.removeAttributeNode(attr);
    }
  }
  return sawHandler;
}

function serializeAttributes(element: Element): string {
  let out = "";
  for (const attr of Array.from(element.attributes)) {
    const escaped = attr.value
      .replace(/&/g, "&amp;")
      .replace(/"/g, "&quot;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
    out += ` ${attr.name}="${escaped}"`;
  }
  return out;
}

// Parse in an inert HTML document (DOMParser does not execute scripts). The
// actual preview still gets an empty iframe sandbox and its own restrictive
// CSP, including for URLs inside CSS.
export function staticPreview(text: string) {
  const doc = new DOMParser().parseFromString(text, "text/html");
  let scripts = !!doc.querySelector("script");
  for (const node of doc.querySelectorAll(STRIPPED_TAGS)) node.remove();
  for (const element of doc.querySelectorAll("*")) {
    if (sanitizeAttributes(element)) scripts = true;
  }
  const policy =
    "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'";
  const htmlAttrs = serializeAttributes(doc.documentElement);
  const headAttrs = serializeAttributes(doc.head);
  const bodyAttrs = serializeAttributes(doc.body);
  const headMarkup = doc.head.innerHTML;
  const bodyMarkup = doc.body.innerHTML;
  // Style and title text do not make a script-only page readable.
  if (scripts) {
    doc.querySelectorAll("title,style").forEach((el) => el.remove());
  }
  const needsScripts =
    scripts &&
    !doc.body.textContent?.trim() &&
    !doc.body.querySelector("img,svg,input,button,details");
  return {
    scripts,
    needsScripts,
    srcDoc: `<!doctype html><html${htmlAttrs}><head${headAttrs}><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><meta name="referrer" content="no-referrer">${headMarkup}</head><body${bodyAttrs}>${bodyMarkup}</body></html>`,
  };
}
