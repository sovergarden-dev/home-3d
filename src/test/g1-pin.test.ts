import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { WorldPackage } from "@/world/schema";
import { HOME_NEIGHBORHOOD } from "@/world/homeNeighborhood";

// G1 is pinned as a literal on purpose: the existing package test compares the JSON against
// HOME_GEOREFERENCE.packageSha256, which would still pass if both files were edited together.
const G1 = "778326b86efb27bca93b269a2809b80325b02fcdac12de794f27cdb2ff4c975a";
const HOME_58_SHA256 = "29ff79f01050d310f13d61aebe0bfd3b7b4c8cca9b3706da37cccaaffd2af4ac";
const dataDir = path.resolve(__dirname, "../world/data");

describe("G1 neighborhood hash pin", () => {
  it("keeps the canonical home neighborhood package parsed JSON serialization stable", () => {
    const text = readFileSync(path.join(dataDir, "homeNeighborhood.json"), "utf8");
    const sha = createHash("sha256")
      .update(JSON.stringify(JSON.parse(text)))
      .digest("hex");
    expect(sha).toBe(G1);
  });

  it("keeps the georeference bound to G1 with its origin", () => {
    const georef = JSON.parse(
      readFileSync(path.join(dataDir, "homeNeighborhood.georef.json"), "utf8"),
    ) as { packageSha256?: string; origin?: { latitude?: number; longitude?: number } };
    expect(georef.packageSha256).toBe(G1);
    expect(georef.origin).toBeDefined();
    expect(
      createHash("sha256")
        .update(JSON.stringify(Object.entries(georef.origin!).sort()))
        .digest("hex"),
    ).toBe("0231b278d5a4cd519f628894f6443516fccd88ec4658bba61ac5957e4a1d4c5f");
  });

  it("pins building-focal-home (#58) base and effective geometry byte-identically", () => {
    const pkg = JSON.parse(
      readFileSync(path.join(dataDir, "homeNeighborhood.json"), "utf8"),
    ) as WorldPackage;
    const baseHome = pkg.world.buildings.find((b) => b.localId === "building-focal-home");
    const effectiveHome = HOME_NEIGHBORHOOD.buildings.find(
      (b) => b.localId === "building-focal-home",
    );
    expect(baseHome).toBeDefined();
    expect(effectiveHome).toBeDefined();
    expect(pkg.overrides?.overrides ?? []).toHaveLength(0);
    const hashOf = (value: unknown) =>
      createHash("sha256").update(JSON.stringify(value)).digest("hex");
    expect(hashOf(baseHome)).toBe(HOME_58_SHA256);
    expect(hashOf(effectiveHome)).toBe(HOME_58_SHA256);
  });
});
