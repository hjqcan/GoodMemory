import { describe, expect, it } from "bun:test";
import { createGoodMemory } from "../../src";
import { createGoodMemoryRuntimeKit } from "../../src/runtime-kit";

const scope = { userId: "writer", workspaceId: "test-book", sessionId: "draft" };

describe("Chinese personal tasks in mixed-source conversations", () => {
  it.each([
    "先把目录列好，到这里停，我会自己在工作台提交。",
    "这场我要看双方自己报价、自己成交。",
    "让学徒心想「下一回我还得请她来做」，然后收场。",
    "学徒说「我今天还需要归档」。",
    "客人说「我毕业于焊接专业。我一直用铅笔」。",
    "ASSISTANT:\n我还需要核对报价。",
    "这次我需要你把两份报价列出来。",
    "这段我更喜欢留白。",
    "我会游泳。",
    "我会在周边游泳。",
  ])("does not write a fact or an episode for %s", async (content) => {
    const memory = createGoodMemory({ storage: { provider: "memory" } });
    await createGoodMemoryRuntimeKit({ memory }).afterModelCall({
      scope,
      messages: [{ role: "user", content, id: "request" }],
      assistantText: "稿件已写好，客人得到了重新报价的机会。",
      writeback: { mode: "selective", annotation: "durable_candidate", policy: "allow" },
    });
    const { durable } = await memory.exportMemory({ scope });
    expect(durable.facts).toEqual([]);
    expect(durable.episodes).toEqual([]);
    expect(durable.preferences).toEqual([]);
    expect(durable.feedback).toEqual([]);
    expect(durable.evidence).toEqual([]);
    expect(durable.sourceMessages?.some((message) => message.content === content)).toBe(true);
  });

  it("keeps the speaker when the author explicitly asks to remember a quotation", async () => {
    const memory = createGoodMemory({ storage: { provider: "memory" } });
    const claim = "那位学徒的原话是「我今天还需要归档」";
    await memory.remember({ scope, messages: [{ role: "user", content: `请记住，${claim}。` }] });
    const { durable } = await memory.exportMemory({ scope });
    expect(durable.facts.map(({ content }) => content)).toEqual([claim]);
    expect(durable.facts[0]?.factKind).toBeUndefined();
  });

  it.each([
    ["zh-CN", "我明天会核对两份报价。"],
    ["zh-TW", "我明天會核對兩份報價。"],
    ["zh-CN", "明天我会核对两份报价。"],
    ["zh-CN", "我今天需要了解两份报价。"],
    ["zh-CN", "我打算重读「甲，乙」这一节。"],
  ])("keeps the author's actual plan, timing and quoted object (%s, %s)", async (locale, plan) => {
    const memory = createGoodMemory({ storage: { provider: "memory" } });
    await memory.remember({
      scope, locale,
      messages: [{ role: "user", content: `她说「我还得换纸」。${plan}我偏好短段落。` }],
    });
    const { durable } = await memory.exportMemory({ scope });
    expect(durable.facts.map(({ content, factKind }) => ({ content, factKind })))
      .toEqual([{ content: plan, factKind: "open_loop" }]);
    expect(durable.preferences.map(({ value }) => value)).toEqual(["短段落"]);
  });

  it.each([
    "这份报纸提到了展览的机会。",
    "她说「我会校准压力计」。",
  ])("does not treat a report as assistant follow-through: %s", async (assistant) => {
    const memory = createGoodMemory({ storage: { provider: "memory" } });
    await memory.remember({ scope, messages: [
      { role: "user", content: "我还需要校准压力计。" },
      { role: "assistant", content: assistant },
    ] });
    const { durable } = await memory.exportMemory({ scope });
    expect(durable.facts.map(({ factKind }) => factKind)).toEqual(["open_loop"]);
    expect(durable.episodes).toEqual([]);
  });

  it.each(["。\n", "，"])("keeps standing guidance beside local directions during assisted extraction (%j)", async (separator) => {
    const inspected: string[] = [];
    const memory = createGoodMemory({
      storage: { provider: "memory" },
      adapters: { assistedExtractor: {
        async extract(input) {
          inspected.push(input.messages[0]!.content);
          return { ignoredMessageCount: 0, candidates: [{
            id: "lost-scope", kindHint: "fact", explicitness: "explicit",
            content: "我仍需看双方自己报价。", sourceRole: "user", sourceMessageIndex: 0,
            metadata: { factKind: "open_loop", category: "personal" },
          }] };
        },
      } },
    });
    const rule = "以后请用动作交代关键收支。";
    await memory.remember({ scope, extractionStrategy: "llm-assisted", messages: [{
      role: "user",
      content: `先把目录列好，到这里停，我会自己在工作台提交。这场我要看双方自己报价${separator}${rule}`,
    }] });
    const { durable } = await memory.exportMemory({ scope });
    expect(inspected).toEqual([rule]);
    expect(durable.feedback.map(({ rule }) => rule)).toEqual([rule]);
    expect(durable.facts).toEqual([]);
  });

  it.each([true, false])("rejects an assisted task sourced only to another speaker (typed: %s)", async (typed) => {
    const memory = createGoodMemory({
      storage: { provider: "memory" },
      adapters: { assistedExtractor: {
        async extract() {
          return { ignoredMessageCount: 0, candidates: [{
            id: "borrowed", kindHint: "fact", explicitness: "explicit",
            content: "我仍需请她来做。", sourceRole: "user", sourceMessageIndex: 0,
            ...(typed && { metadata: { factKind: "open_loop" as const, category: "personal" as const } }),
          }] };
        },
      } },
    });
    const result = await memory.remember({ scope, extractionStrategy: "llm-assisted", messages: [
      { role: "user", content: "徒弟想道「下回我还得请她来做」。我偏好短段落。" },
    ] });
    const { durable } = await memory.exportMemory({ scope });
    expect(result.events.some(({ reason }) => reason === "unattributed_personal_claim")).toBe(true);
    expect(durable.facts).toEqual([]);
    expect(durable.preferences.map(({ value }) => value)).toEqual(["短段落"]);
  });
});
