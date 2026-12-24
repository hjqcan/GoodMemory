#!/usr/bin/env bun
/**
 * Node16/NodeNext consumers resolve relative specifiers in the declarations of
 * an ESM package like Node does: the file extension is mandatory. tsc emits the
 * specifiers exactly as written in the Bundler-resolved sources, so this step
 * completes every relative specifier in dist to the declaration file it names.
 */
import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_DIST_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "dist",
);

const RELATIVE_SPECIFIER_PATTERN =
  /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'])(\.{1,2}(?:\/[^"']*)?)\2/gu;

export function resolveDeclarationSpecifier(
  declarationFile: string,
  specifier: string,
): string {
  if (/\.(?:js|mjs|cjs|json)$/u.test(specifier)) {
    return specifier;
  }

  const target = resolve(dirname(declarationFile), specifier);
  if (existsSync(`${target}.d.ts`)) {
    return `${specifier}.js`;
  }
  if (existsSync(join(target, "index.d.ts"))) {
    return `${specifier.replace(/\/$/u, "")}/index.js`;
  }

  throw new Error(
    `${declarationFile} imports "${specifier}", which names no emitted declaration file.`,
  );
}

export function addDeclarationImportExtensions(
  declarationFile: string,
  source: string,
): string {
  return source.replace(
    RELATIVE_SPECIFIER_PATTERN,
    (_match, prefix: string, quote: string, specifier: string) =>
      `${prefix}${quote}${resolveDeclarationSpecifier(declarationFile, specifier)}${quote}`,
  );
}

export async function addDeclarationImportExtensionsInDirectory(
  distDir: string,
): Promise<number> {
  const entries = await readdir(distDir, { recursive: true });
  let rewrittenFiles = 0;

  for (const entry of entries) {
    if (!entry.endsWith(".d.ts")) {
      continue;
    }

    const declarationFile = join(distDir, entry);
    const source = await readFile(declarationFile, "utf8");
    const rewritten = addDeclarationImportExtensions(declarationFile, source);
    if (rewritten !== source) {
      await writeFile(declarationFile, rewritten, "utf8");
      rewrittenFiles += 1;
    }
  }

  return rewrittenFiles;
}

if (import.meta.main) {
  await addDeclarationImportExtensionsInDirectory(DEFAULT_DIST_DIR);
}
