import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parsePackageGeoreference } from "../../src/world/packageGeoreference";
import { writeSnapshotAtomically } from "./fetch-home-300m-inputs";
import { encodeHomeSource } from "./home-source-offsets";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

export function encodeGeoJsonSnapshot(input: string, output: string) {
  const rawPath = realpathSync(input);
  const relative = path.relative(realpathSync(root), rawPath);
  if (!(path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep)))
    throw new Error("HOME_SOURCE_INPUT_MUST_BE_EXTERNAL");
  if (!output.endsWith(".offsets.json")) throw new Error("HOME_SOURCE_OUTPUT_INVALID");
  const target = statSync(path.resolve(output), { bigint: true, throwIfNoEntry: false });
  if (target) {
    const source = statSync(rawPath, { bigint: true });
    if (source.dev === target.dev && source.ino === target.ino) {
      throw new Error("HOME_SOURCE_OUTPUT_INVALID");
    }
  }
  const companion = parsePackageGeoreference(
    readFileSync(path.join(root, "src/world/data/homeNeighborhood.georef.json"), "utf8"),
  );
  if (!companion) throw new Error("HOME_SOURCE_COMPANION_INVALID");
  const bytes = readFileSync(rawPath);
  const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const encoded = encodeHomeSource(raw, companion.origin);
  if (JSON.parse(encoded).type !== "FeatureCollection")
    throw new Error("HOME_SOURCE_GEOJSON_REQUIRED");
  writeSnapshotAtomically(output, encoded);
  return createHash("sha256").update(bytes).digest("hex");
}

if ((import.meta as ImportMeta & { main?: boolean }).main) {
  const args = process.argv.slice(2);
  if (args.length !== 2)
    throw new Error("Usage: encode-home-source.ts <external-geojson> <output.offsets.json>");
  try {
    console.log("sourceSha256", encodeGeoJsonSnapshot(args[0]!, args[1]!));
  } catch (error) {
    const code =
      error instanceof Error && /^(HOME_SOURCE_|SNAPSHOT_|REBUILD_)[A-Z_]+$/.test(error.message)
        ? error.message
        : "HOME_SOURCE_CONVERSION_FAILED";
    console.error(code);
    process.exitCode = 1;
  }
}
