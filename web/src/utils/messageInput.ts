import type { KeyboardEvent } from "react";

export const MESSAGE_SHORTCUTS = "(Enter) · New line (Shift+Enter)";

export function submitOnEnter(
  event: KeyboardEvent<HTMLTextAreaElement>,
  submit: () => Promise<void>,
): void {
  if (event.key !== "Enter" || event.shiftKey || event.altKey) return;

  // Some IMEs clear isComposing before the keydown that confirms a candidate.
  if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)
    return;

  event.preventDefault();
  if (!event.repeat) void submit();
}
