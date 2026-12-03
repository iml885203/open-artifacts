import { type DefaultTreeAdapterTypes, parse } from "parse5";
import { ApiError } from "../http/errors.js";

type ChildNode = DefaultTreeAdapterTypes.ChildNode;
type Document = DefaultTreeAdapterTypes.Document;
type Element = DefaultTreeAdapterTypes.Element;

// HTML boards are source documents, not executable artifacts. Keep the original
// bytes for Code mode and use a sandboxed, CSP-restricted srcdoc for previews.
const tags = new Set([
  "html",
  "head",
  "body",
  "title",
  "meta",
  "style",
  "div",
  "span",
  "main",
  "header",
  "footer",
  "nav",
  "aside",
  "section",
  "article",
  "figure",
  "figcaption",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "p",
  "strong",
  "em",
  "b",
  "i",
  "small",
  "ul",
  "ol",
  "li",
  "a",
  "button",
  "input",
  "label",
  "textarea",
  "select",
  "option",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "td",
  "th",
  "img",
  "br",
  "hr",
  "blockquote",
  "code",
  "pre",
  "dl",
  "dt",
  "dd",
]);
const attrs = new Set([
  "id",
  "class",
  "style",
  "title",
  "role",
  "lang",
  "dir",
  "tabindex",
  "type",
  "placeholder",
  "value",
  "name",
  "alt",
  "width",
  "height",
  "disabled",
  "checked",
  "selected",
  "readonly",
  "colspan",
  "rowspan",
  "for",
  "href",
  "src",
  "charset",
  "content",
]);
const dataImage = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
const cssResource =
  /(?:@import\b|url\s*\(|expression\s*\(|-moz-binding\s*:|behavior\s*:)/i;

function invalid(reason: string, detail?: Record<string, unknown>): never {
  throw new ApiError("bad_request", `Invalid HTML artboard: ${reason}`, {
    reason: "design_html_invalid",
    ...detail,
  });
}

export function validateDesignHtmlSource(source: string): void {
  const nodes = new Set<string>();
  const document: Document = parse(source, { sourceCodeLocationInfo: true });
  const visit = (node: ChildNode | Document): void => {
    if ("tagName" in node) {
      const element = node as Element;
      const tag = element.tagName;
      const line = element.sourceCodeLocation?.startLine;
      if (
        element.namespaceURI !== "http://www.w3.org/1999/xhtml" ||
        !tags.has(tag)
      )
        invalid(`unsupported <${tag}> element`, { line });
      for (const { name, value } of element.attrs) {
        if (
          !attrs.has(name) &&
          !name.startsWith("aria-") &&
          name !== "data-oa-node"
        )
          invalid(`unsupported ${name} attribute`, { line });
        if (name.startsWith("on")) invalid(`event attribute ${name}`, { line });
        if (name === "href" && !/^#[A-Za-z][\w:.-]*$/.test(value))
          invalid("links must target an element in this board", { line });
        if (name === "src" && (tag !== "img" || !dataImage.test(value)))
          invalid("images must be embedded PNG, JPEG or WebP data", { line });
        if (name === "style" && cssResource.test(value))
          invalid("CSS cannot load external resources", { line });
        if (name === "data-oa-node") {
          if (
            !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value) ||
            nodes.has(value)
          )
            invalid("data-oa-node must be unique and stable", { line });
          nodes.add(value);
        }
      }
      if (tag === "meta") {
        const names = new Set(element.attrs.map(({ name }) => name));
        if (
          !names.has("charset") &&
          !element.attrs.some(
            ({ name, value }) => name === "name" && value === "viewport",
          )
        )
          invalid("only charset and viewport metadata are allowed", { line });
      }
      if (tag === "style") {
        const css = element.childNodes
          .map((child) => ("value" in child ? child.value : ""))
          .join("");
        if (cssResource.test(css))
          invalid("CSS cannot load external resources", { line });
      }
    }
    if ("childNodes" in node) for (const child of node.childNodes) visit(child);
  };
  visit(document);
}
