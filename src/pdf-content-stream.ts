// ── PDF Content Stream Parser & Text Removal ─────────────────────────────────
// Tokenizes and parses raw PDF content streams, resolves text positions,
// and removes/zeroes out text operators matched by coordinate.

/* ── Token types ── */

interface NumberToken { type: "number"; value: number; raw: string }
interface NameToken { type: "name"; value: string; raw: string }
interface LiteralStringToken { type: "string"; value: string; raw: string }
interface HexStringToken { type: "hexstring"; value: string; raw: string }
interface ArrayOpenToken { type: "arrayOpen"; raw: string }
interface ArrayCloseToken { type: "arrayClose"; raw: string }
interface OperatorToken { type: "operator"; value: string; raw: string }
interface DictToken { type: "dict"; raw: string }

/** `start` is where the token begins in the stream. */
type Token = { start: number } & (
  | NumberToken | NameToken | LiteralStringToken | HexStringToken
  | ArrayOpenToken | ArrayCloseToken | OperatorToken | DictToken);

/* ── Instruction = operands + operator ── */

export interface Instruction {
  operands: Token[];
  operator: string;
  /** Byte offset range in the original stream text [start, end) */
  startOffset: number;
  endOffset: number;
}

/* ── Edit descriptor ── */

export interface TextEditPosition {
  pdfX: number;
  pdfY: number;
  /** Tolerance in PDF user-space units for coordinate matching */
  tolerance?: number;
  /** Length of the text along its baseline: text that starts within it is matched too. */
  width?: number;
  /** Baseline direction as a unit vector; left to right when omitted. */
  direction?: [number, number];
}

/* ── Tokenizer ── */

export function tokenize(stream: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const len = stream.length;

  while (i < len) {
    const ch = stream[i];

    // Skip whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\0" || ch === "\f") {
      i++;
      continue;
    }

    // Skip comments
    if (ch === "%") {
      while (i < len && stream[i] !== "\n" && stream[i] !== "\r") i++;
      continue;
    }

    // Literal string (...)
    if (ch === "(") {
      const start = i;
      i++; // skip opening (
      let depth = 1;
      let value = "";
      while (i < len && depth > 0) {
        if (stream[i] === "\\") {
          i++;
          if (i < len) {
            const esc = stream[i];
            if (esc === "n") value += "\n";
            else if (esc === "r") value += "\r";
            else if (esc === "t") value += "\t";
            else if (esc === "b") value += "\b";
            else if (esc === "f") value += "\f";
            else if (esc === "(") value += "(";
            else if (esc === ")") value += ")";
            else if (esc === "\\") value += "\\";
            else if (esc >= "0" && esc <= "7") {
              // Octal escape
              let octal = esc;
              if (i + 1 < len && stream[i + 1] >= "0" && stream[i + 1] <= "7") {
                octal += stream[++i];
                if (i + 1 < len && stream[i + 1] >= "0" && stream[i + 1] <= "7") {
                  octal += stream[++i];
                }
              }
              value += String.fromCharCode(parseInt(octal, 8));
            } else {
              value += esc;
            }
          }
        } else if (stream[i] === "(") {
          depth++;
          value += "(";
        } else if (stream[i] === ")") {
          depth--;
          if (depth > 0) value += ")";
        } else {
          value += stream[i];
        }
        i++;
      }
      tokens.push({ type: "string", value, raw: stream.slice(start, i), start });
      continue;
    }

    // Dictionary delimiters, as in "/Span <</MCID 0>> BDC"
    if ((ch === "<" || ch === ">") && stream[i + 1] === ch) {
      tokens.push({ type: "dict", raw: ch + ch, start: i });
      i += 2;
      continue;
    }

    // Hex string <...>
    if (ch === "<" && (i + 1 >= len || stream[i + 1] !== "<")) {
      const start = i;
      i++; // skip <
      let hex = "";
      while (i < len && stream[i] !== ">") {
        if (stream[i] !== " " && stream[i] !== "\t" && stream[i] !== "\r" && stream[i] !== "\n") {
          hex += stream[i];
        }
        i++;
      }
      if (i < len) i++; // skip >
      tokens.push({ type: "hexstring", value: hex, raw: stream.slice(start, i), start });
      continue;
    }

    // Array delimiters
    if (ch === "[") {
      tokens.push({ type: "arrayOpen", raw: "[", start: i });
      i++;
      continue;
    }
    if (ch === "]") {
      tokens.push({ type: "arrayClose", raw: "]", start: i });
      i++;
      continue;
    }

    // Name /...
    if (ch === "/") {
      const start = i;
      i++; // skip /
      while (i < len && !isDelimiterOrWhitespace(stream[i])) i++;
      const name = stream.slice(start + 1, i);
      tokens.push({ type: "name", value: name, raw: stream.slice(start, i), start });
      continue;
    }

    // Number or operator
    if (ch === "-" || ch === "+" || ch === "." || (ch >= "0" && ch <= "9")) {
      const start = i;
      // Try to parse as number
      if (ch === "-" || ch === "+") i++;
      let hasDigit = false;
      let hasDot = false;
      while (i < len && ((stream[i] >= "0" && stream[i] <= "9") || (stream[i] === "." && !hasDot))) {
        if (stream[i] === ".") hasDot = true;
        else hasDigit = true;
        i++;
      }
      const raw = stream.slice(start, i);
      if (hasDigit) {
        tokens.push({ type: "number", value: parseFloat(raw), raw, start });
        continue;
      }
      // Not a valid number — treat as operator
      i = start;
    }

    // Operator (alphabetic keyword or remaining chars)
    {
      const start = i;
      // PDF operators are alphabetic keywords or special chars like * ' "
      if ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "'" || ch === '"' || ch === "*") {
        while (i < len && !isDelimiterOrWhitespace(stream[i]) && stream[i] !== "/" && stream[i] !== "(" && stream[i] !== "<" && stream[i] !== "[" && stream[i] !== "]") {
          i++;
        }
      } else {
        i++;
      }
      const raw = stream.slice(start, i);
      tokens.push({ type: "operator", value: raw, raw, start });
      // The bytes of an inline image are not PDF syntax.
      if (raw === "ID") {
        const end = /[\s\0]EI(?=[\s\0]+(?:[\w/[(<'"%.+-]|$)|$)/g;
        end.lastIndex = i;
        i = end.exec(stream)?.index ?? len;
      }
    }
  }

  return tokens;
}

function isDelimiterOrWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\n"
    || ch === "\0" || ch === "\f"
    || ch === "(" || ch === ")" || ch === "<" || ch === ">"
    || ch === "[" || ch === "]" || ch === "/" || ch === "%";
}

/* ── Parser: group tokens into instructions ── */

const PDF_OPERATORS = new Set([
  // Graphics state
  "q", "Q", "cm", "w", "J", "j", "M", "d", "ri", "i", "gs",
  // Path
  "m", "l", "c", "v", "y", "h", "re",
  // Path painting
  "S", "s", "f", "F", "f*", "B", "B*", "b", "b*", "n",
  // Clipping
  "W", "W*",
  // Text state
  "Tc", "Tw", "Tz", "TL", "Tf", "Tr", "Ts",
  // Text objects
  "BT", "ET",
  // Text positioning
  "Td", "TD", "Tm", "T*",
  // Text showing
  "Tj", "TJ", "'", '"',
  // Color
  "CS", "cs", "SC", "SCN", "sc", "scn", "G", "g", "RG", "rg", "K", "k",
  // XObject
  "Do", "sh",
  // Inline image
  "BI", "ID", "EI",
  // Marked content
  "BMC", "BDC", "EMC", "MP", "DP",
  // Compatibility
  "BX", "EX",
  // Type 3 font
  "d0", "d1",
]);

export function parse(tokens: Token[]): Instruction[] {
  const instructions: Instruction[] = [];
  let operands: Token[] = [];
  let startIdx = 0;

  // Track character positions for offset mapping
  // We use token index ranges for simplicity in replacement
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.type === "operator" && PDF_OPERATORS.has(tok.value)) {
      instructions.push({
        operands: [...operands],
        operator: tok.value,
        startOffset: startIdx,
        endOffset: i,
      });
      operands = [];
      startIdx = i + 1;
    } else {
      operands.push(tok);
    }
  }

  return instructions;
}

/* ── Text position resolver ── */

interface ResolvedTextItem {
  /** PDF user-space X */
  x: number;
  /** PDF user-space Y */
  y: number;
  /** The instruction index in the instructions array */
  instructionIndex: number;
  /** The operator (Tj, TJ, ', ") */
  operator: string;
  /** Font size in points */
  fontSize: number;
  /** Font name */
  fontName: string;
}

// Multiply two 2D affine matrices [a,b,c,d,e,f]
function mulMat(a: number[], b: number[]): number[] {
  return [
    a[0]*b[0] + a[1]*b[2],
    a[0]*b[1] + a[1]*b[3],
    a[2]*b[0] + a[3]*b[2],
    a[2]*b[1] + a[3]*b[3],
    a[4]*b[0] + a[5]*b[2] + b[4],
    a[4]*b[1] + a[5]*b[3] + b[5],
  ];
}

export function resolveTextPositions(instructions: Instruction[]): ResolvedTextItem[] {
  const items: ResolvedTextItem[] = [];

  // CTM tracking (cm, q, Q)
  let ctm = [1, 0, 0, 1, 0, 0];
  const ctmStack: number[][] = [];

  // Text matrix: [a, b, c, d, e, f] — identity initially
  let tm = [1, 0, 0, 1, 0, 0];
  let tlm = [1, 0, 0, 1, 0, 0]; // text line matrix
  let leading = 0;
  let fontSize = 12;
  let fontName = "";
  let inBT = false;

  for (let idx = 0; idx < instructions.length; idx++) {
    const instr = instructions[idx];
    const op = instr.operator;
    const ops = instr.operands;

    // Graphics state stack
    if (op === "q") {
      ctmStack.push([...ctm]);
      continue;
    }
    if (op === "Q") {
      if (ctmStack.length > 0) ctm = ctmStack.pop()!;
      continue;
    }

    // Concatenate matrix to CTM
    if (op === "cm" && ops.length >= 6) {
      const nums = ops.filter(o => o.type === "number").map(o => (o as NumberToken).value);
      if (nums.length >= 6) {
        ctm = mulMat(nums.slice(0, 6), ctm);
      }
      continue;
    }

    if (op === "BT") {
      inBT = true;
      tm = [1, 0, 0, 1, 0, 0];
      tlm = [1, 0, 0, 1, 0, 0];
      continue;
    }
    if (op === "ET") {
      inBT = false;
      continue;
    }

    if (op === "TL" && ops[0]?.type === "number") {
      leading = ops[0].value;
      continue;
    }

    if (!inBT) continue;

    if (op === "Tf" && ops.length >= 2) {
      fontName = ops[0].type === "name" ? ops[0].value : "";
      fontSize = ops[1].type === "number" ? ops[1].value : fontSize;
      continue;
    }

    if (op === "Tm" && ops.length >= 6) {
      const nums = ops.filter(o => o.type === "number").map(o => (o as NumberToken).value);
      if (nums.length >= 6) {
        tm = [...nums.slice(0, 6)];
        tlm = [...tm];
      }
      continue;
    }

    if ((op === "Td" || op === "TD") && ops.length >= 2) {
      const tx = ops[0].type === "number" ? (ops[0] as NumberToken).value : 0;
      const ty = ops[1].type === "number" ? (ops[1] as NumberToken).value : 0;
      // Translate the text line matrix
      tlm = [tlm[0], tlm[1], tlm[2], tlm[3], tlm[0] * tx + tlm[2] * ty + tlm[4], tlm[1] * tx + tlm[3] * ty + tlm[5]];
      tm = [...tlm];
      if (op === "TD") leading = -ty;
      continue;
    }

    if (op === "T*" || op === "'" || op === '"') {
      // Move to the start of the next line
      tlm = [tlm[0], tlm[1], tlm[2], tlm[3], tlm[4] - tlm[2] * leading, tlm[5] - tlm[3] * leading];
      tm = [...tlm];
      if (op === "T*") continue;
    }

    // Text showing operators — transform text position through CTM to get page-space coords
    if (op === "Tj" || op === "TJ" || op === "'" || op === '"') {
      const pageX = tm[4] * ctm[0] + tm[5] * ctm[2] + ctm[4];
      const pageY = tm[4] * ctm[1] + tm[5] * ctm[3] + ctm[5];
      items.push({
        x: pageX,
        y: pageY,
        instructionIndex: idx,
        operator: op,
        fontSize: Math.abs(fontSize * tm[3]) || Math.abs(fontSize * tm[0]) || fontSize,
        fontName,
      });
    }
  }

  return items;
}

/* ── Text removal ── */

/**
 * Empties the text operators that start on the given stretches of text. Everything
 * else in the stream stays as it was. `found` holds the edits that matched something.
 */
export function removeTextFromStream(streamText: string, edits: TextEditPosition[]): { text: string; found: Set<TextEditPosition> } {
  const found = new Set<TextEditPosition>();
  if (edits.length === 0) return { text: streamText, found };

  const instructions = parse(tokenize(streamText));
  const strings = new Set<Token>();
  for (const item of resolveTextPositions(instructions)) {
    for (const edit of edits) {
      const tolerance = edit.tolerance ?? 2.0;
      const [ux, uy] = edit.direction ?? [1, 0];
      const dx = item.x - edit.pdfX, dy = item.y - edit.pdfY;
      const along = dx * ux + dy * uy, across = dy * ux - dx * uy;
      if (Math.abs(across) >= tolerance || along <= -tolerance) continue;
      if (along >= Math.max(tolerance, (edit.width ?? 0) - 0.5)) continue;
      found.add(edit);
      for (const op of instructions[item.instructionIndex].operands) {
        if (op.type === "string" || op.type === "hexstring") strings.add(op);
      }
    }
  }

  let text = "", at = 0;
  for (const token of [...strings].sort((a, b) => a.start - b.start)) {
    text += streamText.slice(at, token.start) + "()";
    at = token.start + token.raw.length;
  }
  return { text: text + streamText.slice(at), found };
}

/** How far a stream's q and Q operators are from balancing: the deepest dip below zero, and the end depth. */
export function saveDepth(streamText: string): { lowest: number; end: number } {
  let end = 0, lowest = 0;
  for (const token of tokenize(streamText)) {
    if (token.type !== "operator") continue;
    if (token.value === "q") end++;
    else if (token.value === "Q") lowest = Math.min(lowest, --end);
  }
  return { lowest, end };
}

/** Every name a stream mentions, so also every resource it can use. */
export function namesInStream(streamText: string): Set<string> {
  return new Set(tokenize(streamText).flatMap(token => token.type === "name" ? [token.value] : []));
}
