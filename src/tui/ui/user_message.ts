import { Container, Text } from "@earendil-works/pi-tui";
import type { UiComponent } from "./components/ui_component.js";
import type { Theme } from "./theme/index.js";

export type UserMessageModel = {
  text: string;
};

export class UserMessageComponent extends Container implements UiComponent<UserMessageModel> {
  constructor(
    private theme: Theme,
    model: UserMessageModel,
  ) {
    super();
    this.update(model);
  }

  update(model: UserMessageModel): void {
    const { userText, userSurface } = this.theme.palette;
    this.clear();
    this.addChild(new Text(this.theme.text.bold(userText(model.text)), 1, 0, userSurface));
  }
}
