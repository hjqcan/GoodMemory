import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addDeclarationImportExtensionsInDirectory,
} from "../../scripts/add-declaration-import-extensions";

describe("declaration import extensions", () => {
  let distDir: string;

  beforeEach(async () => {
    distDir = await mkdtemp(join(tmpdir(), "goodmemory-declarations-"));
    await mkdir(join(distDir, "domain"), { recursive: true });
    await mkdir(join(distDir, "language"), { recursive: true });
    await writeFile(join(distDir, "domain/scope.d.ts"), "export type MemoryScope = { userId: string };\n");
    await writeFile(join(distDir, "language/index.d.ts"), "export type LanguagePack = { id: string };\n");
  });

  afterEach(async () => {
    await rm(distDir, { recursive: true, force: true });
  });

  it("completes file and directory specifiers in every import form", async () => {
    await writeFile(
      join(distDir, "index.d.ts"),
      [
        'import type { MemoryScope } from "./domain/scope";',
        'export { type LanguagePack } from "./language";',
        'export type Lazy = import("./domain/scope").MemoryScope;',
        'import "./domain/scope";',
        'import type { ZodType } from "zod";',
        'export * from "./domain/scope.js";',
        "",
      ].join("\n"),
    );

    expect(await addDeclarationImportExtensionsInDirectory(distDir)).toBe(1);
    expect(await readFile(join(distDir, "index.d.ts"), "utf8")).toBe(
      [
        'import type { MemoryScope } from "./domain/scope.js";',
        'export { type LanguagePack } from "./language/index.js";',
        'export type Lazy = import("./domain/scope.js").MemoryScope;',
        'import "./domain/scope.js";',
        'import type { ZodType } from "zod";',
        'export * from "./domain/scope.js";',
        "",
      ].join("\n"),
    );
  });

  it("fails the build when a specifier names no emitted declaration", async () => {
    await writeFile(join(distDir, "index.d.ts"), 'export * from "./missing";\n');

    await expect(addDeclarationImportExtensionsInDirectory(distDir)).rejects.toThrow(
      'imports "./missing", which names no emitted declaration file.',
    );
  });
});
