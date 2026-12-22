import { expect } from "@playwright/test";
import path from "node:path";

const conditions = [
  ["morning", "sunny", 445],
  ["afternoon", "sunny", 930],
  ["night", "sunny", 1185],
  ["rain", "rain", 965],
];

// Advance the actual POV route on a fixed clock. Keep locations inside the tab.
async function prepareStops() {
  const imported = async (file) => {
    const resource = performance
      .getEntriesByType("resource")
      .find((e) => new URL(e.name).pathname === file);
    if (!resource) throw Error("MISSING_STREET_MODULE");
    return import(resource.name);
  };
  const { StreetWalk } = await imported("/src/engine/life/streetWalk.ts");
  const { sendLifeCommand, getLifeStatus } = await imported("/src/engine/life/session.ts");
  const advance = StreetWalk.prototype.advance;
  let frames = 0;
  let previous = -1;
  StreetWalk.prototype.advance = function (x, z, dt) {
    if (this.paused || dt <= 0) return advance.call(this, x, z, 0);
    const running = advance.call(this, x, z, 1 / 30);
    if (previous !== this.index) {
      previous = this.index;
      frames = 0;
    }
    const current = this.points[this.index];
    if (!current.dwell || ++frames !== Math.floor(0.9 * current.dwell * 30)) return running;
    let view;
    if (this.index === 0) view = "west-shelter";
    else if (current.stop === "westShelter") view = "cinema";
    else if (current.stop === "junction") view = "junction";
    else if (current.stop === "eastKerb") view = "east-shelter";
    else if (this.index === this.points.length - 3) view = "shops";
    else if (this.index === this.points.length - 1) view = "house";
    if (view) {
      window.__streetView = view;
      sendLifeCommand({ kind: "toggleWalkPause" });
    }
    return running;
  };
  window.__resumeStreet = () => {
    if (getLifeStatus().walkGuide !== "paused") throw Error("WALK_NOT_PAUSED");
    window.__streetView = null;
    sendLifeCommand({ kind: "toggleWalkPause" });
  };
  window.__streetDone = () => getLifeStatus().walkGuide === "complete";
}

export async function captureStreetViews(page, output, snapshot) {
  await page.evaluate(prepareStops);
  await page.getByTestId("scene-extras-toggle").click();
  await page.getByTestId("street-walk").click({ timeout: 10000 });
  await page.evaluate(() => window.__desktopStore.getState().setUiHidden(true));
  const host = page.getByTestId("demo-scene");
  const samples = [];
  for (const view of ["west-shelter", "cinema", "junction", "east-shelter", "shops", "house"]) {
    await page.waitForFunction((name) => window.__streetView === name, view, { timeout: 90000 });
    for (const [condition, weather, minutes] of conditions) {
      await page.evaluate(
        ([weather, timeOfDayMinutes]) =>
          window.__desktopStore.setState({ weather, timeOfDayMinutes }),
        [weather, minutes],
      );
      await expect(host).toHaveAttribute("data-time-minutes", String(minutes));
      await expect(host).toHaveAttribute("data-weather", weather);
      await expect(host).toHaveAttribute("data-atmosphere-settled", "true", { timeout: 30000 });
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
      );
      const sample = await page.evaluate(snapshot);
      if (sample.clock !== 0 || sample.rendered <= 0) throw Error("STREET_TRAFFIC_CHANGED");
      const file = `${view}-${condition}.jpg`;
      await page.screenshot({ path: path.join(output, file), type: "jpeg", quality: 94 });
      samples.push({ view, condition, weather, minutes, file, ...sample });
    }
    await page.evaluate(() => window.__resumeStreet());
  }
  await page.waitForFunction(() => window.__streetDone(), null, { timeout: 15000 });
  return samples;
}
