const quotes = new Set(["'", '"', "`"]);
const openingDelimiter = { ")": "(", "]": "[", "}": "{", ">": "<" };

function isEscaped(line, index) {
  let backslashes = 0;
  while (index > 0 && line[--index] === "\\") backslashes++;
  return backslashes % 2 === 1;
}

function regularExpressionEnds(line, start, end) {
  // For each suffix, find its closing slash when starting outside a character
  // class. The in-class state only needs the next two offsets for escapes.
  const outsideClass = new Int32Array(end - start + 2).fill(-1);
  let insideNext = -1;
  let insideAfterNext = -1;
  for (let index = end - 1; index > start; index--) {
    const offset = index - start;
    outsideClass[offset] = outsideClass[offset + 1];
    let inside = insideNext;
    switch (line[index]) {
      case "\\":
        outsideClass[offset] = outsideClass[offset + 2];
        inside = insideAfterNext;
        break;
      case "[":
        outsideClass[offset] = insideNext;
        break;
      case "]":
        inside = outsideClass[offset + 1];
        break;
      case "/":
        outsideClass[offset] = index;
        break;
    }
    insideAfterNext = insideNext;
    insideNext = inside;
  }
  return (opener) => outsideClass[opener - start + 1];
}

function quoteBefore(line, end, encoding) {
  let active = null;
  let expressionEnd;
  for (let index = 0; index < end; index++) {
    const character = line[index];
    // Quotes inside a preceding regexp literal are not string delimiters. Only
    // skip a complete literal in a position where an expression can begin.
    if (!active && character === "/" && encoding !== "html") {
      let preceding = index - 1;
      while (preceding >= 0 && /\s/.test(line[preceding])) preceding--;
      if (
        preceding < 0 ||
        /[=(:,[!&|?;{}]/.test(line[preceding]) ||
        /\b(?:return|yield|throw)$/.test(line.slice(Math.max(0, preceding - 6), preceding + 1))
      ) {
        expressionEnd ??= regularExpressionEnds(line, index, end);
        const literalEnd = expressionEnd(index);
        if (literalEnd >= 0) {
          index = literalEnd;
          continue;
        }
      }
    }
    if (!quotes.has(character) || (encoding !== "html" && isEscaped(line, index))) continue;
    if (active) {
      if (character === active.character) active = null;
    } else {
      // Contractions and possessives in prose do not open a quoted path.
      if (
        character === "'" &&
        /\w/.test(line[index - 1] ?? "") &&
        /[\w\s]/.test(line[index + 1] ?? "")
      ) {
        continue;
      }
      active = { character, index };
    }
  }
  return active;
}

// The rightmost valid span wins. Grow the suffix once, so thousands of
// earlier paths on a single line do not each rescan the text to the caret.
function latestContext(
  line,
  starts,
  { allowSpaces = false, encoding = "backslash" } = {},
  previous = null,
) {
  const closedQuotes = new Set();
  const unmatchedClosers = { "(": 0, "[": 0, "{": 0, "<": 0 };
  let bare = true;
  let interpolation = false;
  let cursor = line.length;
  let preceding = cursor;
  for (let index = starts.length - 1; index >= 0; index--) {
    const start = starts[index];
    if (previous && start <= previous.start) break;
    while (cursor > start) {
      const character = line[--cursor];
      // C0 invalidates this span and every earlier one. DEL and C1 are legal.
      if (line.charCodeAt(cursor) < 32) return previous;
      if (quotes.has(character)) {
        bare = false;
        if (encoding === "html" || !isEscaped(line, cursor)) closedQuotes.add(character);
      }
      // Reading right to left, an opener consumes one closer of its own type.
      // Only a closer left over at the start can close a path's outer wrapper.
      const opener = openingDelimiter[character];
      if (opener) unmatchedClosers[opener]++;
      else if (unmatchedClosers[character] > 0) unmatchedClosers[character]--;
      if (line.startsWith("${", cursor) && !isEscaped(line, cursor)) interpolation = true;
      if (/[;<>]/.test(character) || (!allowSpaces && /\s/.test(character))) bare = false;
    }

    const quote = line[start - 1];
    if (quotes.has(quote)) {
      if (
        closedQuotes.has(quote) ||
        (quote === "`" && interpolation) ||
        (encoding !== "html" && isEscaped(line, start - 1))
      )
        continue;
    } else {
      if (!bare) continue;
      preceding = Math.min(preceding, start - 1);
      while (preceding >= 0 && /\s/.test(line[preceding])) preceding--;
      if (unmatchedClosers[line[preceding]] > 0) continue;
    }

    const active = quoteBefore(line, start, encoding);
    if (active) {
      if (active.index === start - 1)
        return { pathPrefix: line.slice(start), start, quoted: true, quote };
      // Only a marker immediately after this opening quote can own the string.
      while (index > 0 && starts[index - 1] > active.index + 1) index--;
    } else if (!quotes.has(quote)) {
      return { pathPrefix: line.slice(start), start, quoted: false };
    }
  }
  return previous;
}

function relativePathContext(line) {
  const expression = /(?:^|[\s'"`([{=,;:<>])(\.{1,2}[/\\])/g;
  const starts = [];
  for (const match of line.matchAll(expression))
    starts.push(match.index + match[0].length - match[1].length);
  return latestContext(line, starts, { allowSpaces: true });
}

function scopePathContext(line, prefixes, options) {
  let context = null;
  for (const prefix of prefixes) {
    try {
      const starts = [];
      for (const match of line.matchAll(new RegExp(prefix, "gi")))
        starts.push(match.index + match[0].length);
      context = latestContext(line, starts, options, context);
    } catch (error) {
      console.warn(`fuzzy-files: Invalid path prefix expression ${prefix}`, error);
    }
  }
  return context;
}

module.exports = { relativePathContext, scopePathContext };
