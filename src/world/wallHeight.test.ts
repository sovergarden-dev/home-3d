import { describe, expect, it } from "vitest";
import { renderedBuildingElementTopElevation } from "./geometry";
import type { SurfaceGeometry } from "./schema";
import { assessWallHeight } from "./wallHeight";

describe("assessWallHeight", () => {
  it("keeps a no-level inferred class prior flat instead of rendering its placeholder height", () => {
    expect(
      assessWallHeight(
        {
          wallHeight: 6,
          attributes: {
            wallHeight: { source: "osm", quality: "inferred" },
            levels: { source: "osm", quality: "unknown" },
          },
        },
        false,
      ),
    ).toEqual({ status: "unknown", renderedHeight: 0 });
  });

  it("renders a height inferred from source levels and keeps it marked inferred", () => {
    expect(
      assessWallHeight(
        {
          wallHeight: 6.4,
          levels: 2,
          attributes: {
            wallHeight: { source: "osm", quality: "inferred" },
            levels: { source: "osm", quality: "source_only" },
          },
        },
        false,
      ),
    ).toEqual({ status: "inferred", renderedHeight: 6.4 });
  });

  it("renders a source-only height as known", () => {
    expect(
      assessWallHeight(
        {
          wallHeight: 8,
          attributes: { wallHeight: { source: "osm", quality: "source_only" } },
        },
        false,
      ),
    ).toEqual({ status: "known", renderedHeight: 8 });
  });

  it("renders explicit user overrides as inferred", () => {
    expect(
      assessWallHeight(
        {
          wallHeight: 5.5,
          attributes: {
            wallHeight: { source: "manual_override", quality: "inferred" },
          },
        },
        false,
      ),
    ).toEqual({ status: "inferred", renderedHeight: 5.5 });
  });

  it("keeps authored synthetic fixtures renderable", () => {
    expect(assessWallHeight({ wallHeight: 10 }, true)).toEqual({
      status: "synthetic",
      renderedHeight: 10,
    });
  });

  it("renders inferred wall height derived with inferred roof evidence while keeping bare class priors unknown", () => {
    expect(
      assessWallHeight(
        {
          wallHeight: 7.2,
          roofHeight: 2.8,
          attributes: {
            wallHeight: { source: "osm", quality: "inferred" },
            roofHeight: { source: "osm", quality: "inferred" },
          },
        },
        false,
      ),
    ).toEqual({ status: "inferred", renderedHeight: 7.2 });

    expect(
      assessWallHeight(
        {
          wallHeight: 7.2,
          attributes: { wallHeight: { source: "osm", quality: "inferred" } },
        },
        false,
      ),
    ).toEqual({ status: "unknown", renderedHeight: 0 });
  });

  it("renders inferred wall height derived from inherited baseElevation provenance while rejecting unknown provenance", () => {
    expect(
      assessWallHeight(
        {
          wallHeight: 13.6,
          attributes: {
            wallHeight: { source: "osm", quality: "inferred" },
            baseElevation: { source: "osm", quality: "inferred" },
          },
        },
        false,
      ),
    ).toEqual({ status: "inferred", renderedHeight: 13.6 });

    expect(
      assessWallHeight(
        {
          wallHeight: 13.6,
          attributes: {
            wallHeight: { source: "osm", quality: "inferred" },
            baseElevation: { source: "osm", quality: "unknown" },
          },
        },
        false,
      ),
    ).toEqual({ status: "unknown", renderedHeight: 0 });
  });

  it("matches assessWallHeight in renderedBuildingElementTopElevation for bare inferred vs supported heights", () => {
    const geometry: SurfaceGeometry = {
      type: "Polygon",
      coordinates: [
        [
          [0, 0],
          [6, 0],
          [6, 6],
          [0, 6],
          [0, 0],
        ],
      ],
    };
    expect(
      renderedBuildingElementTopElevation(
        {
          geometry,
          wallHeight: 7.2,
          attributes: { wallHeight: { source: "osm", quality: "inferred" } },
        },
        0,
      ),
    ).toEqual({ baseY: 0, topY: Infinity, heightKnown: false });

    expect(
      renderedBuildingElementTopElevation(
        {
          geometry,
          wallHeight: 7.2,
          levels: 2,
          attributes: { wallHeight: { source: "osm", quality: "inferred" } },
        },
        0,
      ),
    ).toEqual({ baseY: 0, topY: 7.2, heightKnown: true });

    expect(
      renderedBuildingElementTopElevation(
        {
          geometry,
          wallHeight: 7.2,
          attributes: { wallHeight: { source: "osm", quality: "inferred" } },
        },
        0,
        Infinity,
        undefined,
        true,
      ),
    ).toEqual({ baseY: 0, topY: 7.2, heightKnown: true });
  });
});
