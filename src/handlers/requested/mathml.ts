import { children, decodeText, defineHandler, escapeXML, format, parseXML, result } from "./util.ts";

/** Content MathML, which describes meaning, to Presentation MathML, which browsers can show (upstream request #700). */

const mo = (sign: string) => `<mo>${escapeXML(sign)}</mo>`, row = (...parts: string[]) => `<mrow>${parts.join("")}</mrow>`, brackets = (inside: string) => row(mo("("), inside, mo(")"));
// Sign and how tightly it binds
const INFIX: Record<string, [string, number]> = {
  eq: ["=", 2], neq: ["≠", 2], gt: [">", 2], lt: ["<", 2], geq: ["≥", 2], leq: ["≤", 2], equivalent: ["≡", 2], approx: ["≈", 2], factorof: ["|", 2], tendsto: ["→", 2],
  in: ["∈", 2], notin: ["∉", 2], subset: ["⊆", 2], prsubset: ["⊂", 2], notsubset: ["⊈", 2], notprsubset: ["⊄", 2], implies: ["⇒", 1], or: ["∨", 1], xor: ["⊻", 1], and: ["∧", 1],
  union: ["∪", 3], intersect: ["∩", 3], setdiff: ["∖", 3], cartesianproduct: ["×", 4], vectorproduct: ["×", 4], scalarproduct: ["⋅", 4], outerproduct: ["⊗", 4], compose: ["∘", 4], rem: ["mod", 4]
};
const CONSTANTS: Record<string, string> = { pi: "π", exponentiale: "e", imaginaryi: "i", infinity: "∞", emptyset: "∅", true: "true", false: "false", notanumber: "NaN", eulergamma: "γ", reals: "ℝ", integers: "ℤ", rationals: "ℚ", naturalnumbers: "ℕ", complexes: "ℂ", primes: "ℙ" };
const FUNCTIONS: Record<string, string> = { arcsin: "arcsin", arccos: "arccos", arctan: "arctan", determinant: "det", gcd: "gcd", lcm: "lcm", max: "max", min: "min", real: "ℜ", imaginary: "ℑ", arg: "arg", variance: "Var", median: "median", mode: "mode", sdev: "σ", divergence: "div", grad: "grad", curl: "curl", laplacian: "∇²" };
const QUALIFIERS = new Set(["bvar", "lowlimit", "uplimit", "interval", "condition", "degree", "logbase", "domainofapplication", "momentabout"]);

function token(node: Element): string {
  const text = (node.textContent ?? "").trim();
  if (node.localName === "cn") {
    const parts = children(node), kind = node.getAttribute("type"), pieces = parts.length ? text.split(/\s+/) : [];
    // <sep/> divides the parts of fractions, complex numbers and numbers with an exponent
    if (parts.some(p => p.localName === "sep") && node.childNodes.length >= 3) {
      const a = escapeXML((node.childNodes[0].textContent ?? pieces[0] ?? "").trim()), b = escapeXML((node.lastChild!.textContent ?? "").trim());
      if (kind === "rational") return `<mfrac><mn>${a}</mn><mn>${b}</mn></mfrac>`;
      if (kind === "e-notation") return row(`<mn>${a}</mn>`, mo("×"), `<msup><mn>10</mn><mn>${b}</mn></msup>`);
      if (kind === "complex-cartesian") return row(`<mn>${a}</mn>`, mo("+"), `<mn>${b}</mn>`, mo("\u2062"), "<mi>i</mi>");
    }
    return `<mn>${escapeXML(text)}</mn>`;
  }
  if (node.localName === "cs") return `<mtext>${escapeXML(text)}</mtext>`;
  // Names can have presentation markup of their own
  const inner = children(node);
  return inner.length ? row(...inner.map(n => new XMLSerializer().serializeToString(n))) : `<mi>${escapeXML(text)}</mi>`;
}
/** Precedence 0 is loosest; 9 never needs brackets. */
function show(node: Element, depth = 0): [string, number] {
  if (depth > 200) throw new Error("The formula is nested too deeply.");
  const name = node.localName, inside = children(node), sub = (n: Element | undefined, least = 0): string => { if (!n) return "<mrow></mrow>"; const [text, binds] = show(n, depth + 1); return binds < least ? brackets(text) : text; }, list = (nodes: Element[]) => nodes.flatMap((n, i) => i ? [mo(","), sub(n)] : [sub(n)]);
  if (name === "ci" || name === "cn" || name === "csymbol" || name === "cs") return [token(node), /^-/.test(node.textContent?.trim() ?? "") ? 3 : 9];
  if (name in CONSTANTS) return [`<mi>${CONSTANTS[name]}</mi>`, 9];
  if (name === "set") { const bound = inside.find(n => n.localName === "bvar"); return [bound ? row(mo("{"), sub(children(bound)[0]), mo("|"), sub(children(inside.find(n => n.localName === "condition") ?? bound)[0]), mo("}")) : row(mo("{"), ...list(inside), mo("}")), 9]; }
  if (name === "list") return [row(mo("["), ...list(inside), mo("]")), 9];
  if (name === "interval") { const kind = node.getAttribute("closure") ?? "closed"; return [row(mo(/^open|^open-closed/.test(kind) ? "(" : "["), ...list(inside), mo(kind === "open" || kind === "closed-open" ? ")" : "]")), 9]; }
  if (name === "vector") return [row(mo("("), `<mtable>${inside.map(n => `<mtr><mtd>${sub(n)}</mtd></mtr>`).join("")}</mtable>`, mo(")")), 9];
  if (name === "matrix") return [row(mo("("), `<mtable>${inside.map(r => `<mtr>${children(r).map(n => `<mtd>${sub(n)}</mtd>`).join("")}</mtr>`).join("")}</mtable>`, mo(")")), 9];
  if (name === "piecewise") return [row(mo("{"), `<mtable columnalign="left">${inside.map(p => `<mtr><mtd>${sub(children(p)[0])}</mtd><mtd>${p.localName === "otherwise" ? "<mtext>otherwise</mtext>" : row("<mtext>if </mtext>", sub(children(p)[1]))}</mtd></mtr>`).join("")}</mtable>`), 1];
  if (name === "lambda") return [row(mo("λ"), ...list(inside.filter(n => n.localName === "bvar").map(n => children(n)[0])), mo("."), sub(inside.at(-1))), 0];
  if (name === "semantics") return sub1(inside[0]);
  if (name === "bind" || name !== "apply") { if (name in FUNCTIONS || /^(sin|cos|tan|sec|csc|cot|sinh|cosh|tanh|exp|ln|log)$/.test(name)) return [`<mi>${FUNCTIONS[name] ?? name}</mi>`, 9]; if (INFIX[name]) return [mo(INFIX[name][0]), 9]; if (name !== "bind") throw new Error(`<${name}> is not a part of Content MathML that can be converted.`); }

  function sub1(n: Element | undefined): [string, number] { return n ? show(n, depth + 1) : ["<mrow></mrow>", 9]; }
  const [head, ...rest] = inside;
  if (!head) throw new Error("The formula has an empty <apply>.");
  const op = head.localName, args = rest.filter(n => !QUALIFIERS.has(n.localName)), extra = (q: string) => rest.find(n => n.localName === q), inner = (q: string) => { const e = extra(q); return e && children(e)[0]; }, bound = rest.filter(n => n.localName === "bvar").map(n => children(n)[0]);
  if (op === "plus") return [args.length === 1 ? row(mo("+"), sub(args[0], 4)) : row(...args.flatMap((a, i) => {
    // a + (−b) is shown as a − b
    const parts = a.localName === "apply" ? children(a) : [];
    if (i && parts.length === 2 && parts[0].localName === "minus") return [mo("−"), sub(parts[1], 4)];
    return i ? [mo("+"), sub(a, 3)] : [sub(a, 3)];
  })), 3];
  if (op === "minus") return [args.length === 1 ? row(mo("−"), sub(args[0], 4)) : row(sub(args[0], 3), mo("−"), sub(args[1], 4)), 3];
  // Numbers side by side need a visible sign
  if (op === "times") return [row(...args.flatMap((a, i) => [...(i ? [mo(a.localName === "cn" ? "×" : "\u2062")] : []), sub(a, 4)])), 4];
  if (op === "divide") return [`<mfrac>${sub(args[0])}${sub(args[1])}</mfrac>`, 5];
  if (op === "power") {
    const base = args[0], call = base?.localName === "apply" ? children(base)[0]?.localName : "";
    if (/^(sin|cos|tan|sec|csc|cot|sinh|cosh|tanh)$/.test(call)) return [row(`<msup><mi>${call}</mi>${sub(args[1])}</msup>`, mo("\u2061"), brackets(sub(children(base)[1]))), 5];
    return [`<msup>${sub(base, 6)}${sub(args[1])}</msup>`, 5];
  }
  if (op === "root") { const degree = inner("degree"); return [degree && degree.textContent?.trim() !== "2" ? `<mroot>${sub(args[0])}${sub(degree)}</mroot>` : `<msqrt>${sub(args[0])}</msqrt>`, 9]; }
  if (op === "exp") return [`<msup><mi>e</mi>${sub(args[0])}</msup>`, 5];
  if (op === "factorial") return [row(sub(args[0], 6), mo("!")), 6];
  if (op === "abs" || op === "card") return [row(mo("|"), sub(args[0]), mo("|")), 9];
  if (op === "floor") return [row(mo("⌊"), sub(args[0]), mo("⌋")), 9];
  if (op === "ceiling") return [row(mo("⌈"), sub(args[0]), mo("⌉")), 9];
  if (op === "conjugate" || op === "mean") return [op === "mean" ? row(mo("⟨"), ...list(args), mo("⟩")) : `<mover>${sub(args[0])}${mo("¯")}</mover>`, 9];
  if (op === "not") return [row(mo("¬"), sub(args[0], 3)), 3];
  if (op === "inverse") return [`<msup>${sub(args[0], 6)}<mn>-1</mn></msup>`, 5];
  if (op === "transpose") return [`<msup>${sub(args[0], 6)}<mi>T</mi></msup>`, 5];
  if (op === "selector") return [`<msub>${sub(args[0], 6)}${row(...list(args.slice(1)))}</msub>`, 6];
  if (op === "quotient") return [row(mo("⌊"), `<mfrac>${sub(args[0])}${sub(args[1])}</mfrac>`, mo("⌋")), 9];
  if (op === "forall" || op === "exists") return [row(mo(op === "forall" ? "∀" : "∃"), ...list(bound), ...(extra("condition") ? [mo(","), sub(inner("condition"))] : []), mo(":"), sub(args[0])), 0];
  if (op === "log") return [row(extra("logbase") ? `<msub><mi>log</mi>${sub(inner("logbase"))}</msub>` : "<mi>log</mi>", mo("\u2061"), brackets(sub(args[0]))), 5];
  if (op === "diff" || op === "partialdiff") {
    const d = op === "diff" ? "<mi>d</mi>" : "<mo>∂</mo>";
    if (!bound.length) return [`<msup>${sub(args[0], 6)}${mo("′")}</msup>`, 6];
    const vars = rest.filter(n => n.localName === "bvar"), degrees = vars.map(v => children(v, "degree")[0]).map(v => v && children(v)[0]), plain = degrees.map(v => v ? Number(v.textContent) : 1), sum = plain.reduce((a, b) => a + b, 0);
    const total = vars.length === 1 ? degrees[0] : undefined, order = total ? sub(total) : sum === sum && sum > 1 ? `<mn>${sum}</mn>` : "";
    return [row(`<mfrac>${order ? `<msup>${d}${order}</msup>` : d}${row(...vars.map((v, i) => row(d, degrees[i] ? `<msup>${sub(children(v)[0])}${sub(degrees[i])}</msup>` : sub(children(v)[0]))))}</mfrac>`, mo("\u2061"), sub(args[0], 4)), 4];
  }
  if (/^(int|sum|product|limit)$/.test(op)) {
    const range = extra("interval"), low = range ? children(range)[0] : inner("lowlimit"), up = range ? children(range)[1] : inner("uplimit"), set = inner("condition") ?? inner("domainofapplication"), vars = row(...list(bound));
    if (op === "limit") return [row(`<munder><mo>lim</mo>${low ? row(vars, mo("→"), sub(low)) : sub(set)}</munder>`, sub(args[0], 4)), 4];
    const sign = `<mo largeop="true">${{ int: "∫", sum: "∑", product: "∏" }[op]}</mo>`, under = op === "int" ? low ? sub(low) : set ? sub(set) : "" : low ? row(vars, mo("="), sub(low)) : set ? sub(set) : "", tag = op === "int" ? ["msub", "msubsup"] : ["munder", "munderover"];
    const big = up ? `<${tag[1]}>${sign}${under || "<mrow></mrow>"}${sub(up)}</${tag[1]}>` : under ? `<${tag[0]}>${sign}${under}</${tag[0]}>` : sign;
    return [op === "int" ? row(big, sub(args[0], 3), "<mspace width=\"0.17em\"/>", "<mi>d</mi>", vars) : row(big, sub(args[0], 4)), op === "int" ? 3 : 4];
  }
  if (INFIX[op]) { const [sign, binds] = INFIX[op]; return [row(...args.flatMap((a, i) => i ? [mo(sign), sub(a, binds + 1)] : [sub(a, binds + 1)])), binds]; }
  // Everything else is a function: f(x, y)
  const known = FUNCTIONS[op] ?? (/^(sin|cos|tan|sec|csc|cot|sinh|cosh|tanh|sech|csch|coth|ln|arc\w+|domain|codomain|image|ident|moment)$/.test(op) ? op : null);
  return [row(known ? `<mi>${known}</mi>` : sub(head, 6), mo("\u2061"), row(mo("("), ...list(args), mo(")"))), 6];
}

export default defineHandler("contentmathml", [
  format("Content MathML", "mathml-content", "mml", "application/mathml-content+xml", ["text", "document"], "from"),
  format("Presentation MathML", "mathml-presentation", "mml", "application/mathml-presentation+xml", ["text", "document"], "to"),
  format("Hypertext Markup Language", "html", "html", "text/html", ["document", "text"], "to")
], (file, _input, output) => {
  const root = parseXML(decodeText(file.bytes), "MathML").documentElement;
  const math = root.localName === "math" ? root : root.getElementsByTagNameNS("*", "math")[0];
  if (!math) throw new Error("This file has no MathML formula.");
  if (!math.querySelector("apply, ci, cn, cs, csymbol, bind, matrix, vector, set, list, piecewise, interval, lambda")) throw new Error("This is not Content MathML. It may already be Presentation MathML.");
  const block = `<math xmlns="http://www.w3.org/1998/Math/MathML" display="block">${row(...children(math).map(n => show(n)[0]))}</math>`;
  return result(file, output, output.internal === "html" ? `<!DOCTYPE html>\n<html><head><meta charset="utf-8"><title>Formula</title></head><body>${block}</body></html>\n` : `<?xml version="1.0" encoding="UTF-8"?>\n${block}\n`);
}, { maxBytes: 8 * 1024 * 1024 });
