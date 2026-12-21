import type { KeyboardEvent } from "react";

function touchFirst(): boolean {
  return window.matchMedia("(pointer: coarse)").matches;
}

export function messageShortcuts(): string {
  return touchFirst()
    ? "(Ctrl/Cmd+Enter) · New line (Enter)"
    : "(Enter) · New line (Shift+Enter)";
}

export function submitOnEnter(
  event: KeyboardEvent<HTMLTextAreaElement>,
  submit: () => Promise<void>,
): void {
  if (event.key !== "Enter" || event.shiftKey || event.altKey) return;

  // Some IMEs clear isComposing before the keydown that confirms a candidate.
  if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)
    return;

  if (!event.ctrlKey && !event.metaKey && touchFirst()) return;

  event.preventDefault();
  if (!event.repeat) void submit();
}
