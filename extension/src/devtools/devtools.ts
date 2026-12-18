import { notifyDevToolsPanelShown } from "../shared/messaging";

let registeredPanel: chrome.devtools.panels.ExtensionPanel | null = null;

function handlePanelShown(panelWindow: Window): void {
  notifyDevToolsPanelShown(panelWindow);
}

chrome.devtools.panels.create("DevLens", "", "index.html", (panel) => {
  if (!panel || registeredPanel === panel) {
    return;
  }

  registeredPanel = panel;
  panel.onShown.addListener(handlePanelShown);
  console.log("DevLens panel registered successfully!");
});
