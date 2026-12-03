import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { access, copyFile, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  createSQLiteDocumentStore,
  serializeSQLiteDatabase,
  withSQLiteInspectionStores,
} from "../../src/storage/sqlite";
import { withSQLiteInspectionFile } from "../../src/storage/sqliteInspection";

async function withDirectory(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "gm-inspection-test-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function standalone(path: string, value: string): Promise<void> {
  const db = new Database(":memory:");
  try {
    db.exec("CREATE TABLE notes(value TEXT)");
    db.query("INSERT INTO notes VALUES (?)").run(value);
    const image = db.serialize();
    image[18] = 2;
    image[19] = 2;
    await writeFile(path, image);
  } finally {
    db.close();
  }
}

describe("read-only SQLite inspection", () => {
  it("keeps one live read transaction for the command and releases it afterward", async () => {
    await withDirectory(async (root) => {
      const path = join(root, "live.sqlite");
      const writer = createSQLiteDocumentStore(path);
      await writer.set("notes", "key", { id: "key", owner: "first" });
      await withSQLiteInspectionStores(path, false, async ({ documentStore }) => {
        const before = await documentStore.get("notes", "key");
        await writer.set("notes", "key", { id: "key", owner: "next" });
        expect(await documentStore.get("notes", "key")).toEqual(before);
      });
      expect(await withSQLiteInspectionStores(path, false, ({ documentStore }) =>
        documentStore.get("notes", "key")
      )).toEqual({ id: "key", owner: "next" });
      const db = new Database(path);
      try {
        expect(db.query("PRAGMA wal_checkpoint(TRUNCATE)").get()).toMatchObject({ busy: 0 });
      } finally {
        db.close();
      }
    });
  });

  it("uses live WAL pages when a writer starts while the main file is being copied", async () => {
    await withDirectory(async (root) => {
      const path = join(root, "restored.sqlite");
      await standalone(path, "first");
      let writer: Database | undefined;
      try {
        await withSQLiteInspectionFile(path, async (file, mode) => {
          expect(mode).toBe("live");
          const db = new Database(file, { readonly: true });
          try {
            expect(db.query("SELECT value FROM notes ORDER BY rowid").all()).toEqual([
              { value: "first" }, { value: "new commit" },
            ]);
          } finally {
            db.close();
          }
        }, async (source, copy) => {
          await copyFile(source, copy);
          writer = new Database(source);
          writer.exec("INSERT INTO notes VALUES ('new commit')");
          return "copied";
        });
      } finally {
        writer?.close();
      }
    });
  });

  it("retries a replaced file and removes both private copies even if the reader fails", async () => {
    await withDirectory(async (root) => {
      const path = join(root, "restored.sqlite");
      const next = join(root, "next.sqlite");
      await standalone(path, "old");
      await standalone(next, "new");
      const copies: string[] = [];
      await expect(withSQLiteInspectionFile(path, async (file, mode) => {
        expect(file).toBe(copies[1]!);
        expect(mode).toBe("immutable");
        const db = Database.deserialize(serializeSQLiteDatabase(file, mode), true);
        try {
          expect(db.query("SELECT value FROM notes").get()).toEqual({ value: "new" });
        } finally {
          db.close();
        }
        throw new Error("reader failed");
      }, async (source, copy) => {
        await copyFile(source, copy);
        copies.push(copy);
        if (copies.length === 1) await rename(next, path);
        return "copied";
      })).rejects.toThrow("reader failed");
      expect(copies).toHaveLength(2);
      for (const copy of copies) {
        await expect(access(dirname(copy))).rejects.toMatchObject({ code: "ENOENT" });
      }
    });
  });
});
