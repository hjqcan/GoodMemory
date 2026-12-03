import { expect, test } from "bun:test";
import { createGoodMemory } from "../../src";

test("a stated writing preference keeps its activity qualifier", async () => {
  const memory = createGoodMemory({ storage: { provider: "memory" } });
  const scope = { userId: "writer" };
  await memory.remember({ scope, messages: [{ role: "user", content: "我写作时更喜欢短段落。" }] });
  const rows = (await memory.exportMemory({ scope })).durable.preferences;
  expect(rows.map(r => r.value)).toEqual(["我写作时更喜欢短段落"]);
});

test("archiving excludes a record from recall while retaining it and its source for restoration", async () => {
  const memory = createGoodMemory({ storage: { provider: "memory" } });
  const scope = { userId: "writer", workspaceId: "one", agentId: "editor" };
  await memory.remember({ scope, messages: [{ role: "user", content: "我偏好短段落。" }] });
  const { durable } = await memory.exportMemory({ scope });
  const id = durable.preferences[0]!.id;
  const request = { scope, memoryType: "preference" as const, memoryId: id, active: false };
  expect(await memory.setMemoryActive!({ ...request, scope: { ...scope, workspaceId: "two" } })).toBe(false);
  expect(await memory.setMemoryActive!(request)).toBe(true);
  expect(await memory.setMemoryActive!(request)).toBe(true);
  expect((await memory.recall({ scope, query: "我的段落偏好是什么？" })).preferences).toHaveLength(0);
  const archive = (await memory.exportMemory({ scope })).durable;
  expect(archive.preferences[0]?.lifecycle).toBe("inactive");
  expect(archive.evidence).toEqual(durable.evidence);
  expect(await memory.setMemoryActive!({ ...request, active: true })).toBe(true);
  expect((await memory.recall({ scope, query: "我的段落偏好是什么？" })).preferences.map(r => r.id)).toContain(id);
});
