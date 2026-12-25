/** What a key press sends the program, or `undefined` for text the input element delivers itself. */
export const bytesFor = (
  event: Pick<KeyboardEvent, "key" | "ctrlKey" | "altKey" | "shiftKey" | "metaKey">,
  appCursor: boolean,
): string | undefined => {
  const { altKey, ctrlKey, key, metaKey, shiftKey } = event;
  if (metaKey) return undefined;
  const modifier = 1 + (shiftKey ? 1 : 0) + (altKey ? 2 : 0) + (ctrlKey ? 4 : 0);
  const arrow = ({ ArrowUp: "A", ArrowDown: "B", ArrowRight: "C", ArrowLeft: "D", Home: "H", End: "F" } as Record<string, string>)[key];
  if (arrow !== undefined) return modifier > 1 ? `\x1b[1;${modifier}${arrow}` : `\x1b${appCursor ? "O" : "["}${arrow}`;
  const tilde = ({ Insert: 2, Delete: 3, PageUp: 5, PageDown: 6, F5: 15, F6: 17, F7: 18, F8: 19, F9: 20, F10: 21, F11: 23, F12: 24 } as Record<string, number>)[key];
  if (tilde !== undefined) return `\x1b[${tilde}${modifier > 1 ? `;${modifier}` : ""}~`;
  const early = /^F([1-4])$/.exec(key);
  if (early !== null) return modifier > 1 ? `\x1b[1;${modifier}${"PQRS"[Number(early[1]) - 1]}` : `\x1bO${"PQRS"[Number(early[1]) - 1]}`;
  const escape = altKey ? "\x1b" : "";
  switch (key) {
    case "Enter":
      return `${escape}\r`;
    case "Backspace":
      return `${escape}${ctrlKey ? "\b" : "\x7f"}`;
    case "Tab":
      return shiftKey ? "\x1b[Z" : "\t";
    case "Escape":
      return `${escape}\x1b`;
  }
  if (ctrlKey && key.length === 1) {
    const code = key.toUpperCase().charCodeAt(0);
    if (key === " " || key === "@") return `${escape}\0`;
    if (code >= 0x41 && code <= 0x5f) return escape + String.fromCharCode(code - 0x40);
    return undefined;
  }
  return altKey && key.length === 1 ? `\x1b${key}` : undefined;
};
