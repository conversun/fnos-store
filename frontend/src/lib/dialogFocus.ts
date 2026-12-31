// Start on the dialog itself. Enter must never imply consent or dismissal.
export function focusDialog(event: Event) {
  if (event.target instanceof HTMLElement) {
    event.preventDefault();
    event.target.focus({ preventScroll: true });
  }
}
