export function keepDialogFocus(event: KeyboardEvent, panel: HTMLElement) {
  if (event.key !== 'Tab') return;
  const controls = [...panel.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled)')]
    .filter((element) => !element.closest('[hidden]'));
  const current = controls.indexOf(document.activeElement as HTMLElement);
  if (!controls.length || current === -1 || current === (event.shiftKey ? 0 : controls.length - 1)) {
    event.preventDefault();
    controls[event.shiftKey ? controls.length - 1 : 0]?.focus({ preventScroll: true });
  }
}
