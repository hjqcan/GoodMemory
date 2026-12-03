import { execFile } from "node:child_process";
import type { BigIntStats } from "node:fs";
import { lstat, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export async function findSqliteSidecar(path: string): Promise<string | undefined> {
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    try {
      await lstat(path + suffix);
      return suffix;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return undefined;
}

// On Unix, closing a raw descriptor for a database can release SQLite's locks
// held elsewhere in the same process. Keep the header read and copy in a child.
const copyWalImage = `
  const fs = require("node:fs");
  const { pipeline } = require("node:stream/promises");
  async function capture() {
    const [source, destination, dev, ino] = process.argv.slice(1);
    const fd = fs.openSync(source, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    try {
      const file = fs.fstatSync(fd, { bigint: true });
      if (!file.isFile() || String(file.dev) !== dev || String(file.ino) !== ino) return "changed";
      const header = Buffer.alloc(20);
      fs.readSync(fd, header, 0, header.length, 0);
      if (header.toString("latin1", 0, 16) !== "SQLite format 3\\0" ||
          header[18] !== 2 || header[19] !== 2) return "live";
      await pipeline(
        fs.createReadStream(source, { fd, autoClose: false, start: 0, end: Number(file.size) - 1 }),
        fs.createWriteStream(destination, { flags: "wx", mode: 0o600 })
      );
      return "copied";
    } finally {
      fs.closeSync(fd);
    }
  }
  capture().then(status => process.stdout.write(status), error => {
    process.stderr.write(error.message);
    process.exitCode = 1;
  });
`;

async function copyStandaloneWal(
  source: string, destination: string, expected: BigIntStats,
): Promise<"copied" | "live" | "changed"> {
  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      ["-e", copyWalImage, source, destination, String(expected.dev), String(expected.ino)],
      { cwd: dirname(destination) },
    );
    if (stdout === "copied" || stdout === "live" || stdout === "changed") return stdout;
    throw new Error("Unexpected SQLite copy result.");
  } catch (error) {
    const reason = (error as { stderr?: string }).stderr?.trim() || "copy process failed";
    throw new Error(`Cannot inspect SQLite file ${source}: ${reason}`, { cause: error });
  }
}

function sameFileRevision(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.nlink === b.nlink &&
    a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

export async function withSQLiteInspectionFile<T>(
  path: string,
  read: (file: string, source: "live" | "immutable") => Promise<T>,
  copyImage = copyStandaloneWal,
): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const source = await realpath(path);
    const before = await stat(source, { bigint: true });
    // Another hard link can have a journal under a different name.
    if (!before.isFile() || before.nlink !== 1n || await findSqliteSidecar(source)) {
      return read(source, "live");
    }
    const directory = await mkdtemp(join(tmpdir(), "goodmemory-inspect-"));
    try {
      const copy = join(directory, "memory.sqlite");
      const captured = await copyImage(source, copy, before);
      // A writer may have committed to the WAL without touching the main file.
      // A completed checkpoint or file replacement changes the main revision.
      const journal = await findSqliteSidecar(source);
      if (captured === "changed" || !sameFileRevision(before, await stat(path, { bigint: true }))) continue;
      if (captured === "live" || journal) return await read(source, "live");
      return await read(copy, "immutable");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
  throw new Error("The SQLite database changed during inspection. Retry with its current revision.");
}
