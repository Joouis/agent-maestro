// Parse in an inert template. The actual document still gets an empty iframe
// sandbox and its own restrictive policy, including for URLs inside CSS.
export function staticPreview(text: string) {
  const template = document.createElement("template");
  template.innerHTML = text;
  const content = template.content;
  let scripts = !!content.querySelector("script");
  for (const node of content.querySelectorAll(
    "script,iframe,frame,frameset,object,embed,applet,base,link,meta,portal,template,noscript,foreignObject,animate,animateTransform,set,feImage,input[type=file]",
  ))
    node.remove();
  for (const element of content.querySelectorAll("*")) {
    for (const attr of Array.from(element.attributes)) {
      const name = attr.localName.toLowerCase();
      if (name.startsWith("on")) scripts = true;
      if (
        name === "src" &&
        element.localName === "img" &&
        /^data:image\/(?:png|jpeg|gif|webp);base64,/i.test(attr.value)
      )
        continue;
      if (
        name.startsWith("on") ||
        [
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
        ].includes(name)
      )
        element.removeAttributeNode(attr);
    }
  }
  const policy =
    "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'";
  const markup = template.innerHTML;
  // Style and title text do not make a script-only page readable.
  if (scripts)
    content.querySelectorAll("title,style").forEach((el) => el.remove());
  const needsScripts =
    scripts &&
    !content.textContent?.trim() &&
    !content.querySelector("img,svg,input,button,details");
  return {
    scripts,
    needsScripts,
    srcDoc:
      '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' +
      policy +
      '"><meta name="referrer" content="no-referrer">' +
      markup,
  };
}
