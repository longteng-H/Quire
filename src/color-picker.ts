/**
 * Arbitrary text colour.
 *
 * `Marks.color` in the kernel already holds any `#rrggbb` and serializes it as
 * `<span style="color:#rrggbb">`, so the only limit used to be the six-swatch
 * UI. The picker emits nothing but six-digit lowercase hex: `rgb()` and colour
 * names are dropped on save, and a three-digit value would be rewritten anyway.
 */

const RECENT_KEY = "vellora.recent-colors";
const RECENT_LIMIT = 8;
const PRESETS = ["#c0392b", "#c56b1f", "#2f7d4f", "#1f6fb2", "#6b4fa8", "#52514e"];

interface Hsv {
  h: number;
  s: number;
  v: number;
}

let panel: HTMLElement | null = null;
let dismiss: ((event: Event) => void) | null = null;

/** `#abc`, `abc`, `#AABBCC` -> `#aabbcc`; anything else -> null. */
export function normalizeHex(input: string): string | null {
  const raw = input.trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{3}$/.test(raw)) {
    return `#${raw[0]}${raw[0]}${raw[1]}${raw[1]}${raw[2]}${raw[2]}`.toLowerCase();
  }
  if (/^[0-9a-fA-F]{6}$/.test(raw)) return `#${raw.toLowerCase()}`;
  return null;
}

function hexToHsv(hex: string): Hsv {
  const value = normalizeHex(hex) ?? "#000000";
  const r = parseInt(value.slice(1, 3), 16) / 255;
  const g = parseInt(value.slice(3, 5), 16) / 255;
  const b = parseInt(value.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  let h = 0;
  if (delta) {
    if (max === r) h = ((g - b) / delta) % 6;
    else if (max === g) h = (b - r) / delta + 2;
    else h = (r - g) / delta + 4;
  }
  h *= 60;
  if (h < 0) h += 360;
  return { h, s: max === 0 ? 0 : delta / max, v: max };
}

function hsvToHex({ h, s, v }: Hsv): string {
  const c = v * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = v - c;
  const sector = Math.floor(h / 60) % 6;
  const table: [number, number, number][] = [
    [c, x, 0],
    [x, c, 0],
    [0, c, x],
    [0, x, c],
    [x, 0, c],
    [c, 0, x],
  ];
  const [r, g, b] = table[sector];
  const hex = (value: number) => Math.round((value + m) * 255).toString(16).padStart(2, "0");
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

export function recentColors(): string[] {
  try {
    const stored = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    if (!Array.isArray(stored)) return [];
    return stored.map((value) => normalizeHex(String(value))).filter((value): value is string => Boolean(value));
  } catch {
    return [];
  }
}

function remember(color: string): void {
  const next = [color, ...recentColors().filter((value) => value !== color)].slice(0, RECENT_LIMIT);
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    // A disabled storage backend only costs the "recent" row, never the edit.
  }
}

export function closeColorPicker(): void {
  if (dismiss) {
    window.removeEventListener("mousedown", dismiss, true);
    window.removeEventListener("keydown", dismiss, true);
    dismiss = null;
  }
  panel?.remove();
  panel = null;
}

/**
 * Opens the picker at viewport coordinates. `onPick` receives a normalized hex,
 * or null when the user asks to clear the colour.
 */
export function openColorPicker(options: {
  x: number;
  y: number;
  current?: string | null;
  onPick: (color: string | null) => void;
}): void {
  closeColorPicker();
  const { onPick } = options;
  let hsv = hexToHsv(options.current ?? "#c0392b");
  let hex = hsvToHex(hsv);

  const root = document.createElement("div");
  root.className = "vel-picker";
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-label", "文字颜色");

  const sv = document.createElement("div");
  sv.className = "vel-picker__sv";
  const svHandle = document.createElement("span");
  svHandle.className = "vel-picker__sv-handle";
  sv.appendChild(svHandle);

  const hue = document.createElement("div");
  hue.className = "vel-picker__hue";
  const hueHandle = document.createElement("span");
  hueHandle.className = "vel-picker__hue-handle";
  hue.appendChild(hueHandle);

  const field = document.createElement("label");
  field.className = "vel-picker__field";
  const fieldLabel = document.createElement("span");
  fieldLabel.textContent = "HEX";
  const input = document.createElement("input");
  input.type = "text";
  input.spellcheck = false;
  input.maxLength = 7;
  input.value = hex;
  field.append(fieldLabel, input);

  const preview = document.createElement("span");
  preview.className = "vel-picker__preview";

  const head = document.createElement("div");
  head.className = "vel-picker__head";
  head.append(preview, field);

  const swatches = document.createElement("div");
  swatches.className = "vel-picker__swatches";

  const clear = document.createElement("button");
  clear.type = "button";
  clear.className = "vel-picker__clear";
  clear.textContent = "清除颜色";

  root.append(sv, hue, head, swatches, clear);
  document.body.appendChild(root);
  panel = root;

  // Place first, then keep it inside the viewport.
  const box = root.getBoundingClientRect();
  const left = Math.min(Math.max(8, options.x - box.width / 2), window.innerWidth - box.width - 8);
  const top =
    options.y - box.height - 10 < 8 ? Math.min(options.y + 22, window.innerHeight - box.height - 8) : options.y - box.height - 10;
  root.style.left = `${Math.max(8, left)}px`;
  root.style.top = `${Math.max(8, top)}px`;

  const paint = (): void => {
    hex = hsvToHex(hsv);
    sv.style.setProperty("--hue", String(hsv.h));
    svHandle.style.left = `${hsv.s * 100}%`;
    svHandle.style.top = `${(1 - hsv.v) * 100}%`;
    svHandle.style.background = hex;
    hueHandle.style.left = `${(hsv.h / 360) * 100}%`;
    preview.style.background = hex;
    input.value = hex;
    for (const node of Array.from(swatches.children) as HTMLElement[]) {
      const active = node.dataset.color === hex;
      node.dataset.active = String(active);
    }
  };

  const buildSwatches = (): void => {
    swatches.replaceChildren();
    const recent = recentColors();
    for (const color of [...PRESETS, ...recent]) {
      const dot = document.createElement("button");
      dot.type = "button";
      dot.className = "vel-picker__swatch";
      dot.dataset.color = color;
      dot.style.setProperty("--swatch", color);
      dot.title = color;
      dot.addEventListener("click", () => {
        hsv = hexToHsv(color);
        paint();
      });
      swatches.appendChild(dot);
    }
  };

  const commit = (): void => {
    const value = normalizeHex(input.value);
    if (!value) {
      input.dataset.invalid = "true";
      return;
    }
    input.dataset.invalid = "false";
    remember(value);
    closeColorPicker();
    onPick(value);
  };

  // Pointer drags on the SV square and the hue strip.
  const track = (target: HTMLElement, update: (rect: DOMRect, clientX: number, clientY: number) => void): void => {
    target.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      target.setPointerCapture(event.pointerId);
      const rect = target.getBoundingClientRect();
      update(rect, event.clientX, event.clientY);
      paint();
      const move = (moveEvent: PointerEvent) => {
        update(rect, moveEvent.clientX, moveEvent.clientY);
        paint();
      };
      const up = () => {
        target.removeEventListener("pointermove", move);
        target.removeEventListener("pointerup", up);
      };
      target.addEventListener("pointermove", move);
      target.addEventListener("pointerup", up);
    });
  };

  track(sv, (rect, clientX, clientY) => {
    hsv = {
      ...hsv,
      s: Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)),
      v: Math.min(1, Math.max(0, 1 - (clientY - rect.top) / rect.height)),
    };
  });

  track(hue, (rect, clientX) => {
    hsv = { ...hsv, h: Math.min(359.9, Math.max(0, ((clientX - rect.left) / rect.width) * 360)) };
  });

  input.addEventListener("input", () => {
    const value = normalizeHex(input.value);
    if (!value) return;
    input.dataset.invalid = "false";
    hsv = hexToHsv(value);
    paint();
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      commit();
    }
  });
  clear.addEventListener("click", () => {
    closeColorPicker();
    onPick(null);
  });

  buildSwatches();
  paint();

  dismiss = (event: Event) => {
    if (event instanceof KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        closeColorPicker();
      }
      return;
    }
    if (panel && event.target instanceof Node && panel.contains(event.target)) return;
    closeColorPicker();
  };
  window.addEventListener("mousedown", dismiss, true);
  window.addEventListener("keydown", dismiss, true);
  input.focus({ preventScroll: true });
  input.select();
}
