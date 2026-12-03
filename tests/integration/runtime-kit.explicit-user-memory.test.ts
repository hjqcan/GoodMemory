import { expect, it } from "bun:test";
import { createGoodMemory } from "../../src";
import { createGoodMemoryRuntimeKit } from "../../src/runtime-kit";

const scope = { userId: "author", workspaceId: "draft", sessionId: "one" };

it("saves only a verified workspace instruction from a mixed user message and retains the full source", async () => {
  const memory = createGoodMemory({ storage: { provider: "memory" } });
  const kit = createGoodMemoryRuntimeKit({ memory });
  const rule = "这个称呼在本书里弃用，读起来太像旧地名。";
  const content = "本章开头的对白可以留。" + rule + "结尾先收住。";
  const run = (excerpt: string) => kit.afterModelCall({
    ...request, messages: [{ role: "user", content, id: "mixed:user" }],
    writeback: { ...request.writeback, workspaceFeedbackExcerpt: excerpt },
  });
  expect((await run("虚构出来的约定")).requestSatisfied).toBe(false);
  expect((await run(rule)).requestSatisfied).toBe(true);
  const { durable } = await memory.exportMemory({ scope });
  expect(durable.feedback.map((r) => r.rule)).toEqual([rule]);
  const evidence = durable.evidence.find((e) => e.id === durable.feedback[0]?.evidence?.[0]);
  expect(evidence?.excerpt).toBe(rule);
  const source = durable.sourceMessages?.find((s) => s.sourceMessageId === "mixed:user");
  expect(source?.content).toBe(content);
  expect(evidence?.sourceRecordIds).toEqual([source!.id]);
  const recall = await createGoodMemoryRuntimeKit({ memory, includeWorkspaceFeedback: true }).beforeModelCall({
    scope: { ...scope, sessionId: "new" }, query: "你还找得到是哪一个、为什么吗？",
  });
  expect(recall.context.content.split(rule)).toHaveLength(2);
  expect(recall.context.content).not.toContain("本章开头的对白");
  expect(recall.recall?.metadata.hits.some((hit) => hit.id === evidence?.id)).toBe(false);
  expect(durable.sourceMessages?.some((s) => s.content === content && s.sourceMessageId === "mixed:user")).toBe(true);
});

it("delivers active standing instructions on a fresh short turn within the same workspace and policy", async () => {
  const first = "先让读者看见一个选择，到结尾再让人物明白它的分量。";
  const second = "转回主人公视角时，只写他当时能知道的事。";
  const denied = "只有编辑可以阅读这条约定。";
  const memory = createGoodMemory({
    storage: { provider: "memory" },
    policy: { shouldRecall: (row) => row.memoryType !== "feedback" || row.rule !== denied },
  });
  const kit = createGoodMemoryRuntimeKit({ memory, includeWorkspaceFeedback: true });
  for (const content of [first, second, denied]) {
    await kit.afterModelCall({ ...request, messages: [{ role: "user", content }] });
  }
  const ask = (workspaceId: string, extra = {}) => kit.beforeModelCall({
    scope: { ...scope, workspaceId, sessionId: "fresh" }, query: "接着写。", ...extra,
  });
  const answer = await ask("draft");
  expect(answer.context.content).toContain(first);
  expect(answer.context.content).toContain(second);
  expect(answer.context.content).not.toContain(denied);
  expect(answer.context.content.split(first)).toHaveLength(2);
  expect(answer.context.estimatedTokens).toBeLessThanOrEqual(512);
  expect((await ask("another")).context.content).not.toContain(first);
  expect((await ask("draft", { ignoreMemory: true })).context.content).not.toContain(first);
  expect((await ask("draft", { referenceTime: "2020-01-01T00:00:00Z" })).context.content).not.toContain(first);
});

it("prioritizes whole workspace rules within the prompt budget and reports only delivered rule IDs", async () => {
  const memory = createGoodMemory({ storage: { provider: "memory" }, retrieval: { preset: "recommended" } });
  const kit = createGoodMemoryRuntimeKit({ memory, includeWorkspaceFeedback: true });
  const small = ["对白留白。", "结尾停在动作上。", "优先写看得见的变化。", "废弃的名字不能再给新角色使用。"];
  const oversized = "过长规则的开头" + "保持节奏。".repeat(180) + "原文的末尾";
  for (const content of [...small, oversized]) await kit.afterModelCall({ ...request, messages: [{ role: "user", content }] });
  const get = (query: string) => kit.beforeModelCall({ scope: { ...scope, sessionId: "next" }, query, maxMemoryTokens: 160 });
  const first = await get("接着写。");
  for (const rule of small) expect(first.context.content).toContain(rule);
  expect(first.context.content).not.toContain("过长规则的开头");
  expect(first.context.estimatedTokens).toBeLessThanOrEqual(160);
  expect(first.context.deliveredWorkspaceFeedbackIds).toHaveLength(4);
  const hits = new Set(first.recall?.metadata.hits.filter((hit) => hit.type === "feedback").map((hit) => hit.id));
  for (const id of first.context.deliveredWorkspaceFeedbackIds!) expect(hits.has(id)).toBe(true);
  const second = await get("继续。");
  expect(first.context.deliveredWorkspaceFeedbackIds).toEqual(second.context.deliveredWorkspaceFeedbackIds);
});

it("ranks standing rules for a bare continuation by the last user brief within the same session", async () => {
  const memory = createGoodMemory({ storage: { provider: "memory" } });
  const kit = createGoodMemoryRuntimeKit({ memory, includeWorkspaceFeedback: true });
  const topics = ["渡口船票", "织布染料", "山谷回声", "蜂蜜罐子", "金矿矿车", "夜班邮差", "云杉木板", "月亮影子", "梧桐叶脉"];
  const rules = topics.map((topic) => `写到${topic}时要交代来历。`);
  for (const content of rules) await kit.afterModelCall({ ...request, messages: [{ role: "user", content }] });
  const user = (content: string) => ({ role: "user", content });
  const ask = (query: string, history: Array<{ role: string; content: string; observedAt?: string }> = [], sessionId = "next") =>
    kit.beforeModelCall({ scope: { ...scope, sessionId }, query, messages: [...history, user(query)] });
  const bare = await ask("接着写。");
  const missing = rules.findIndex((rule) => !bare.context.content.includes(rule));
  expect(missing).toBeGreaterThanOrEqual(0);
  const brief = user(`临时备注：这一场专写${topics[missing]}。`);
  const next = await ask("接着写。", [brief, { role: "assistant", content: "好的。" }, user("继续。")]);
  expect(next.context.content).toContain(rules[missing]!);
  expect(next.context.content).toContain(`[current-task] ${rules[missing]}`);
  expect(next.context.content).toBe((await ask(brief.content)).context.content);
  expect(next.context.content).not.toContain("临时备注");
  expect(next.context.estimatedTokens).toBeLessThanOrEqual(512);
  expect(next.context.deliveredWorkspaceFeedbackIds).toHaveLength(8);
  const resumed = await ask("继续刚才中断的任务：从停下的地方接着做，已完成的不要重做。", [brief, ...Array(6).fill(user("继续。"))]);
  expect(resumed.context.content).toContain(rules[missing]!);
  expect((await ask("接着写。", [{ ...brief, role: "assistant" }])).context.content).toBe(bare.context.content);
  expect((await ask("接着写。", [{ ...brief, observedAt: "2999-01-01T00:00:00Z" }])).context.content).toBe(bare.context.content);
  expect((await ask("接着写。", [brief], "")).context.content).toBe(bare.context.content);
  const changeTopic = `继续写${topics[(missing + 1) % topics.length]}。`;
  expect((await ask(changeTopic, [brief])).context.content).toBe((await ask(changeTopic)).context.content);
});

it("keeps inferred feedback outside the confirmed section and gives a rare multi-character match priority in long prose", async () => {
  const memory = createGoodMemory({ storage: { provider: "memory" } });
  const kit = createGoodMemoryRuntimeKit({ memory, includeWorkspaceFeedback: true });
  const rule = "用染缸时先核对色谱，把织物试样单独收好。";
  const distractors = ["药材", "海港", "鸟巢", "草原", "松果", "风扇", "庭院", "画框"].map(
    (word) => `我写${word}的时候，也会先让屋里的人说一说窗外的事情。`,
  );
  for (const content of [rule, ...distractors]) await kit.afterModelCall({ ...request, messages: [{ role: "user", content }] });
  const query = "窗外的人来来往往。他把屋里的东西摆整齐，又看了看她。".repeat(12) + "\n\n下段用染缸和织物试样。";
  const result = await kit.beforeModelCall({ scope, query });
  expect(result.context.content).toContain(`[current-task] ${rule}`);
  const recall = result.recall!;
  const ordinary = { ...recall.feedback[0]!, id: "ordinary", rule: "普通反馈示例", tags: [] };
  const rendered = await memory.buildContext({
    recall: { ...recall, feedback: [...recall.feedback, ordinary] }, prioritizeWorkspaceFeedback: true,
    maxTokens: 1000, output: "system_prompt_fragment",
  });
  const ordinarySection = rendered.content.split("\n").find((line) => line.includes(ordinary.rule));
  expect(ordinarySection).toBeDefined();
  expect(ordinarySection).not.toContain("workspace-feedback:");
  expect(rendered.deliveredWorkspaceFeedbackIds).not.toContain(ordinary.id);
});
const text = "我喜欢让旧道具再次出现，但它的用途到结尾才揭晓。以后整部都这样写，帮我记着。";
const request = {
  scope,
  messages: [{ role: "user", id: "turn:user", content: text }],
  writeback: {
    mode: "selective",
    annotation: "durable_candidate",
    policy: "allow",
    userRequest: "workspace-feedback",
  },
} as const;

it("keeps a confirmed user rule whole, even without an assistant answer, and acknowledges a merge", async () => {
  const memory = createGoodMemory({ storage: { provider: "memory" } });
  const kit = createGoodMemoryRuntimeKit({ memory });
  const run = (policy: "allow" | "deny", assistantText?: string) =>
    kit.afterModelCall({
      ...request,
      messages: [...request.messages],
      writeback: { ...request.writeback, policy },
      ...(assistantText && { assistantText }),
    });
  expect((await run("deny")).rememberResult).toBeUndefined();
  for (const answer of [undefined, "我喜欢吃甜食。"]) {
    const result = await run("allow", answer);
    expect(result.requestSatisfied).toBe(true);
    expect(result.rememberResult?.accepted).toBe(1);
  }
  const records = (
    await memory.exportMemory({ scope: { userId: "author", workspaceId: "draft" } })
  ).durable;
  expect(records.feedback.map((r) => r.rule)).toEqual([text]);
  expect(records.preferences).toHaveLength(0);
  const other = (
    await memory.exportMemory({ scope: { userId: "author", workspaceId: "other" } })
  ).durable;
  expect(other.feedback).toHaveLength(0);
});

it("allows an uncovered user memory cue to reach assistance despite the assistant annotation", async () => {
  let calls = 0;
  const memory = createGoodMemory({
    storage: { provider: "memory" },
    adapters: {
      assistedExtractor: {
        async extract() {
          calls++;
          return { candidates: [], ignoredMessageCount: 0 };
        },
      },
    },
  });
  const kit = createGoodMemoryRuntimeKit({ memory });
  const result = await kit.afterModelCall({
    scope,
    messages: [{ role: "user", content: "陶片的用途在尾声才揭晓，帮我记着。" }],
    assistantText: "收到了。",
    writeback: { mode: "selective", annotation: "durable_candidate", policy: "allow" },
  });
  expect(calls).toBe(1);
  expect(result.rememberResult?.accepted).toBe(0);
  for (const content of ["她在纸上写着：“帮我记着。”", "这句先别帮我记着。"]) {
    await kit.afterModelCall({
      scope,
      messages: [{ role: "user", content }],
      assistantText: "好的。",
      writeback: { mode: "selective", annotation: "durable_candidate", policy: "allow" },
    });
  }
  expect(calls).toBe(1);
});

it("keeps independent workspace rules active and never promotes a workspace rule into user scope", async () => {
  const memory = createGoodMemory({ storage: { provider: "memory" } });
  const kit = createGoodMemoryRuntimeKit({ memory });
  const messages = [{ role: "user", content: "本书今后都从物件开始写。" }];
  const unscoped = await kit.afterModelCall({
    ...request,
    scope: { userId: "author" },
    messages,
  });
  expect(unscoped.requestSatisfied).toBe(false);
  expect(unscoped.rememberResult).toBeUndefined();
  for (const content of [messages[0]!.content, "全书结尾要留一句对白。"]) {
    const result = await kit.afterModelCall({
      ...request,
      messages: [{ role: "user", content }],
    });
    expect(result.rememberResult).toMatchObject({ accepted: 1, rejected: 0 });
  }
  const { feedback } = (await memory.exportMemory({ scope })).durable;
  expect(feedback.filter((rule) => rule.lifecycle === "active")).toHaveLength(2);
  expect(feedback.every((rule) => rule.tags?.includes("workspace-feedback"))).toBe(true);
});
