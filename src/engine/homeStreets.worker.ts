import type { HomeStreets } from "./homeStreets";

function decompress(encoded: string) {
  const bytes = atob(encoded);
  const compressed = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) compressed[i] = bytes.charCodeAt(i);
  const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Response(stream);
}

async function unpack() {
  const [data, vertices] = await Promise.all([
    decompress("__HOME_STREETS_GZIP__").json(),
    decompress("__HOUSE_DATA_GZIP__").arrayBuffer(),
  ]);
  const { layout, ...streets } = data;
  // All roof, trim and window arrays share one transferable buffer.
  const houses: HomeStreets["houses"] = JSON.parse(layout, (_, value) =>
    value?.offset !== undefined ? new Float32Array(vertices, value.offset, value.count) : value,
  );
  self.postMessage({ ...streets, houses }, { transfer: [vertices] });
}

void unpack().catch(() => self.postMessage(null));
