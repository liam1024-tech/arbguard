/** Minimal dependency-free SVG line chart with crosshair + tooltip, synced across charts by index. */
import { escapeHtml, niceTicks } from "./format";

export interface Series {
  name: string;
  color: string;
  values: (number | null)[];
  dashed?: boolean;
  /** Draw as a thin reference line without hover dot or end label. */
  reference?: boolean;
}

export interface Marker {
  index: number;
  label: string;
}

export interface ChartData {
  xs: number[]; // epoch ms
  series: Series[];
  markers?: Marker[];
  markerColor?: string;
  yFormat: (v: number) => string;
  scale?: "linear" | "log" | "auto";
  directLabels?: boolean;
}

const NS = "http://www.w3.org/2000/svg";
const M = { top: 14, right: 16, bottom: 24, left: 60 };

function el<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>): SVGElementTagNameMap[K] {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  return e;
}

export class LineChart {
  private data: ChartData | null = null;
  private svg: SVGSVGElement;
  private tip: HTMLDivElement;
  private hoverIndex: number | null = null;
  private listeners: ((i: number | null) => void)[] = [];
  private width = 600;
  private height = 200;
  private toX: (i: number) => number = () => 0;
  private toY: (v: number) => number = () => 0;

  constructor(private readonly root: HTMLElement) {
    root.classList.add("chart");
    this.svg = el("svg", { role: "img" });
    this.tip = document.createElement("div");
    this.tip.className = "chart-tip";
    root.append(this.svg, this.tip);
    new ResizeObserver(() => this.render()).observe(root);
    this.svg.addEventListener("pointermove", (e) => this.onMove(e));
    this.svg.addEventListener("pointerleave", () => this.emitHover(null));
  }

  onHover(fn: (i: number | null) => void): void {
    this.listeners.push(fn);
  }

  setHover(i: number | null): void {
    this.hoverIndex = i;
    this.drawHover();
  }

  update(data: ChartData): void {
    this.data = data;
    this.render();
  }

  private emitHover(i: number | null): void {
    this.setHover(i);
    for (const l of this.listeners) l(i);
  }

  private onMove(e: PointerEvent): void {
    if (!this.data || this.data.xs.length === 0) return;
    const rect = this.svg.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const n = this.data.xs.length;
    const frac = (x - M.left) / Math.max(1, this.width - M.left - M.right);
    const i = Math.max(0, Math.min(n - 1, Math.round(frac * (n - 1))));
    this.emitHover(i);
  }

  private render(): void {
    const d = this.data;
    this.width = Math.max(200, this.root.clientWidth);
    this.height = Math.max(120, this.root.clientHeight);
    this.svg.setAttribute("viewBox", `0 0 ${this.width} ${this.height}`);
    this.svg.replaceChildren();
    if (!d || d.xs.length < 2) return;
    const { width: W, height: H } = this;
    const all = d.series.flatMap((s) => s.values).filter((v): v is number => v !== null && Number.isFinite(v));
    let lo = Math.min(...all);
    let hi = Math.max(...all);
    const posLo = Math.max(1, Math.min(...all.filter((v) => v > 0)));
    const log = d.scale === "log" || (d.scale === "auto" && lo >= 0 && hi / posLo > 10);
    let ticks: number[];
    if (log) {
      lo = Math.max(1, posLo * 0.8);
      hi = hi * 1.15;
      ticks = [1, 3, 10, 30, 100, 300, 1000, 3000, 10000, 30000].filter((t) => t >= lo && t <= hi);
    } else {
      const pad = (hi - lo) * 0.12 || Math.abs(hi) * 0.05 || 1;
      lo -= pad;
      hi += pad;
      ticks = niceTicks(lo, hi, 4);
    }
    const ih = H - M.top - M.bottom;
    const iw = W - M.left - M.right;
    const f = (v: number) => (log ? Math.log10(Math.max(v, lo)) : v);
    const flo = f(lo);
    const fhi = f(hi);
    this.toY = (v) => M.top + ih - ((f(v) - flo) / (fhi - flo || 1)) * ih;
    this.toX = (i) => M.left + (i / (d.xs.length - 1)) * iw;

    const grid = el("g", { class: "grid" });
    for (const t of ticks) {
      const y = this.toY(t);
      grid.append(el("line", { x1: M.left, x2: W - M.right, y1: y, y2: y }));
      const label = el("text", { x: M.left - 8, y: y + 4, "text-anchor": "end", class: "tick" });
      label.textContent = d.yFormat(t);
      grid.append(label);
    }
    // x ticks: ~5 time labels
    const n = d.xs.length;
    const xt = Math.min(5, n);
    for (let k = 0; k < xt; k++) {
      const i = Math.round((k / (xt - 1)) * (n - 1));
      const label = el("text", { x: this.toX(i), y: H - 6, "text-anchor": k === 0 ? "start" : k === xt - 1 ? "end" : "middle", class: "tick" });
      label.textContent = new Date(d.xs[i]!).toISOString().slice(11, 16);
      grid.append(label);
    }
    grid.append(el("line", { x1: M.left, x2: W - M.right, y1: M.top + ih, y2: M.top + ih, class: "baseline" }));
    this.svg.append(grid);

    for (const s of d.series) {
      let path = "";
      let pen = false;
      s.values.forEach((v, i) => {
        if (v === null || !Number.isFinite(v)) {
          pen = false;
          return;
        }
        path += `${pen ? "L" : "M"}${this.toX(i).toFixed(1)},${this.toY(v).toFixed(1)}`;
        pen = true;
      });
      this.svg.append(
        el("path", {
          d: path,
          fill: "none",
          stroke: s.color,
          "stroke-width": s.reference ? 1.5 : 2,
          "stroke-linejoin": "round",
          "stroke-linecap": "round",
          ...(s.dashed ? { "stroke-dasharray": "5 4" } : {}),
        }),
      );
      if (d.directLabels !== false) {
        const lastIdx = s.values.map((v, i) => (v === null ? -1 : i)).filter((i) => i >= 0).at(-1);
        if (lastIdx !== undefined) {
          const t = el("text", { x: this.toX(lastIdx) + 6, y: this.toY(s.values[lastIdx]!) + 4, class: "direct-label" });
          t.textContent = s.name;
          this.svg.append(t);
        }
      }
    }
    if (d.markers && d.markerColor) {
      const ref = d.series[0]!;
      const g = el("g", { class: "markers" });
      for (const m of d.markers) {
        const v = ref.values[m.index];
        if (v === null || v === undefined) continue;
        g.append(el("circle", { cx: this.toX(m.index), cy: this.toY(v), r: 4, fill: d.markerColor, stroke: "var(--surface)", "stroke-width": 2 }));
      }
      this.svg.append(g);
    }
    this.svg.append(el("g", { class: "hover" }));
    this.drawHover();
  }

  private drawHover(): void {
    const g = this.svg.querySelector("g.hover");
    const d = this.data;
    if (!g || !d) return;
    g.replaceChildren();
    const i = this.hoverIndex;
    if (i === null || i >= d.xs.length) {
      this.tip.style.opacity = "0";
      return;
    }
    const x = this.toX(i);
    g.append(el("line", { x1: x, x2: x, y1: M.top, y2: this.height - M.bottom, class: "crosshair" }));
    const rows: string[] = [];
    for (const s of d.series) {
      const v = s.values[i];
      if (v === null || v === undefined) continue;
      if (!s.reference) g.append(el("circle", { cx: x, cy: this.toY(v), r: 4, fill: s.color, stroke: "var(--surface)", "stroke-width": 2 }));
      rows.push(`<div class="tip-row"><span class="swatch" style="background:${s.color}"></span>${escapeHtml(s.name)}<b>${escapeHtml(d.yFormat(v))}</b></div>`);
    }
    const mk = d.markers?.find((m) => m.index === i);
    if (mk) rows.push(`<div class="tip-note">${escapeHtml(mk.label)}</div>`);
    this.tip.innerHTML = `<div class="tip-time">${new Date(d.xs[i]!).toISOString().slice(11, 19)} UTC</div>${rows.join("")}`;
    this.tip.style.opacity = "1";
    const tipW = this.tip.offsetWidth;
    const left = x + 12 + tipW > this.width ? x - 12 - tipW : x + 12;
    this.tip.style.transform = `translate(${left}px, ${M.top}px)`;
  }
}
