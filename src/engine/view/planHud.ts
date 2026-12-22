type HudRect = Pick<DOMRect, "left" | "right" | "top" | "bottom">;
const PANEL_SELECTOR = ".glass, [aria-controls=scene-extras-popover]";

export interface PlanLabelView {
  radius?: number;
  centreX: number;
  centreZ: number;
  width: number;
  height: number;
  blocked: readonly HudRect[];
}

export function observePlanHud(host: HTMLElement, onChange: () => void) {
  const overlay = host.closest("main")?.querySelector<HTMLElement>(".scene-hud");
  const blocked: HudRect[] = [];
  const view: PlanLabelView = { centreX: 0, centreZ: 0, width: 0, height: 0, blocked };
  const panels = new Set<HTMLElement>();
  const sizes = new ResizeObserver(measure);
  const changes = new MutationObserver(refresh);
  let active = false;

  function measure() {
    if (!active) return;
    const origin = host.getBoundingClientRect();
    let count = 0;
    let changed = false;
    for (const panel of panels) {
      const rect = panel.getBoundingClientRect();
      if (!rect.width || !rect.height || getComputedStyle(panel).visibility === "hidden") continue;
      const left = rect.left - origin.left;
      const right = rect.right - origin.left;
      const top = rect.top - origin.top;
      const bottom = rect.bottom - origin.top;
      const previous = blocked[count];
      if (
        !previous ||
        previous.left !== left ||
        previous.right !== right ||
        previous.top !== top ||
        previous.bottom !== bottom
      ) {
        blocked[count] = { left, right, top, bottom };
        changed = true;
      }
      count++;
    }
    if (changed || count !== blocked.length) {
      blocked.length = count;
      onChange();
    }
  }

  function refresh() {
    if (!active || !overlay) return;
    const elements = overlay.querySelectorAll<HTMLElement>(PANEL_SELECTOR);
    for (const panel of panels) {
      if (!overlay.contains(panel) || !panel.matches(PANEL_SELECTOR)) {
        sizes.unobserve(panel);
        panels.delete(panel);
      }
    }
    elements.forEach((panel) => {
      if (!panels.has(panel)) {
        panels.add(panel);
        sizes.observe(panel);
      }
    });
    measure();
  }

  function disconnect() {
    active = false;
    sizes.disconnect();
    changes.disconnect();
    panels.clear();
    blocked.length = 0;
  }

  return {
    setActive(next: boolean) {
      if (active === next || !overlay) return;
      if (!next) return disconnect();
      active = true;
      changes.observe(overlay, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ["hidden", "class"],
      });
      sizes.observe(host);
      refresh();
    },
    viewAt(x: number, z: number, radius: number) {
      view.radius = radius;
      view.centreX = x;
      view.centreZ = z;
      view.width = host.clientWidth;
      view.height = host.clientHeight;
      return view;
    },
    disconnect,
  };
}
