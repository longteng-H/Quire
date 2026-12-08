import { api, type Settings } from "./ipc";

/**
 * Settings panel, built to spec 09: a modal card whose every change applies
 * immediately and is written to disk, with no OK/Cancel step.
 */

interface Option<T> {
  label: string;
  value: T;
}

interface Context {
  settings: Settings;
  configPath: string;
  portable: boolean;
  onChange: (settings: Settings) => void;
}

const SCHEMES: Option<Settings["scheme"]>[] = [
  { label: "跟随系统", value: "system" },
  { label: "浅色", value: "light" },
  { label: "深色", value: "dark" },
];

const ACCENTS: Option<Settings["accent"]>[] = [
  { label: "靛蓝", value: "indigo" },
  { label: "青绿", value: "teal" },
  { label: "紫罗兰", value: "violet" },
  { label: "琥珀", value: "amber" },
  { label: "玫红", value: "rose" },
];

const BODY_SIZES: Option<number>[] = [
  { label: "小", value: 15 },
  { label: "标准", value: 16 },
  { label: "大", value: 18 },
  { label: "特大", value: 20 },
];

const LINE_HEIGHTS: Option<number>[] = [
  { label: "紧凑", value: 1550 },
  { label: "标准", value: 1750 },
  { label: "宽松", value: 1950 },
];

const MEASURES: Option<Settings["measure"]>[] = [
  { label: "窄", value: "narrow" },
  { label: "标准", value: "standard" },
  { label: "宽", value: "wide" },
  { label: "铺满", value: "fill" },
];

const ACCENT_COLORS: Record<Settings["accent"], string> = {
  indigo: "#184f95",
  teal: "#0d5f52",
  violet: "#5b3d8f",
  amber: "#8a5a00",
  rose: "#9c2f52",
};

function button(label: string, className: string): HTMLButtonElement {
  const node = document.createElement("button");
  node.type = "button";
  node.textContent = label;
  node.className = className;
  return node;
}

export function openSettingsDialog(context: Context): Promise<void> {
  return new Promise((resolve) => {
    const scrim = document.getElementById("scrim");
    if (!scrim) {
      resolve();
      return;
    }
    const current: Settings = { ...context.settings };
    scrim.replaceChildren();
    scrim.hidden = false;

    const card = document.createElement("section");
    card.className = "vel-settings";
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-modal", "true");
    card.setAttribute("aria-labelledby", "settings-title");

    const header = document.createElement("header");
    header.className = "vel-settings__header";
    const titles = document.createElement("div");
    const title = document.createElement("h2");
    title.id = "settings-title";
    title.textContent = "设置";
    const subtitle = document.createElement("p");
    subtitle.className = "vel-settings__subtitle";
    subtitle.textContent = "改动立即生效，不需要重启";
    titles.append(title, subtitle);
    const close = button("×", "vel-settings__close");
    close.setAttribute("aria-label", "关闭设置");
    close.title = "关闭 (Esc)";
    header.append(titles, close);

    const body = document.createElement("div");
    body.className = "vel-settings__body";
    const scroll = document.createElement("div");
    scroll.className = "vel-settings__scroll";
    scroll.appendChild(body);

    const commit = (patch: Partial<Settings>) => {
      Object.assign(current, patch);
      context.onChange(current);
      syncRowStates();
    };

    // --- rows -------------------------------------------------------------
    const rows: (() => void)[] = [];
    let groupHost: HTMLElement = body;

    function group(name: string): void {
      const section = document.createElement("section");
      section.className = "vel-settings__group";
      const heading = document.createElement("h3");
      heading.className = "vel-settings__group-title";
      heading.textContent = name;
      section.appendChild(heading);
      body.appendChild(section);
      groupHost = section;
    }

    function choiceRow<T>(caption: string, options: Option<T>[], read: () => T, write: (value: T) => void): void {
      const row = document.createElement("div");
      row.className = "vel-choice";
      row.setAttribute("role", "radiogroup");
      row.setAttribute("aria-label", caption);
      const label = document.createElement("div");
      label.className = "vel-choice__caption";
      label.textContent = caption;
      row.appendChild(label);
      const buttons: HTMLButtonElement[] = [];
      for (const option of options) {
        const pill = button(option.label, "vel-pill");
        pill.setAttribute("role", "radio");
        pill.addEventListener("click", () => {
          write(option.value);
          syncRowStates();
        });
        buttons.push(pill);
        row.appendChild(pill);
      }
      rows.push(() => {
        buttons.forEach((pill, index) =>
          pill.setAttribute("aria-checked", String(options[index].value === read())),
        );
      });
      groupHost.appendChild(row);
    }

    function switchRow(caption: string, read: () => boolean, write: (value: boolean) => void): void {
      const row = document.createElement("div");
      row.className = "vel-choice vel-choice--switch";
      const label = document.createElement("div");
      label.className = "vel-choice__caption";
      label.textContent = caption;
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "vel-switch";
      toggle.setAttribute("role", "switch");
      toggle.setAttribute("aria-label", caption);
      const knob = document.createElement("span");
      knob.className = "vel-switch__knob";
      toggle.appendChild(knob);
      toggle.addEventListener("click", () => {
        write(!read());
        syncRowStates();
      });
      rows.push(() => toggle.setAttribute("aria-checked", String(read())));
      row.append(label, toggle);
      groupHost.appendChild(row);
    }

    function accentRow(): void {
      const row = document.createElement("div");
      row.className = "vel-choice";
      row.setAttribute("role", "radiogroup");
      row.setAttribute("aria-label", "强调色");
      const label = document.createElement("div");
      label.className = "vel-choice__caption";
      label.textContent = "强调色";
      row.appendChild(label);
      const buttons: HTMLButtonElement[] = [];
      for (const option of ACCENTS) {
        const swatch = document.createElement("button");
        swatch.type = "button";
        swatch.className = "vel-accent";
        swatch.style.setProperty("--swatch", ACCENT_COLORS[option.value]);
        swatch.setAttribute("role", "radio");
        swatch.setAttribute("aria-label", option.label);
        swatch.title = option.label;
        swatch.addEventListener("click", () => commit({ accent: option.value }));
        buttons.push(swatch);
        row.appendChild(swatch);
      }
      rows.push(() =>
        buttons.forEach((swatch, index) =>
          swatch.setAttribute("aria-checked", String(ACCENTS[index].value === current.accent)),
        ),
      );
      groupHost.appendChild(row);
    }

    group("外观");
    choiceRow("主题", SCHEMES, () => current.scheme, (value) => commit({ scheme: value }));
    accentRow();
    choiceRow("动画", [
      { label: "标准", value: false },
      { label: "关闭", value: true },
    ], () => current.reducedMotion, (value) => commit({ reducedMotion: value }));

    group("阅读");
    choiceRow("正文字号", BODY_SIZES, () => current.bodySize, (value) => commit({ bodySize: value }));
    choiceRow("行距", LINE_HEIGHTS, () => current.lineHeight, (value) => commit({ lineHeight: value }));
    choiceRow("阅读宽度", MEASURES, () => current.measure, (value) => commit({ measure: value }));

    group("界面");
    switchRow("工具面板", () => current.tools, (value) => commit({ tools: value }));
    switchRow("侧边栏", () => current.sidebar, (value) => commit({ sidebar: value }));

    group("关于");
    const about = document.createElement("div");
    about.className = "vel-settings__about";
    const version = document.createElement("p");
    version.textContent = "Quire 0.1.7 · WebView 版";
    const location = document.createElement("p");
    location.className = "vel-settings__path";
    location.textContent = context.configPath || "配置保存在应用数据目录";
    location.title = location.textContent;
    about.append(version, location);
    if (context.portable) {
      const portable = document.createElement("p");
      portable.textContent = "便携模式：设置保存在程序文件夹";
      about.appendChild(portable);
    }
    body.appendChild(about);

    const footer = document.createElement("footer");
    footer.className = "vel-settings__footer";
    const restore = button("恢复默认", "vel-btn vel-btn--tertiary");
    const done = button("完成", "vel-btn vel-btn--primary");
    footer.append(restore, done);

    restore.addEventListener("click", () => {
      const defaults: Settings = {
        scheme: "system",
        accent: "indigo",
        bodySize: 16,
        lineHeight: 1750,
        reducedMotion: false,
        measure: "standard",
        tools: true,
        sidebar: false,
        sidebarTab: "files",
        root: current.root,
        libraries: current.libraries,
        librariesMigrated: true,
        skillPaths: current.skillPaths,
        geometry: current.geometry,
      };
      Object.assign(current, defaults);
      context.onChange(current);
      syncRowStates();
    });

    function syncRowStates(): void {
      for (const sync of rows) sync();
    }

    const dismiss = () => {
      scrim.hidden = true;
      scrim.replaceChildren();
      document.removeEventListener("keydown", onKey, true);
      void api.saveSettings(current);
      resolve();
    };
    done.addEventListener("click", dismiss);
    close.addEventListener("click", dismiss);

    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        dismiss();
      }
    };
    document.addEventListener("keydown", onKey, true);

    card.append(header, scroll, footer);
    scrim.appendChild(card);
    syncRowStates();
    (done as HTMLElement).focus();
  });
}
