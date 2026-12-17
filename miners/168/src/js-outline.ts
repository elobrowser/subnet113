// A shallow reading of JavaScript source: where its brackets, literals and
// words are, not what they mean. It answers the few structural questions the
// SDK has about a script without carrying a parser.

export type OutlineFault = { offset: number; reason: string };

type Word = { kind: "word"; text: string; at: number };
type Mark = { kind: "mark"; text: string; at: number };
type Value = { kind: "value"; at: number };
type Token = Word | Mark | Value;

type Frame = {
  open: string;
  at: number;
  // What the last token before this bracket was, kept for `(`.
  lead?: Token;
  leadBefore?: Token;
  // For `{`: the body of a function, where `return` belongs to it.
  body?: boolean;
  // For `${`: resume the template when it closes.
  template?: boolean;
};

export type Outline = {
  fault: OutlineFault | null;
  /** A `return` that no function body encloses. */
  looseReturn: boolean;
  /** Offsets where a new top-level statement may begin. */
  seams: number[];
};

const CLOSERS: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
const GUARDS = new Set(["if", "for", "while", "switch", "catch", "with"]);
// After these words a slash starts a regular expression, not a division.
const OPERAND_WORDS = new Set([
  "return", "typeof", "instanceof", "in", "of", "new", "delete", "void",
  "throw", "case", "do", "else", "yield", "await",
]);
const WORD_START = /[\p{ID_Start}$_\\]/u;
const WORD_PART = /[\p{ID_Continue}$‌‍\\]/u;

export function outline(source: string): Outline {
  const frames: Frame[] = [];
  const seams: number[] = [0];
  let fault: OutlineFault | null = null;
  let looseReturn = false;
  let last: Token | undefined;
  let beforeLast: Token | undefined;
  let pendingReturn: Word | undefined;
  let index = 0;
  const length = source.length;

  const note = (token: Token) => {
    if (pendingReturn) {
      // `{ return: 1 }` names a property.
      if (!(token.kind === "mark" && token.text === ":")) looseReturn = true;
      pendingReturn = undefined;
    }
    beforeLast = last;
    last = token;
  };
  const fail = (offset: number, reason: string) => {
    fault ??= { offset, reason };
    index = length;
  };
  const slashStartsPattern = () => {
    if (!last) return true;
    if (last.kind === "value") return false;
    if (last.kind === "word") return OPERAND_WORDS.has(last.text);
    return last.text !== ")" && last.text !== "]" && last.text !== "}";
  };
  const quoted = (quote: string) => {
    const at = index++;
    for (; index < length; index++) {
      const char = source[index];
      if (char === "\\") index++;
      else if (char === quote) return void (index++, note({ kind: "value", at }));
      else if (char === "\n") break;
    }
    fail(at, "unterminated string");
  };
  // From just inside a template: stop after its end, or after a `${`.
  const template = (at: number) => {
    for (; index < length; index++) {
      const char = source[index];
      if (char === "\\") index++;
      else if (char === "`") return void (index++, note({ kind: "value", at }));
      else if (char === "$" && source[index + 1] === "{") {
        frames.push({ open: "{", at: index + 1, template: true });
        index += 2;
        last = undefined;
        return;
      }
    }
    fail(at, "unterminated template");
  };
  const pattern = () => {
    const at = index++;
    let inClass = false;
    for (; index < length; index++) {
      const char = source[index];
      if (char === "\\") index++;
      else if (char === "\n") break;
      else if (char === "[") inClass = true;
      else if (char === "]") inClass = false;
      else if (char === "/" && !inClass) {
        index++;
        while (index < length && WORD_PART.test(source[index]!)) index++;
        return void note({ kind: "value", at });
      }
    }
    fail(at, "unterminated regular expression");
  };

  while (index < length) {
    const char = source[index]!;
    if (char === "\n") {
      if (!frames.length) seams.push(index + 1);
      index++;
    } else if (char === " " || char === "\t" || char === "\r") index++;
    else if (char === "/" && source[index + 1] === "/") {
      const end = source.indexOf("\n", index);
      index = end < 0 ? length : end;
    } else if (char === "/" && source[index + 1] === "*") {
      const end = source.indexOf("*/", index + 2);
      if (end < 0) fail(index, "unterminated comment");
      else index = end + 2;
    } else if (char === '"' || char === "'") quoted(char);
    else if (char === "`") {
      const at = index++;
      template(at);
    } else if (char === "/" && slashStartsPattern()) pattern();
    else if (char === "(" || char === "[" || char === "{") {
      const frame: Frame = { open: char, at: index, lead: last, leadBefore: beforeLast };
      if (char === "{" && last?.kind === "mark") {
        if (last.text === "=>") frame.body = true;
        else if (last.text === ")") {
          const group = (last as Mark & { group?: Frame }).group;
          const lead = group?.lead;
          const guard = lead?.kind === "word" &&
            (GUARDS.has(lead.text) ||
              (lead.text === "await" && group?.leadBefore?.kind === "word" &&
                group.leadBefore.text === "for"));
          frame.body = !guard;
        }
      }
      frames.push(frame);
      note({ kind: "mark", text: char, at: index });
      index++;
    } else if (char === ")" || char === "]" || char === "}") {
      const frame = frames.pop();
      if (!frame || CLOSERS[frame.open] !== char) {
        if (frame) frames.push(frame);
        fail(index, `unexpected ${char}`);
        break;
      }
      const at = index++;
      if (frame.template) template(frame.at - 1);
      else {
        const mark: Mark & { group?: Frame } = { kind: "mark", text: char, at };
        if (char === ")") mark.group = frame;
        note(mark);
      }
    } else if (WORD_START.test(char)) {
      const at = index++;
      while (index < length && WORD_PART.test(source[index]!)) index++;
      const word: Word = { kind: "word", text: source.slice(at, index), at };
      const member = last?.kind === "mark" && (last.text === "." || last.text === "?.");
      note(word);
      if (word.text === "return" && !member && !frames.some((frame) => frame.body))
        pendingReturn = word;
    } else if (char >= "0" && char <= "9") {
      const at = index++;
      while (index < length && /[\w.]/.test(source[index]!)) index++;
      note({ kind: "value", at });
    } else {
      const at = index;
      let text = char;
      if (char === "=" && source[index + 1] === ">") text = "=>";
      else if (char === "?" && source[index + 1] === "." && !/\d/.test(source[index + 2] ?? "")) text = "?.";
      index += text.length;
      note({ kind: "mark", text, at });
      if (text === ";" && !frames.length) seams.push(index);
    }
  }
  if (pendingReturn) looseReturn = true;
  if (!fault && frames.length) {
    const open = frames[frames.length - 1]!;
    fault = { offset: open.at, reason: `unclosed ${open.open}` };
  }
  return { fault, looseReturn: !fault && looseReturn, seams };
}

/** Line (1-based) and column (0-based) of an offset. */
export function positionOf(source: string, offset: number) {
  let line = 1;
  let start = 0;
  for (let at = source.indexOf("\n"); at >= 0 && at < offset; at = source.indexOf("\n", at + 1)) {
    line++;
    start = at + 1;
  }
  return { line, column: offset - start };
}
