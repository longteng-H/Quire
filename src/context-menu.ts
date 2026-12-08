/**
 * The themed context menu. There is one implementation for the file tree and
 * for the editor: the WebView's own menu cannot be styled, and every entry it
 * offers has to exist here as well, otherwise right-clicking in the document
 * would be a step backwards from the Qt build.
 */

export interface MenuAction {
  label: string;
  /** Shortcut shown on the right, e.g. `Ctrl+B`. */
  hint?: string;
  /** Sprite id for an outlined icon. */
  icon?: string;
  /** Text glyph for the icon column, used by the formatting entries. */
  glyph?: string;
  disabled?: boolean;
  danger?: boolean;
  run: () => void;
}

export type MenuEntry = MenuAction | "separator";

let current: HTMLElement | null = null;
let dismiss: (() => void) | null = null;
let previousFocus: HTMLElement | null = null;

export function closeContextMenu(): void {
  if (current) {
    current.remove();
    current = null;
  }
  dismiss?.();
  dismiss = null;
  if (previousFocus && document.contains(previousFocus)) previousFocus.focus();
  previousFocus = null;
}

export function showContextMenu(x: number, y: number, entries: MenuEntry[]): void {
  closeContextMenu();
  previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;

  const menu = document.createElement("div");
  menu.className = "vel-menu";
  menu.setAttribute("role", "menu");

  for (const entry of entries) {
    if (entry === "separator") {
      const line = document.createElement("div");
      line.className = "vel-menu__sep";
      line.setAttribute("role", "separator");
      menu.appendChild(line);
      continue;
    }
    const item = document.createElement("button");
    item.type = "button";
    item.className = "vel-menu__item";
    item.setAttribute("role", "menuitem");
    item.disabled = Boolean(entry.disabled);
    if (entry.danger) item.dataset.danger = "true";

    const icon = document.createElement("span");
    icon.className = "vel-menu__icon";
    if (entry.icon) icon.innerHTML = `<svg><use href="#${entry.icon}"/></svg>`;
    else if (entry.glyph) icon.textContent = entry.glyph;
    const label = document.createElement("span");
    label.className = "vel-menu__label";
    label.textContent = entry.label;
    const hint = document.createElement("span");
    hint.className = "vel-menu__hint";
    hint.textContent = entry.hint ?? "";
    item.append(icon, label, hint);
    item.addEventListener("click", () => {
      if (item.disabled) return;
      closeContextMenu();
      entry.run();
    });
    menu.appendChild(item);
  }

  // Off-screen first so the measurement is not affected by the pointer
  // position; the clamp below then keeps every edge inside the window.
  menu.style.left = "0px";
  menu.style.top = "0px";
  menu.style.visibility = "hidden";
  document.body.appendChild(menu);
  const box = menu.getBoundingClientRect();
  const left = Math.min(Math.max(8, x), Math.max(8, window.innerWidth - box.width - 8));
  const top = Math.min(Math.max(8, y), Math.max(8, window.innerHeight - box.height - 8));
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
  menu.style.visibility = "";
  current = menu;
  menu.querySelector<HTMLButtonElement>(".vel-menu__item:not([disabled])")?.focus({ preventScroll: true });

  const onPointer = (event: MouseEvent) => {
    if (!menu.contains(event.target as Node)) closeContextMenu();
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      closeContextMenu();
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const items = Array.from(menu.querySelectorAll<HTMLButtonElement>(".vel-menu__item:not([disabled])"));
    if (!items.length) return;
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === "ArrowDown" ? (index + 1) % items.length : (index - 1 + items.length) % items.length;
    items[next].focus({ preventScroll: true });
  };
  const onScroll = () => closeContextMenu();
  const timer = window.setTimeout(() => {
    document.addEventListener("mousedown", onPointer, true);
    document.addEventListener("contextmenu", onPointer, true);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("blur", closeContextMenu);
    window.addEventListener("resize", onScroll);
    document.addEventListener("scroll", onScroll, true);
  }, 0);

  dismiss = () => {
    window.clearTimeout(timer);
    document.removeEventListener("mousedown", onPointer, true);
    document.removeEventListener("contextmenu", onPointer, true);
    document.removeEventListener("keydown", onKey, true);
    window.removeEventListener("blur", closeContextMenu);
    window.removeEventListener("resize", onScroll);
    document.removeEventListener("scroll", onScroll, true);
  };
}
