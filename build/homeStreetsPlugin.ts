import { resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { runnerImport, type Plugin } from "vite";

export function homeStreetsPlugin(): Plugin {
  return {
    name: "home-streets",
    apply: "build",
    enforce: "pre",
    async transform(source, id) {
      if (!id.endsWith("/homeStreets.worker.ts")) return;
      this.addWatchFile(resolve("build/prepareHome.ts"));
      const { module, dependencies } = await runnerImport<typeof import("./prepareHome")>(
        "./build/prepareHome.ts",
        { configFile: false, resolve: { alias: { "@": resolve("src") } } },
      );
      for (const file of dependencies) this.addWatchFile(file);
      const { houses, ...streets } = module.prepareHome();
      const chunks: Buffer[] = [];
      let byteOffset = 0;
      const layout = JSON.stringify(houses, (_, value) => {
        if (!(value instanceof Float32Array)) return value;
        const offset = byteOffset;
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
        byteOffset += value.byteLength;
        return { offset, count: value.length };
      });
      const encoded = gzipSync(JSON.stringify({ ...streets, layout }), { level: 9 });
      const vertices = gzipSync(Buffer.concat(chunks), { level: 9 });
      if (!source.includes("__HOME_STREETS_GZIP__") || !source.includes("__HOUSE_DATA_GZIP__"))
        this.error("Missing street plan placeholder");
      return source
        .replace("__HOME_STREETS_GZIP__", encoded.toString("base64"))
        .replace("__HOUSE_DATA_GZIP__", vertices.toString("base64"));
    },
  };
}
