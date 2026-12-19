// Minimal Obsidian API mock for unit tests
export class Plugin {}
export class PluginSettingTab {}
export class ItemView {}
export class WorkspaceLeaf {}
export class TFile {}
export class Notice {
  constructor(public message: string) {}
}
export class Modal {}
export class Setting {}
export const Platform = { isDesktopApp: true };
export const normalizePath = (p: string) => p.replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/\/$/, '');
export const requestUrl = async () => ({});
export class FuzzySuggestModal {}
export class Component {
  load() {}
  registerDomEvent() {}
  unload() {}
}
export const MarkdownRenderer = {
  render(app: unknown, markdown: string, el: HTMLElement) { el.textContent = markdown; },
};
