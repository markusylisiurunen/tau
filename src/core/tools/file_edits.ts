export function replaceExactText(content: string, oldText: string, newText: string): string {
  const first = content.indexOf(oldText);
  if (!oldText || first === -1) {
    const trimmed = oldText.trim();
    const hint =
      trimmed && trimmed !== oldText && content.includes(trimmed)
        ? " Check leading and trailing whitespace."
        : "";
    throw Object.assign(
      new Error(`oldText did not match. Read the current file and copy the text exactly.${hint}`),
      { code: "edit_no_match" },
    );
  }
  // Overlapping occurrences count too, so `ana` in `banana` is ambiguous. One more match
  // settles it, and counting the rest could scan repetitive text many times.
  if (content.indexOf(oldText, first + 1) !== -1) {
    throw Object.assign(
      new Error("oldText matched more than once. Include more surrounding text."),
      { code: "edit_ambiguous" },
    );
  }
  return content.slice(0, first) + newText + content.slice(first + oldText.length);
}
