import { createAutomationFeature } from "./auroraAutomation";
import { createDesktopFeature } from "./auroraDesktop";
import { createFilesFeature } from "./auroraFiles";
import { createPresentationFeature } from "./auroraPresentation";
import { createKeymapFeature } from "./auroraKeymap";
import { errorText, type AdvancedFeature, type AdvancedHost } from "./auroraAdvancedShared";

export function installAdvancedFeatures(host: AdvancedHost): void {
  const rerender = (...views: string[]) => {
    for (const view of views) {
      for (const mount of document.querySelectorAll<HTMLElement>(`[data-advanced-mount="${view}"]`)) {
        const feature = features.find((item) => item.views.includes(view));
        if (feature) mount.innerHTML = feature.render(view);
      }
    }
  };

  const features: AdvancedFeature[] = [
    createFilesFeature(host, rerender),
    createPresentationFeature(host, rerender),
    createAutomationFeature(host, rerender),
    createKeymapFeature(host, rerender),
    createDesktopFeature(host, rerender),
  ];

  const initializeMounts = () => {
    for (const mount of document.querySelectorAll<HTMLElement>("[data-advanced-mount]")) {
      const view = mount.dataset.advancedMount;
      if (!view || mount.dataset.ready === "true") continue;
      const feature = features.find((item) => item.views.includes(view));
      if (!feature) continue;
      mount.dataset.ready = "true";
      mount.innerHTML = feature.render(view);
      feature.mounted?.(view);
    }
  };

  const findFeature = (action: string, element: HTMLElement, event: Event): AdvancedFeature | undefined => {
    const mount = element.closest<HTMLElement>("[data-advanced-mount]");
    const view = mount?.dataset.advancedMount;
    const candidates = view ? features.filter((item) => item.views.includes(view)) : features;
    const feature = candidates.find((item) => item.owns(action, element));
    if (feature) return feature;
    if ((event.target as Element | null)?.closest("[data-aa]")) return candidates[0];
    return undefined;
  };

  document.addEventListener("click", (event) => {
    if (event.defaultPrevented) return;
    const target = event.target as Element | null;
    const element = target?.closest<HTMLElement>("[data-aa], [data-action]");
    const action = element?.dataset.aa || element?.dataset.action;
    if (!element || !action) return;
    const feature = findFeature(action, element, event);
    if (!feature) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    void Promise.resolve(feature.act(action, element)).catch((cause: unknown) => {
      host.toast(errorText(cause, "操作没有完成。"), "danger");
    });
  }, true);

  document.addEventListener("change", (event) => {
    const target = event.target;
    if (!(target instanceof HTMLSelectElement || target instanceof HTMLInputElement) || !target.dataset.aaChange) return;
    const action = target.dataset.aaChange;
    const feature = findFeature(action, target, event);
    if (!feature) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    void Promise.resolve(feature.act(action, target)).catch((cause: unknown) => {
      host.toast(errorText(cause, "筛选或排序没有更新。"), "danger");
    });
  }, true);

  const observer = new MutationObserver(initializeMounts);
  observer.observe(document.body, { childList: true, subtree: true });
  initializeMounts();
}
