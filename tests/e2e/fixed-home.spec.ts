import { expect, test, type Page } from "@playwright/test";
async function openHome(page: Page, forceFallback = false) {
  if (forceFallback) {
    await page.addInitScript(() => {
      const original = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (
        this: HTMLCanvasElement,
        type: string,
        ...args: unknown[]
      ) {
        if (type === "webgl2") return null;
        return Reflect.apply(original, this, [type, ...args]);
      } as typeof original;
    });
  }
  await page.goto("/");
  await expect(page.locator("#scene-root")).toHaveAttribute("data-scene-state", /ready|fallback/, {
    timeout: 60000,
  });
}

async function cameraTargetsHome(page: Page): Promise<boolean> {
  return page.evaluate(async () => {
    const path = "/src/world/cameraPresets.ts";
    const source = performance
      .getEntriesByType("resource")
      .find((entry) => new URL(entry.name).pathname === path);
    const { readCurrentCameraPose }: typeof import("../../src/world/cameraPresets") = await import(
      source?.name ?? path
    );
    const pose = readCurrentCameraPose();
    if (!pose) throw new Error("Missing live camera pose");
    const horizontalOffset = Math.hypot(pose.target[0], pose.target[2]);
    if (!Number.isFinite(horizontalOffset)) throw new Error("Invalid camera target");
    return horizontalOffset === 0;
  });
}

test("fixed-home shell exposes only the supported controls and build identity", async ({
  page,
}) => {
  const externalRequests: string[] = [];
  page.on("request", (request) => {
    if (!new URL(request.url()).hostname.match(/^(127\.0\.0\.1|localhost)$/))
      externalRequests.push(request.url());
  });
  await openHome(page);

  await expect(
    page.locator(".h6-top-info").getByText("Nhà của tôi", { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("radiogroup", { name: "Thời gian" }).getByRole("radio")).toHaveCount(
    2,
  );
  await expect(page.getByRole("radiogroup", { name: "Thời tiết" }).getByRole("radio")).toHaveCount(
    2,
  );
  for (const label of ["Chiều", "Tối", "Nắng", "Mưa"])
    await expect(page.getByRole("radio", { name: label, exact: true })).toBeVisible();
  await expect(page.getByRole("radio", { name: "Diorama", exact: true })).toBeVisible();
  await expect(page.getByRole("radio", { name: "Mặt bằng", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Giới thiệu", exact: true })).toBeVisible();
  await expect(page.getByLabel("Mở gói world")).toHaveCount(0);
  await expect(page.getByRole("tab")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Thời tiết thật" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /kỷ niệm|capture|giữ khoảnh khắc/i })).toHaveCount(
    0,
  );
  expect(externalRequests).toEqual([]);
});

test("hides the whole interface until a tap or Escape without resetting the camera", async ({
  page,
}) => {
  await openHome(page);
  const scene = page.getByTestId("demo-scene");
  const canvas = scene.locator("canvas");
  const hide = page.getByRole("button", { name: "Ẩn giao diện", exact: true });
  await expect(page.getByTestId("world-center-marker")).toHaveCount(0);
  await hide.click();
  await expect(canvas).toBeFocused();
  await expect(
    page.locator("main button:visible, main a:visible, [data-testid=scene-hint]:visible"),
  ).toHaveCount(0);
  await page.mouse.move(240, 250);
  await page.mouse.down();
  await page.mouse.move(300, 270, { steps: 5 });
  await page.mouse.move(240, 250, { steps: 5 });
  await page.mouse.up();
  await expect(hide).toBeHidden();
  await canvas.click();
  await expect(hide).toBeVisible();
  await expect(page.locator(".h6-feature-inspector")).toHaveCount(0);
  await page.getByRole("radio", { name: "Mặt bằng", exact: true }).click();
  await expect(scene).toHaveAttribute("data-labels-visible", "true");
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(scene).toHaveAttribute("data-detail-tier", "low");
  await expect(scene).toHaveAttribute("data-life-agents", "60");
  await page.setViewportSize({ width: 844, height: 390 });
  const controls = page.locator(".h6-map-controls");
  await expect(controls).toBeInViewport({ ratio: 1 });
  await expect(scene).toHaveAttribute("data-detail-tier", "low");
  await expect(scene).toHaveAttribute("data-life-agents", "60");
  await expect(hide).toBeInViewport({ ratio: 1 });
  await hide.click();
  await expect(scene).toHaveAttribute("data-labels-visible", "false");
  await page.keyboard.press("Escape");
  await expect(scene).toHaveAttribute("data-labels-visible", "true");
  await page.setViewportSize({ width: 568, height: 320 });
  await canvas.focus();
  for (let i = 0; i < 9; i++) await page.keyboard.press("+");
  await expect(scene).toHaveAttribute("data-plan-visible-vertical-span-metres", "60");
  await page.getByTestId("scene-extras-toggle").click();
  await page.getByRole("button", { name: "Vừa", exact: true }).click();
  await expect(scene).toHaveAttribute("data-detail-tier", "mid");
  await expect(scene).toHaveAttribute("data-life-agents", "60");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("scene-extras-toggle")).toBeFocused();
  await page.getByRole("radio", { name: "Đi bộ", exact: true }).click();
  await hide.click();
  await page.keyboard.down("Escape");
  await expect(hide).toBeVisible();
  await page.keyboard.down("Escape");
  await page.keyboard.up("Escape");
  await expect(page.locator("main")).toHaveAttribute("data-view-mode", "walk");
  await page.keyboard.press("Escape");
  await expect(page.locator("main")).toHaveAttribute("data-view-mode", "diorama");
  await expect(canvas).toHaveCount(1);
});

test("time, weather, camera and language controls update the fixed-home view", async ({ page }) => {
  await openHome(page);
  await page.getByRole("radio", { name: "Tối", exact: true }).click();
  await page.getByRole("radio", { name: "Mưa", exact: true }).click();
  await expect(page.locator(".h6-top-info")).toContainText("Tối");
  await expect(page.locator(".h6-top-info")).toContainText("Mưa");

  await page.getByTestId("scene-extras-toggle").click();
  await page.getByTestId("festival-tet").click();
  await expect(page.getByTestId("demo-scene")).toHaveAttribute("data-festival", "tet");
  await page.getByTestId("festival-normal").click();
  await expect(page.getByTestId("demo-scene")).toHaveAttribute("data-festival", "normal");
  if ((await page.locator("#scene-root").getAttribute("data-scene-state")) === "ready") {
    await expect(page.getByTestId("postcard-download-btn")).toBeEnabled();
  }
  await page.getByTestId("sunset-preset-toggle").click();
  await expect(page.locator(".h6-top-info")).toContainText("Hoàng hôn");

  const state = await page.locator("#scene-root").getAttribute("data-scene-state");
  if (state === "ready") {
    await page.getByRole("radio", { name: "Mặt bằng", exact: true }).click();
    await expect(page.locator("main")).toHaveAttribute("data-view-mode", "topdown");
    await page.getByRole("radio", { name: "Đi bộ", exact: true }).click();
    await expect(page.locator("main")).toHaveAttribute("data-view-mode", "walk");
    await expect(page.getByRole("button", { name: "Thoát POV", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator("main")).toHaveAttribute("data-view-mode", "diorama");
    await page.getByRole("radio", { name: "Ngồi sau xe ôm", exact: true }).click();
    await expect(page.locator("main")).toHaveAttribute("data-view-mode", "ride");
    await page.getByRole("button", { name: "Thoát POV", exact: true }).click();
    await expect(page.locator("main")).toHaveAttribute("data-view-mode", "diorama");

    const soundToggle = page.getByTestId("sound-toggle");
    await soundToggle.click();
    await expect(soundToggle).toHaveAttribute("aria-pressed", "true");
    await soundToggle.click();
    await expect(soundToggle).toHaveAttribute("aria-pressed", "false");

    await page.getByRole("button", { name: "Về nhà mình", exact: true }).click();
    await expect(page.getByTestId("demo-scene")).toHaveAttribute("data-camera-settled", "true", {
      timeout: 30000,
    });
    expect(await cameraTargetsHome(page)).toBe(true);
  } else {
    await expect(page.getByRole("radio", { name: "Mặt bằng", exact: true })).toBeDisabled();
  }

  await page.getByRole("radio", { name: "en", exact: true }).click();
  await expect(page.locator(".h6-top-info").getByText("My house", { exact: true })).toBeVisible();
  await expect(page).toHaveTitle(/My house/i);
  await expect(page.getByRole("radio", { name: "Evening", exact: true })).toBeVisible();
  await expect(page.getByRole("radio", { name: "Rain", exact: true })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await page.getByRole("radio", { name: "vi", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "vi");
  await expect(page).toHaveTitle(/Nhà của tôi/i);
});

test("the legacy preview query cannot enable a package loader", async ({ page }) => {
  await page.goto("/?local-preview=1");
  await expect(page.locator("#scene-root")).toHaveAttribute("data-scene-state", /ready|fallback/, {
    timeout: 60000,
  });
  await expect(page.getByLabel("Mở gói world")).toHaveCount(0);
  await expect(
    page.locator(".h6-top-info").getByText("Nhà của tôi", { exact: true }),
  ).toBeVisible();
});

test("WebGL fallback keeps the fixed controls reachable without claiming a rendered scene", async ({
  page,
}) => {
  await openHome(page, true);
  await expect(page.locator("#scene-root")).toHaveAttribute("data-scene-state", "fallback");
  await expect(page.getByTestId("static-scene")).toBeVisible();
  await expect(page.getByTestId("build-info")).toBeVisible();
  await expect(page.getByRole("button", { name: "Thử lại 3D", exact: true })).toBeVisible();
  await expect(page.getByRole("radio", { name: "Mưa", exact: true })).toBeVisible();
  await expect(page.getByLabel("Mở gói world")).toHaveCount(0);
});

test("portrait and short-landscape layouts keep all overlays in bounds and non-overlapping", async ({
  page,
}) => {
  const overlaps = (
    a: { left: number; top: number; right: number; bottom: number },
    b: { left: number; top: number; right: number; bottom: number },
  ) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

  for (const viewport of [
    { width: 320, height: 568 },
    { width: 390, height: 844 },
    { width: 740, height: 390 },
    { width: 568, height: 320 },
  ]) {
    await page.setViewportSize(viewport);
    await openHome(page);
    const state = await page.locator("#scene-root").getAttribute("data-scene-state");
    if (state === "ready") {
      await page.getByRole("radio", { name: "Mặt bằng", exact: true }).click();
    }
    const result = await page.evaluate(() => {
      const rect = (selector: string) => {
        const node = document.querySelector<HTMLElement>(selector);
        if (!node) return null;
        const box = node.getBoundingClientRect();
        return { left: box.left, top: box.top, right: box.right, bottom: box.bottom };
      };
      return {
        viewport: { width: innerWidth, height: innerHeight },
        coverage: [...document.querySelectorAll("main .glass")].reduce((area, item) => {
          const box = item.getBoundingClientRect();
          return area + (box.width * box.height) / (innerWidth * innerHeight);
        }, 0),
        info: rect(".h6-top-info")!,
        actions: rect(".h6-top-actions")!,
        mapControls: rect(".h6-map-controls")!,
        viewActions: rect(".h6-view-actions")!,
        lifeActions: rect(".h6-life-actions")!,
        extrasToggle: rect("[data-testid='scene-extras-toggle']")!,
        dock: rect("[role='region']")!,
        scaleBar: rect("[data-testid='plan-scale-bar']"),
        attribution: rect(".h6-top-info a[href='https://www.openstreetmap.org/copyright']")!,
        attributionClipped: (() => {
          const link = document.querySelector<HTMLElement>(
            ".h6-top-info a[href='https://www.openstreetmap.org/copyright']",
          )!;
          return link.scrollWidth > link.clientWidth;
        })(),
        attributionText: (() => {
          const range = document.createRange();
          range.selectNodeContents(
            document.querySelector(
              ".h6-top-info a[href='https://www.openstreetmap.org/copyright']",
            )!,
          );
          const box = range.getBoundingClientRect();
          return { left: box.left, top: box.top, right: box.right, bottom: box.bottom };
        })(),
        buildInfo: rect("[data-testid='build-info']")!,
        documentWidth: document.documentElement.scrollWidth,
      };
    });
    expect(result.info.left).toBeGreaterThanOrEqual(0);
    expect(result.coverage).toBeLessThan(0.25);
    expect(result.actions.right).toBeLessThanOrEqual(result.viewport.width);
    expect(result.info.right).toBeLessThanOrEqual(result.actions.left);
    expect(result.dock.left).toBeGreaterThanOrEqual(0);
    expect(result.dock.right).toBeLessThanOrEqual(result.viewport.width);
    expect(result.dock.bottom).toBeLessThanOrEqual(result.viewport.height);
    expect(result.documentWidth).toBe(result.viewport.width);
    // The OSM attribution must stay fully visible: inside the viewport, inside its card and
    // not clipped by its own box.
    expect(result.attributionClipped).toBe(false);
    expect(result.attribution.left).toBeGreaterThanOrEqual(0);
    expect(result.attribution.top).toBeGreaterThanOrEqual(0);
    expect(result.attribution.right).toBeLessThanOrEqual(result.viewport.width);
    expect(result.attribution.bottom).toBeLessThanOrEqual(result.viewport.height);
    expect(result.attribution.left).toBeGreaterThanOrEqual(result.info.left);
    expect(result.attribution.right).toBeLessThanOrEqual(result.info.right);
    expect(result.attribution.bottom).toBeLessThanOrEqual(result.info.bottom);
    // The rendered attribution text itself stays inside its link and card and never runs
    // under the build stamp beside it.
    expect(overlaps(result.attributionText, result.buildInfo)).toBe(false);
    expect(result.attributionText.left).toBeGreaterThanOrEqual(result.attribution.left);
    expect(result.attributionText.right).toBeLessThanOrEqual(result.attribution.right);
    expect(result.attributionText.right).toBeLessThanOrEqual(result.info.right);
    expect(overlaps(result.info, result.dock)).toBe(false);
    expect(overlaps(result.mapControls, result.dock)).toBe(false);
    expect(overlaps(result.mapControls, result.extrasToggle)).toBe(false);
    expect(overlaps(result.mapControls, result.actions)).toBe(false);
    expect(result.extrasToggle.right).toBeLessThanOrEqual(result.viewport.width);
    expect(result.extrasToggle.bottom).toBeLessThanOrEqual(result.viewport.height);
    if (viewport.height <= 480) {
      expect(result.viewActions.right - result.viewActions.left).toBeLessThanOrEqual(112);
      expect(result.lifeActions.right - result.lifeActions.left).toBeLessThanOrEqual(112);
    }
    if (result.scaleBar) {
      expect(overlaps(result.scaleBar, result.info)).toBe(false);
      expect(overlaps(result.scaleBar, result.dock)).toBe(false);
      expect(overlaps(result.scaleBar, result.mapControls)).toBe(false);
    }
  }

  for (const viewport of [
    { width: 1280, height: 720 },
    { width: 768, height: 1024 },
  ]) {
    await page.setViewportSize(viewport);
    await openHome(page);
    const state = await page.locator("#scene-root").getAttribute("data-scene-state");
    if (state !== "ready") continue;
    for (const langCode of ["vi", "en"] as const) {
      await page.getByRole("radio", { name: langCode, exact: true }).click();
      await expect(page.getByTestId("scene-hint")).toBeVisible();
      const boxes = await page.evaluate(() => {
        const rect = (selector: string) => {
          const box = document.querySelector<HTMLElement>(selector)!.getBoundingClientRect();
          return { left: box.left, top: box.top, right: box.right, bottom: box.bottom };
        };
        return {
          viewport: { width: innerWidth, height: innerHeight },
          hint: rect("[data-testid='scene-hint']"),
          dock: rect("[role='region']"),
          info: rect(".h6-top-info"),
          mapControls: rect(".h6-map-controls"),
        };
      });
      expect(boxes.hint.left).toBeGreaterThanOrEqual(0);
      expect(boxes.hint.bottom).toBeLessThanOrEqual(boxes.viewport.height);
      expect(overlaps(boxes.hint, boxes.dock)).toBe(false);
      expect(overlaps(boxes.hint, boxes.info)).toBe(false);
      expect(overlaps(boxes.hint, boxes.mapControls)).toBe(false);
    }
    await page.getByRole("radio", { name: "vi", exact: true }).click();
  }
});

test("walking and ride controls remain reachable after rotating a phone", async ({ page }) => {
  await openHome(page);
  const ready = (await page.locator("#scene-root").getAttribute("data-scene-state")) === "ready";
  if (process.env["REQUIRE_WEBGL2"] === "1") expect(ready).toBe(true);
  test.skip(!ready, "WebGL2 unavailable; POV controls NOT_VERIFIED.");

  for (const name of ["Đi bộ", "Ngồi sau xe ôm"]) {
    await page.getByRole("radio", { name, exact: true }).click();
    const panel = page.getByRole("region", { name, exact: true });
    for (const viewport of [
      { width: 390, height: 844 },
      { width: 568, height: 320 },
      { width: 844, height: 390 },
      { width: 768, height: 1024 },
    ]) {
      await page.setViewportSize(viewport);
      await expect(panel).toBeVisible();
      const conflicts = await panel.evaluate((element) => {
        const bounds = element.getBoundingClientRect();
        const overlaps = [
          ".h6-map-controls",
          ".h6-top-info",
          ".h6-dock",
          "[data-testid='scene-extras-toggle']",
        ].filter((selector) => {
          const other = document.querySelector(selector)!.getBoundingClientRect();
          return (
            bounds.left < other.right &&
            bounds.right > other.left &&
            bounds.top < other.bottom &&
            bounds.bottom > other.top
          );
        });
        for (const button of element.querySelectorAll("button")) {
          const box = button.getBoundingClientRect();
          if (
            box.width < 44 ||
            box.height < 44 ||
            !button.contains(
              document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2),
            )
          ) {
            overlaps.push(button.getAttribute("aria-label") ?? button.textContent ?? "button");
          }
        }
        return overlaps;
      });
      expect(conflicts, `${name} at ${viewport.width}x${viewport.height}`).toEqual([]);
      if (name === "Ngồi sau xe ôm") {
        await panel.getByRole("button", { name: "Tạm dừng chuyến" }).click();
        await panel.getByRole("button", { name: "Tiếp tục chuyến" }).click();
      }
    }
    await page.getByRole("button", { name: "Thoát POV" }).click();
    await expect(page.locator("main")).toHaveAttribute("data-view-mode", "diorama");
  }
});

test("Plan can pan, then home reset returns to the home-centred Diorama", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openHome(page);
  const state = await page.locator("#scene-root").getAttribute("data-scene-state");
  if (process.env["REQUIRE_WEBGL2"] === "1") expect(state).toBe("ready");
  test.skip(state !== "ready", "WebGL2 unavailable; camera reset rendering NOT_VERIFIED.");

  const scene = page.getByTestId("demo-scene");
  await page.getByRole("radio", { name: "Mặt bằng", exact: true }).click();
  const canvas = page.locator("#scene-root canvas");
  await canvas.focus();
  expect(await cameraTargetsHome(page)).toBe(true);
  await page.keyboard.press("ArrowRight");
  await expect(scene).toHaveAttribute("data-plan-pan-revision", /[1-9]/);
  expect(await cameraTargetsHome(page)).toBe(false);
  await page.getByRole("button", { name: "Về nhà mình", exact: true }).click();
  await expect(page.locator("main")).toHaveAttribute("data-view-mode", "diorama");
  await expect(scene).toHaveAttribute("data-camera-type", "PerspectiveCamera");
  await expect(scene).toHaveAttribute("data-camera-settled", "true", { timeout: 30000 });
  expect(await cameraTargetsHome(page)).toBe(true);
});

test("owner-provided OSM neighborhood renders and survives a route remount", async ({ page }) => {
  await openHome(page);
  const state = await page.locator("#scene-root").getAttribute("data-scene-state");
  if (process.env["REQUIRE_WEBGL2"] === "1") expect(state).toBe("ready");
  test.skip(state !== "ready", "WebGL2 unavailable; rendered-world lifecycle NOT_VERIFIED.");

  const scene = page.getByTestId("demo-scene");
  await expect(page.locator("#scene-root canvas")).toHaveCount(1);
  await expect(scene).toHaveAttribute("data-world-mode", "home");
  await expect(scene).toHaveAttribute("data-world-buildings", "931");
  await expect(scene).toHaveAttribute("data-world-roads", "138");
  await expect(scene).toHaveAttribute("data-infill-meshes", "2");
  await expect(scene).toHaveAttribute("data-infill-count", "116");
  await expect(scene).toHaveAttribute("data-infill-origin", "estimated_infill");
  await expect(scene).toHaveAttribute("data-raised-sidewalk-meshes", "1");
  await expect(scene).toHaveAttribute("data-verification-status", "REAL_WORLD_NOT_VERIFIED");
  await expect(scene).toHaveAttribute("data-active-worlds", "1");
  await expect(scene).toHaveAttribute("data-illustrative-details", "true");
  await page.getByRole("radio", { name: "Mặt bằng", exact: true }).click();
  await expect(scene).toHaveAttribute("data-camera-type", "OrthographicCamera");
  await expect(scene).toHaveAttribute("data-illustrative-details", "false");
  await page.getByRole("radio", { name: "Diorama", exact: true }).click();
  await expect(scene).toHaveAttribute("data-camera-type", "PerspectiveCamera");
  await expect(scene).toHaveAttribute("data-illustrative-details", "true");

  await page.getByRole("link", { name: "Giới thiệu", exact: true }).click();
  await expect(page).toHaveURL(/\/gioi-thieu$/);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(page.locator("main")).not.toContainText(/tiếng rao/i);
  await expect(page.locator("main")).toContainText(/Tết|Trung Thu/i);
  await expect(page.locator("main")).toContainText(/300 m/);
  await expect(page.locator("main")).toContainText(/estimated_infill/);
  await page.getByRole("link", { name: "Về phố", exact: true }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.locator("#scene-root")).toHaveAttribute("data-scene-state", "ready");
  await expect(page.locator("#scene-root canvas")).toHaveCount(1);

  await page.keyboard.press("2");
  await expect(scene).toHaveAttribute("data-time-minutes", "1170");
  await page.keyboard.press("1");
  await expect(scene).toHaveAttribute("data-time-minutes", "930");
  await page.keyboard.press("e");
  await expect(scene).toHaveAttribute("data-weather", "storm");
  await page.keyboard.press("m");
  await expect(page.locator("main")).toHaveAttribute("data-view-mode", "topdown");
  await page.keyboard.press("h");
  await expect(page.locator("main")).toHaveAttribute("data-view-mode", "diorama");
});
