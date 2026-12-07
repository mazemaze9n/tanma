import { el } from "./dom";

/** The short-lived status message at the bottom of the overlay layer (created on first use). */
export class Toaster {
  private toastEl: HTMLElement | null = null;
  private toastTimer = 0;

  constructor(private layer: HTMLElement) {}

  show(msg: string): void {
    if (!this.toastEl) {
      this.toastEl = el("div", { class: "tnm-toast" });
      this.layer.append(this.toastEl);
    }
    this.toastEl.textContent = msg;
    this.toastEl.style.display = "";
    clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => {
      if (this.toastEl) this.toastEl.style.display = "none";
    }, 3500);
  }
}
