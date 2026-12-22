import { visibleWidth } from "@earendil-works/pi-tui";
import stripAnsi from "strip-ansi";
import type { AutomationInstance } from "../../protocol/automations.js";
import { renderHorizontalRule } from "./components/horizontal_rule.js";
import { truncateFromEndByWidth } from "./components/one_line_segments.js";
import type { Theme } from "./theme/index.js";

const MAX_ROWS = 8;
const MIN_NAME_WIDTH = 12;
const GAP = "  ";
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

function scheduleLabel({ enabled, execution }: AutomationInstance): string {
  if (!enabled) return "manual";
  switch (execution.type) {
    case "interval":
      return `every ${execution.every}`;
    case "cron":
      return stripAnsi(execution.expression).replace(/\s+/g, " ").trim();
    case "continuous":
    case "once":
      return execution.type;
  }
}

function nextRunLabel({ nextRun, execution }: AutomationInstance, today: string): string {
  if (nextRun === undefined) return "—";
  const date = new Date(nextRun);
  const showSeconds =
    date.getSeconds() !== 0 || (execution.type === "interval" && /[sm]$/.test(execution.every));
  const time = date.toTimeString().slice(0, showSeconds ? 8 : 5);
  if (date.toDateString() === today) return time;
  return `${MONTHS[date.getMonth()]} ${date.getDate()} ${time}`;
}

function indicator(item: AutomationInstance, { palette }: Theme): string {
  if (item.running) return palette.automationRunning("●");
  if (item.error) return palette.automationFailed("⊗");
  return palette.automationIdle("○");
}

export function renderAutomationPanel(
  instances: readonly AutomationInstance[],
  width: number,
  theme: Theme,
): string[] {
  const active = instances.filter((item) => item.enabled || item.running);
  if (!active.length || width <= 0) return [];
  const { palette } = theme;
  const lines = [
    renderHorizontalRule(width, { style: palette.editorAutomationBorder, left: "automations" }),
  ];
  const today = new Date().toDateString();
  const rows = active.slice(0, MAX_ROWS).map((item) => ({
    item,
    schedule: scheduleLabel(item),
    next: nextRunLabel(item, today),
  }));
  const scheduleWidth = Math.max(...rows.map((row) => visibleWidth(row.schedule)));
  const nextWidth = Math.max(...rows.map((row) => visibleWidth(row.next)));
  const minName = Math.min(MIN_NAME_WIDTH, Math.max(...rows.map(({ item }) => item.id.length)));
  const metadataBudget = width - 2 - GAP.length;
  const showBoth = minName + scheduleWidth + GAP.length + nextWidth <= metadataBudget;

  for (const { item, schedule, next } of rows) {
    const marker = indicator(item, theme);
    if (width <= 2) {
      lines.push(width === 1 ? marker : `${marker} `);
      continue;
    }
    const compact = item.nextRun === undefined ? schedule : next;
    const metadata = showBoth ? `${schedule}${GAP}${next.padStart(nextWidth)}` : compact;
    const remaining = metadataBudget - visibleWidth(metadata);
    const showMetadata = remaining >= Math.min(MIN_NAME_WIDTH, item.id.length);
    const nameWidth = showMetadata ? remaining : width - 2;
    const name = truncateFromEndByWidth(item.id, nameWidth).padEnd(nameWidth);
    lines.push(`${marker} ${name}${showMetadata ? GAP + palette.textMuted(metadata) : ""}`);
  }
  if (active.length > MAX_ROWS) {
    lines.push(
      palette.textMuted(truncateFromEndByWidth(`+${active.length - MAX_ROWS} more`, width)),
    );
  }
  return lines;
}
