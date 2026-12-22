import type { Component } from "@earendil-works/pi-tui";
import type { AutomationInstance } from "../../protocol/automations.js";
import { renderAutomationPanel } from "./automation_panel.js";
import { renderHorizontalRule } from "./components/horizontal_rule.js";
import type { CustomEditor } from "./custom_editor.js";
import type { SubagentPanelComponent } from "./subagent_panel.js";
import type { Theme } from "./theme/index.js";

export class EditorPaneComponent implements Component {
  private automations: readonly AutomationInstance[] = [];

  constructor(
    private theme: Theme,
    private subagentPanel: SubagentPanelComponent,
    private editor: CustomEditor,
  ) {}

  setAutomations(automations: readonly AutomationInstance[]): void {
    this.automations = automations;
  }

  setTheme(theme: Theme): void {
    this.theme = theme;
  }

  invalidate(): void {
    this.subagentPanel.invalidate();
    this.editor.invalidate();
  }

  render(width: number): string[] {
    if (width <= 2) return [" ".repeat(Math.max(0, width))];

    const contentWidth = width - 2;
    const lines: string[] = [];
    if (this.subagentPanel.hasActiveSubagents()) {
      lines.push(
        renderHorizontalRule(contentWidth, {
          style: this.theme.palette.editorSubagentBorder,
          left: "subagents",
        }),
        ...this.subagentPanel.render(contentWidth),
      );
    }
    lines.push(...renderAutomationPanel(this.automations, contentWidth, this.theme));
    lines.push(...this.editor.render(contentWidth));
    return lines.map((line) => ` ${line} `);
  }
}
