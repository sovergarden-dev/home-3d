import {
  BED_HALF_WIDTH,
  PLATFORM_HALF_WIDTH,
  SHELTER,
  type TrafficIsland,
  type planSouthMedian,
} from "@/world/enrichment/boulevard";
import { pushFaceBox, type DetailBox } from "./focalDetails";
import type { LandmarkSign } from "./landmarkSigns";
import type { StreetTree } from "./streetTrees";

const curb = "#cac5b5";
const enamel = "#155957";
const metal = "#718585";
const deck = SHELTER.deck;

function addShelter(
  island: TrafficIsland,
  details: DetailBox[],
  signs: LandmarkSign[],
  lights: DetailBox[],
) {
  const { face, stop } = island;
  const width = PLATFORM_HALF_WIDTH * 2;
  const roof = deck + 2.82;
  const { post, rail } = SHELTER;
  const postSpacing = post.offset;
  const frame = {
    ...face,
    midX: face.midX + face.ex * stop,
    midZ: face.midZ + face.ez * stop,
    length: width,
  };
  for (const side of [-1, 1]) {
    const at = side * postSpacing;
    pushFaceBox(
      details,
      frame,
      at,
      deck + 0.12,
      post.back,
      post.front,
      post.width,
      0.24,
      "#465c5a",
    );
    pushFaceBox(details, frame, at, (deck + roof) / 2, -0.88, -0.72, 0.14, roof - deck, enamel);
    pushFaceBox(details, frame, at, roof - 0.14, -1.06, 1.02, 0.12, 0.18, metal);
    pushFaceBox(details, frame, at, roof - 0.43, -0.79, 0.39, 0.09, 0.11, enamel, -0.39);
  }
  for (const y of [deck + 0.6, roof - 0.36]) {
    pushFaceBox(details, frame, 0, y, rail.back, rail.front, rail.width, 0.07, metal);
  }
  for (const at of [-0.85, 0.75]) {
    pushFaceBox(details, frame, at, deck + 1.53, -0.84, -0.76, 0.07, 1.88, metal);
  }
  pushFaceBox(details, frame, 0, roof, -1.14, 1.13, width, 0.12, "#d9e5df");
  pushFaceBox(details, frame, 0, roof - 0.06, -1.18, -1.08, width, 0.23, enamel);
  for (const side of [-1, 1]) {
    pushFaceBox(lights, frame, side * 1.22, roof - 0.09, -0.2, 0.05, 1.48, 0.06, "#fff1cd");
    pushFaceBox(
      details,
      frame,
      side * postSpacing,
      deck + 1.02,
      -0.91,
      -0.68,
      0.15,
      0.12,
      "#f6be50",
    );
  }
  pushFaceBox(details, frame, 0, roof - 0.1, 1, 1.16, width, 0.44, enamel);
  pushFaceBox(details, frame, 0, roof - 0.27, 1.16, 1.18, width, 0.06, "#e2b348");
  signs.push({
    face: frame,
    title: "RẠP ĐẠI QUANG",
    height: roof - 0.07,
    rise: 0.31,
    width: 3.64,
    offset: 1.19,
    ground: enamel,
    ink: "#fffdeb",
    lightEntrance: true,
  });

  const bench = SHELTER.bench.center;
  for (const side of [-1, 1]) {
    pushFaceBox(details, frame, bench + side * 1.16, deck + 0.2, -0.55, -0.27, 0.14, 0.4, metal);
  }
  for (let i = 0; i < 4; i++) {
    const edge = SHELTER.bench.front - i * 0.14;
    pushFaceBox(
      details,
      frame,
      bench,
      deck + 0.46,
      edge - 0.12,
      edge,
      SHELTER.bench.width,
      0.1,
      "#bb824a",
    );
  }
  for (const y of [0.69, 0.89]) {
    pushFaceBox(
      details,
      frame,
      bench,
      deck + y,
      SHELTER.bench.back,
      -0.65,
      SHELTER.bench.width,
      0.15,
      "#bc8954",
    );
  }
  for (const at of [-2.05, -0.53, 0.66]) {
    pushFaceBox(details, frame, at, deck + 0.7, -0.72, -0.57, 0.06, 0.55, metal);
    pushFaceBox(details, frame, at, deck + 0.68, -0.62, -0.16, 0.055, 0.055, metal);
  }

  const board = SHELTER.board.center;
  const yellow = "#e2b348";
  pushFaceBox(details, frame, 0, deck + 0.005, 0.95, 1.06, width + 1.2, 0.01, yellow);
  pushFaceBox(details, frame, 0, roof - 0.15, -1.2, -1.18, width, 0.045, yellow);
  pushFaceBox(details, frame, board, 1.64, -0.88, -0.69, SHELTER.board.width, 1.84, enamel);
  pushFaceBox(details, frame, board, 1.64, -0.69, -0.65, 1.25, 1.72, "#e6ebd8");
  const white = "#edf2ed";
  pushFaceBox(details, frame, board, 1.64, -0.91, -0.88, 1.29, 1.74, "#255679");
  pushFaceBox(details, frame, board, 1.69, -0.935, -0.91, 0.87, 0.97, white);
  pushFaceBox(details, frame, board, 1.77, -0.95, -0.935, 0.73, 0.46, "#255679");
  pushFaceBox(details, frame, board, 2.095, -0.95, -0.935, 0.42, 0.08, "#255679");
  for (const side of [-1, 1]) {
    pushFaceBox(
      details,
      frame,
      board + side * 0.29,
      1.14,
      SHELTER.board.back,
      -0.91,
      0.14,
      0.16,
      white,
    );
    pushFaceBox(details, frame, board + side * 0.28, 1.36, -0.95, -0.935, 0.15, 0.09, yellow);
  }
  for (const [index, ink] of ["#b34a30", "#2c6987", "#699355"].entries()) {
    const y = 2.23 - index * 0.5;
    pushFaceBox(details, frame, board, y, -0.65, -0.63, 1.02, 0.045, ink);
    for (let i = -2; i <= 2; i++) {
      pushFaceBox(details, frame, board + i * 0.24, y, -0.63, SHELTER.board.front, 0.08, 0.09, ink);
    }
    pushFaceBox(details, frame, board, y - 0.17, -0.65, -0.63, 0.9, 0.07, metal);
  }
}

export function addSouthMedian(
  { face, beds }: ReturnType<typeof planSouthMedian>,
  details: DetailBox[],
  foliage: DetailBox[],
) {
  const width = BED_HALF_WIDTH;
  for (const { start, end } of beds) {
    const length = end - start;
    const center = (start + end) / 2;
    pushFaceBox(details, face, center, 0.09, -width, width, length, 0.18, curb);
    pushFaceBox(
      details,
      face,
      center,
      0.19,
      -width + 0.14,
      width - 0.14,
      length - 0.3,
      0.05,
      "#5d753e",
    );
    const count = Math.ceil(length / 1.1);
    for (let i = 0; i < count; i++) {
      const x = start + ((i + 0.5) / count) * length;
      const side = Math.sin(x) * 0.18;
      pushFaceBox(
        foliage,
        face,
        x,
        0.37,
        side - 0.85,
        side + 0.85,
        1.68,
        0.63,
        i % 2 ? "#638d48" : "#577e37",
      );
      if (i % 3 === 1) {
        pushFaceBox(foliage, face, x, 0.59, side - 0.37, side + 0.37, 0.71, 0.2, "#c28540");
      }
    }
  }
}

export function addBoulevard(
  islands: TrafficIsland[],
  details: DetailBox[],
  foliage: DetailBox[],
  signs: LandmarkSign[],
  trees: StreetTree[],
  lights: DetailBox[],
) {
  for (const island of islands) {
    const { face, width } = island;
    const half = width / 2;
    pushFaceBox(details, face, 0, 0.11, -half, half, face.length - 1, 0.16, curb);
    for (const end of [-1, 1]) {
      for (let i = 0; i < 4; i++) {
        const along = end * ((face.length - 1) / 2 + 0.125 * (i + 0.5));
        const radius = half - (i + 1) ** 2 * 0.036;
        pushFaceBox(details, face, along, 0.11, -radius, radius, 0.125, 0.16, curb);
      }
    }
    for (const { start, end } of island.beds) {
      const length = end - start;
      const middle = (start + end) / 2;
      pushFaceBox(
        details,
        face,
        middle,
        deck + 0.02,
        -BED_HALF_WIDTH,
        BED_HALF_WIDTH,
        length,
        0.04,
        "#667543",
      );
      for (const side of [-1, 1]) {
        pushFaceBox(
          details,
          face,
          middle,
          deck + 0.055,
          side - 0.07,
          side + 0.07,
          length,
          0.11,
          "#a9ac97",
        );
      }
      const shrubs = Math.ceil(length / 1.3);
      for (let i = 0; i < shrubs; i++) {
        const x = start + ((i + 0.5) * length) / shrubs;
        const height = 0.6 + Math.cos(x * 2.1) * 0.11;
        const color = i % 3 === 0 ? "#668837" : "#547d35";
        pushFaceBox(foliage, face, x, 0.42, -0.93, 0.93, 1.93, height, color);
        const offset = Math.sin(x * 3.7) * 0.38;
        pushFaceBox(
          foliage,
          face,
          x + 0.25,
          0.54,
          offset - 0.48,
          offset + 0.48,
          1.09,
          height * 0.8,
          i % 2 ? "#699343" : "#598436",
        );
      }
      const count = Math.max(1, Math.floor(length / 10));
      for (let i = 0; i < count; i++) {
        const at = start + ((i + 0.5) * length) / count;
        // Keep the view from either shelter across to the opposite frontage open.
        if (islands.some(({ stop }) => Math.abs(at - stop) < 5)) continue;
        trees.push({
          x: face.midX + face.ex * at,
          z: face.midZ + face.ez * at,
          base: deck,
          height: 7.8 + Math.sin(at * 1.7) * 1.38,
        });
      }
    }
    addShelter(island, details, signs, lights);
  }
}
