interface BunFile {
  text(): Promise<string>;
  json(): Promise<unknown>;
}

declare const Bun: {
  argv: string[];
  file(path: string | URL): BunFile;
  write(path: string, data: string): Promise<number>;
};

interface ImportMeta {
  main?: boolean;
}
