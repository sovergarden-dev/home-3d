import { expect, test } from "@playwright/test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

// Keep the geographic preview out of recorded browser artifacts, including on failure.
test.use({ trace: "off", screenshot: "off", video: "off" });

test("the street preview shows the home position after a camera reset", async ({ page }) => {
  await page.goto("/");
  const scene = page.locator("#scene-root");
  await expect(scene).toHaveAttribute("data-scene-state", /ready|fallback/, { timeout: 60000 });
  const state = await scene.getAttribute("data-scene-state");
  if (process.env["REQUIRE_WEBGL2"] === "1") expect(state).toBe("ready");
  test.skip(state !== "ready", "WebGL2 unavailable; street preview NOT_VERIFIED.");
  await page.getByRole("radio", { name: "Mặt bằng", exact: true }).click();
  await page.locator("#scene-root canvas").focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByTestId("demo-scene")).toHaveAttribute("data-plan-pan-revision", /[1-9]/);
  await page.getByRole("button", { name: "Về nhà mình", exact: true }).click();
  await expect(page.getByTestId("demo-scene")).toHaveAttribute("data-camera-settled", "true", {
    timeout: 30000,
  });
  const { origin } = require("../../src/world/data/homeNeighborhood.georef.json") as {
    origin: { latitude: number; longitude: number };
  };
  const expected = `${origin.latitude.toFixed(6)}, ${origin.longitude.toFixed(6)}`;
  const preview = page.getByTestId("real-street-preview");
  let matchesHome = false;
  try {
    await page.getByRole("button", { name: "Phố thật", exact: true }).click();
    await expect.poll(() => preview.isVisible()).toBe(true);
    matchesHome = await preview.evaluate(
      (element, target) =>
        (element as HTMLElement).innerText.match(/-?\d+\.\d+, -?\d+\.\d+/)?.[0] === target,
      expected,
    );
    await page.getByRole("button", { name: "Hủy", exact: true }).click({ timeout: 5000 });
    await expect.poll(() => preview.isHidden()).toBe(true);
  } finally {
    await page.close();
  }
  expect(matchesHome).toBe(true);
});
