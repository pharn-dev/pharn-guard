/** One command of a script, and the operator that stands before it (`""` for the first). */
export interface ScriptStep {
  command: string;
  after: string;
}

/** A script split into commands as a shell splits it (`splitScript`). */
export interface ScriptSplit {
  /** The commands, each trimmed and with its blanks collapsed; empty ones are dropped. */
  commands: string[];
  /** The operators that end the commands: `;`, `&&`, `||`, `|`, `&` and a line feed as `\n`. */
  operators: string[];
  /** A `` ` `` or `$(` outside single quotes: a command substitution. */
  substitution: boolean;
  /** The commands again, each as written (a line feed inside quotes is kept) and with the operator before it. */
  steps: ScriptStep[];
}

/**
 * A script split into commands outside single and double quotes, as a shell reads it: a `\` escapes the next character
 * outside single quotes, a `#` that starts a word cuts the rest of its line, and `;`, `&&`, `||`, `|`, a single `&` and
 * a line feed end a command. `>&` and `<&` are redirections, not operators (CORE-1291, fifth review of #447: a `#`
 * inside quotes is no comment). One pass, linear in the value.
 */
export function splitScript(value: string): ScriptSplit {
  const commands: string[] = [];
  const operators: string[] = [];
  const steps: ScriptStep[] = [];
  let substitution = false;
  let current = "";
  /** The last character of `current` (a `\` for an escaped one), kept apart so that no step reads the whole text again. */
  let last = "";
  let quote = "";
  let after = "";
  const add = (text: string) => {
    current += text;
    last = text.charAt(text.length - 1);
  };
  const end = (operator: string) => {
    const text = current.trim();
    const command = text.replace(/\s+/g, " ");
    if (command !== "") {
      commands.push(command);
      steps.push({ command: text, after });
    }
    // A line feed after an operator is a line break: the operator still stands before the next command.
    if (command !== "" || operator !== "\n") after = operator;
    operators.push(operator);
    current = "";
    last = "";
  };
  for (let i = 0; i < value.length; i++) {
    const c = value.charAt(i);
    if (quote === "'") {
      add(c);
      if (c === "'") quote = "";
      continue;
    }
    if (c === "\\") {
      // An escaped blank or `>` is part of a word: a `#` after it starts no comment, and an `&` ends the command. An
      // escaped line feed is dropped by the shell, so what stands before it counts.
      const next = value.charAt(i + 1);
      const before = last;
      add(c + next);
      last = next === "\n" ? before : c;
      i++;
      continue;
    }
    if (c === "`" || (c === "$" && value.charAt(i + 1) === "(")) substitution = true;
    if (quote === '"') {
      add(c);
      if (c === '"') quote = "";
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      add(c);
    } else if (c === "#" && (last === "" || /\s/.test(last))) {
      while (i + 1 < value.length && value.charAt(i + 1) !== "\n") i++;
    } else if (c === "\n" || c === ";") {
      end(c === "\n" ? "\n" : ";");
    } else if (c === "&" || c === "|") {
      if (c === "&" && (last === ">" || last === "<")) {
        add(c);
      } else if (value.charAt(i + 1) === c) {
        end(c + c);
        i++;
      } else {
        end(c);
      }
    } else {
      add(c);
    }
  }
  end("");
  operators.pop();
  return { commands, operators, substitution, steps };
}

/**
 * The words of one command: split at blanks and round brackets outside quotes, with the quotes taken off. A redirection and
 * the file it names are left out (`lint >/dev/null 2>&1` is `lint`).
 */
export function commandWords(command: string): string[] {
  const words: string[] = [];
  let word = "";
  let begun = false;
  let quote = "";
  /** Whether the word being read is the file of a redirection. */
  let target = false;
  const end = () => {
    if (begun && !target) words.push(word);
    if (begun) target = false;
    word = "";
    begun = false;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command.charAt(i);
    if (quote !== "") {
      if (c === quote) {
        quote = "";
      } else if (c === "\\" && quote === '"' && /["\\$`]/.test(command.charAt(i + 1))) {
        word += command.charAt(i + 1);
        i++;
      } else {
        word += c;
      }
    } else if (c === "'" || c === '"') {
      quote = c;
      begun = true;
    } else if (c === "\\" && i + 1 < command.length) {
      word += command.charAt(i + 1);
      begun = true;
      i++;
    } else if (/[\s()]/.test(c)) {
      end();
    } else if (c === ">" || c === "<") {
      // `2>` : the number belongs to the redirection.
      if (/^\d+$/.test(word)) begun = false;
      end();
      while (/[<>&|]/.test(command.charAt(i + 1))) i++;
      target = true;
    } else {
      word += c;
      begun = true;
    }
  }
  end();
  return words;
}

/** How many round brackets a command opens and closes outside quotes. */
export function brackets(command: string): { opened: number; closed: number } {
  let opened = 0;
  let closed = 0;
  let quote = "";
  for (let i = 0; i < command.length; i++) {
    const c = command.charAt(i);
    if (c === "\\" && quote !== "'") i++;
    else if (quote !== "") quote = c === quote ? "" : quote;
    else if (c === "'" || c === '"') quote = c;
    else if (c === "(") opened += 1;
    else if (c === ")") closed += 1;
  }
  return { opened, closed };
}
