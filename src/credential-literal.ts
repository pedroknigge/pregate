import type { Node, Parsed } from "./ts.ts";

// A labelled key (RSA, EC, OPENSSH, ENCRYPTED, PGP...) needs a header and the start of a body, so code that only
// compares or strips the header is not a secret. The body can follow armor lines such as "Proc-Type: 4,ENCRYPTED".
const KEY_LABEL = String.raw`(?:[A-Z0-9]+ ){0,3}PRIVATE KEY(?: BLOCK)?-----`;
const KEY_GAP = String.raw`(?:\\[nr]|[\s\\*])`; // line breaks as text or as escapes, continuations, comment stars
const KEY_BODY = String.raw`${KEY_GAP}*(?:[A-Z][A-Za-z-]+: [^\n\\]+(?:\n|\\[nr])${KEY_GAP}*)*[A-Za-z0-9+/]{24}`;
const TOKEN = new RegExp(String.raw`sk_live_[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[A-Z0-9]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|BEGIN PRIVATE KEY|BEGIN ${KEY_LABEL}${KEY_BODY}`);
// For redaction the whole block goes: up to its END line, or to the end of a text that was cut before it.
const KEY_BLOCK = new RegExp(String.raw`(?:-----)?BEGIN ${KEY_LABEL}(?:[^]*?-----END ${KEY_LABEL}|${KEY_BODY}[^]*)`, "g");
const CREDENTIAL_URL = /:\/\/[^/\s:]+:[^/\s@]+@/;
// The same shape in a template whose substitutions became U+0001: a password that is only a substitution
// (`postgres://${user}:${password}@${host}`) is read from somewhere else, so the text holds no secret.
// A substitution whose value can be a literal (`${env.PASSWORD || "hunter2"}`) became U+0002, and is one.
const TEMPLATE_URL = /:\/\/[^/\s:]+:(?!\u0001+@)[^/\s@]+@/;
const REDACTED = "[redacted]";

// The same token and credential-URL shapes as credentialLiterals, for text that is not source.
// A fresh expression keeps TOKEN.lastIndex untouched for the source scan.
export function redactCredentialText(text: string): string {
  return text.replace(KEY_BLOCK, REDACTED).replace(new RegExp(TOKEN.source, "g"), REDACTED).replace(new RegExp(CREDENTIAL_URL.source, "g"), "://[redacted]@");
}
const PLACEHOLDER_URL = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/\s:]+:(?:secret|password|changeme)@[^/\s@]+(?:\/[^\s]*)?$/;
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)__(?:tests|mocks)__\//i;

// Tokens and keys remain findings even beside a placeholder URL. The exception
// is one static URL literal in a test file, never comments or interpolated text.
export function credentialLiterals(p: Parsed): Node[] {
  return p.root.descendantsOfType(["string", "template_string", "comment"]).filter(node => {
    if (!node.isNamed) return false;
    if (TOKEN.test(node.text)) return true;
    if (node.type === "template_string" ? !TEMPLATE_URL.test(literalText(node, TEST_FILE.test(p.rel))) : !CREDENTIAL_URL.test(node.text)) return false;
    return !TEST_FILE.test(p.rel) || !placeholder(node);
  });
}

function literalText(node: Node, inTest: boolean): string {
  let text = node.text;
  for (const child of node.namedChildren.filter((item) => item.type === "template_substitution").reverse()) {
    const mark = child.namedChildren.some((part) => holdsLiteral(part, inTest)) ? "\u0002" : "\u0001";
    text = `${text.slice(0, child.startIndex - node.startIndex)}${mark}${text.slice(child.endIndex - node.startIndex)}`;
  }
  return text;
}

// Whether the value of an expression can come from a literal in the source: the literal itself, a fallback or a
// branch. A string that only names the value, as in `env["DB_PASSWORD"]` or `getEnv("DB_PASSWORD")`, is not it.
// Nor is a mask that code puts in the place of a password before it writes a log, or, in a test, a placeholder.
const MASK = /^(?:[*x.\u2022\u00b7\u25cf]+|\[[^\]]*\]|<[^>]*>|\([^)]*\))$/i;
const PLACEHOLDER = /^(?:secret|password|changeme)$/;
function holdsLiteral(node: Node, inTest: boolean): boolean {
  const holds = (part: Node): boolean => holdsLiteral(part, inTest);
  const text = (value: string): boolean => value !== "" && !MASK.test(value) && !(inTest && PLACEHOLDER.test(value));
  const parts = (...fields: string[]): boolean => fields.some((field) => {
    const part = node.childForFieldName(field);
    return part !== null && holds(part);
  });
  switch (node.type) {
    case "string": return text(node.text.slice(1, -1));
    case "template_string": return node.namedChildren.some((part) => part.type === "template_substitution" ? part.namedChildren.some(holds) : text(part.text));
    case "ternary_expression": return parts("consequence", "alternative");
    case "binary_expression": return FALLBACK.has(node.childForFieldName("operator")?.type ?? "") && parts("left", "right");
    case "member_expression": return parts("object");
    case "call_expression": return parts("function") || (ENCODERS.test(node.childForFieldName("function")?.text ?? "") && (node.childForFieldName("arguments")?.namedChildren ?? []).some(holds));
    case "parenthesized_expression": case "as_expression": case "satisfies_expression": case "non_null_expression":
      return node.namedChildren.slice(0, 1).some(holds);
    default: return false;
  }
}
const FALLBACK: ReadonlySet<string> = new Set(["||", "??", "&&", "+"]);
// An encoder gives back its argument. In any other call a string, also a fallback, can be a name.
const ENCODERS = /^(?:encodeURIComponent|encodeURI|String)$/;

function placeholder(node: Node): boolean {
  const value = node.text.slice(1, -1);
  return node.type !== "comment"
    && !node.namedChildren.some(child => child.type === "template_substitution" || child.type === "escape_sequence")
    && PLACEHOLDER_URL.test(value)
    && !CREDENTIAL_URL.test(value.slice(value.indexOf("@") + 1));
}
