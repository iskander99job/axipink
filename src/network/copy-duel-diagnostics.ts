export class CopyDuelDiagnostics {
  private readonly button = document.querySelector<HTMLButtonElement>('#battle-copy-diagnostics')!;
  private readonly status = document.querySelector<HTMLOutputElement>('#battle-diagnostics-status')!;
  private readonly text = document.querySelector<HTMLTextAreaElement>('#battle-diagnostics-text')!;
  private disposed = false;

  constructor(private readonly report: () => string) {
    this.button.onclick = () => { void this.copy(); };
  }

  show() { if (this.button.hidden) this.button.hidden = false; }

  private async copy() {
    const report = this.report();
    try {
      await navigator.clipboard.writeText(report);
      if (this.disposed) return;
      this.text.hidden = true;
      this.status.textContent = 'Диагностика скопирована.';
    } catch {
      if (this.disposed) return;
      this.status.textContent = 'Выделите и скопируйте отчёт вручную.';
      this.text.value = report;
      this.text.hidden = false;
      this.text.focus({ preventScroll: true });
      this.text.select();
    }
  }

  dispose() {
    this.disposed = true;
    this.button.onclick = null;
    this.button.hidden = this.text.hidden = true;
    this.text.value = this.status.textContent = '';
  }
}
