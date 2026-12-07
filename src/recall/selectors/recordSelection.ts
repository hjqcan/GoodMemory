import type {
  EpisodeMemory,
  FeedbackMemory,
  PreferenceMemory,
  ReferenceMemory,
} from "../../domain/records";
import { buildFeedbackIdentityKey, isActiveMemoryLifecycle } from "../../domain/records";
import type { MemoryScope } from "../../domain/scope";
import type { SessionArchive } from "../../domain/evolutionRecords";
import type { LanguageQueryAnalysis, LanguageService } from "../../language";
import { FEEDBACK_RECALL_LIMIT } from "../budgets";
import { computeBm25Scores } from "../bm25";
import { isBareContinuation, workspaceFeedbackTerms } from "../../language/workspaceFeedback";
import type { RecallCandidateTrace } from "../engine";
import type { RetrievalProfile, RoutingDecision } from "../router";
import {
  buildArchiveCandidates,
  buildEpisodeCandidates,
  buildReferenceCandidates,
  rankArchiveCandidates,
  rankEpisodeCandidates,
  rankReferenceCandidates,
  sortFeedback,
  sortPreferences,
} from "../scoring";
import {
  PREFERENCE_RECALL_LIMIT,
  feedbackApplicabilityPriority,
  feedbackSearchText,
  markSelectedTrace,
  preferenceSearchText,
} from "./selectionContext";

const FEEDBACK_TOPIC_OVERLAP = 0.15;

/** A reviewed version inherits standing only along the original explicit rule's own revision chain. */
export function authoredWorkspaceFeedbackIds(records: FeedbackMemory[], scope: MemoryScope): Set<string> {
  const rules = new Map(records.filter((r) => r.userId === scope.userId && r.tenantId === scope.tenantId &&
    r.workspaceId === scope.workspaceId && r.agentId === scope.agentId &&
    r.appliesTo === "workspace" && r.tags?.includes("workspace-feedback")).map((r) => [r.id, r]));
  const authored = new Set<string>();
  for (const root of rules.values()) {
    if (root.source.method !== "explicit") continue;
    let current: FeedbackMemory | undefined = root;
    while (current && !authored.has(current.id)) {
      authored.add(current.id);
      if (current.lifecycle !== "superseded" || !current.supersededBy) break;
      const next: FeedbackMemory | undefined = rules.get(current.supersededBy);
      if (next?.source.method !== "confirmed" || next.kind !== root.kind ||
          next.sessionId !== root.sessionId || !next.evidence?.length) break;
      current = next;
    }
  }
  return authored;
}

/** Keep ordinary lexical ties stable. For a weak match, a phrase specific to
 * one rule can identify the author's topic within a much longer pasted scene. */
export function rankWorkspaceFeedback(records: FeedbackMemory[], query: string, language: LanguageService, locale: string) {
  const byOverlap = records.map((r) => ({ record: r, score: language.tokenOverlap(r.rule, query, locale, { excludeStopwords: true }) }))
    .sort((a, b) => b.score - a.score || a.record.id.localeCompare(b.record.id));
  const ranked = byOverlap.map((r) => r.record);
  const first = byOverlap[0];
  if (!first || isBareContinuation(query)) return { ranked };
  if (first.score >= FEEDBACK_TOPIC_OVERLAP && first.score > (byOverlap[1]?.score ?? 0)) return { ranked, focusId: first.record.id };

  const tokens = new Map<string, string[]>();
  const tokenize = (text: string) => {
    const existing = tokens.get(text);
    if (existing) return existing;
    const result = workspaceFeedbackTerms(text, language, locale);
    tokens.set(text, result);
    return result;
  };
  const scores = computeBm25Scores(query, records.map((r) => ({ id: r.id, text: r.rule })), { tokenize });
  const matches = [...scores].sort((a, b) => b[1] - a[1]);
  const best = matches[0];
  if (!best || best[1] === matches[1]?.[1]) return { ranked };
  const chosen = records.find((r) => r.id === best[0])!;
  const exclusive = new Set(tokenize(chosen.rule));
  const others = ranked.filter((r) => r !== chosen);
  for (const record of others) {
    for (const term of tokenize(record.rule)) exclusive.delete(term);
  }
  if (!tokenize(query).some((term) => exclusive.has(term))) return { ranked };
  return { ranked: [chosen, ...others], focusId: chosen.id };
}

function selectMatchingFeedback(
  feedback: FeedbackMemory[],
  retrievalProfile: RetrievalProfile,
  matches?: (record: FeedbackMemory) => boolean,
): FeedbackMemory[] {
  const selected: FeedbackMemory[] = [];
  const seen = new Set<string>();
  const prioritized = sortFeedback(feedback).sort(
    (left, right) =>
      feedbackApplicabilityPriority(left, retrievalProfile) -
      feedbackApplicabilityPriority(right, retrievalProfile),
  );

  for (const record of prioritized) {
    if (record.lifecycle !== "active") {
      continue;
    }

    const dedupeKey = buildFeedbackIdentityKey({
      kind: record.kind,
      normalizedRule: record.rule,
      appliesTo: record.appliesTo,
    });
    if (seen.has(dedupeKey)) {
      continue;
    }

    seen.add(dedupeKey);
    if (matches && !matches(record)) {
      continue;
    }
    selected.push(record);
    if (selected.length >= FEEDBACK_RECALL_LIMIT) {
      break;
    }
  }

  return selected;
}

export function selectFeedback(
  feedback: FeedbackMemory[],
  retrievalProfile: RetrievalProfile = "general_chat",
): FeedbackMemory[] {
  return selectMatchingFeedback(feedback, retrievalProfile);
}

export function selectFeedbackForProfile(
  feedback: FeedbackMemory[],
  retrievalProfile: RetrievalProfile,
): FeedbackMemory[] {
  return selectFeedback(feedback, retrievalProfile);
}

export function selectFeedbackForQuery(
  feedback: FeedbackMemory[],
  query: string,
  language: LanguageService,
  queryLocale: string,
  retrievalProfile: RetrievalProfile,
  providedQueryAnalysis?: LanguageQueryAnalysis,
): FeedbackMemory[] {
  const queryAnalysis = providedQueryAnalysis ??
    language.analyzeQuery(query, queryLocale);

  if (
    queryAnalysis.answerComposition ||
    queryAnalysis.factConfirmation ||
    queryAnalysis.continuation ||
    queryAnalysis.guidanceSeeking
  ) {
    return selectFeedback(feedback, retrievalProfile);
  }

  return selectMatchingFeedback(feedback, retrievalProfile,
    (record) => {
      const fullOverlap = language.tokenOverlap(
        feedbackSearchText(record),
        query,
        queryLocale,
        { excludeStopwords: true },
      );
      const ruleOverlap = language.tokenOverlap(record.rule, query, queryLocale, {
        excludeStopwords: true,
      });

      return Math.max(fullOverlap, ruleOverlap) >= FEEDBACK_TOPIC_OVERLAP;
    },
  );
}

export function selectPreferencesForQuery(
  preferences: PreferenceMemory[],
  query: string,
  language: LanguageService,
  queryLocale: string,
  providedQueryAnalysis?: LanguageQueryAnalysis,
): PreferenceMemory[] {
  const queryAnalysis = providedQueryAnalysis ??
    language.analyzeQuery(query, queryLocale);
  const active = sortPreferences(
    preferences.filter((preference) => (preference.lifecycle ?? "active") === "active"),
  );

  if (queryAnalysis.preferenceTopic) {
    const topicTokens = language.tokenize(queryAnalysis.preferenceTopic, queryLocale, { excludeStopwords: true });
    if (topicTokens.length > 0) {
      const matching = active.filter((preference) => {
        const tokens = new Set(language.tokenize(String(preference.value), queryLocale));
        return topicTokens.every((token) => tokens.has(token));
      });
      if (matching.length > 0) return matching.slice(0, PREFERENCE_RECALL_LIMIT);
    }
  }

  if (
    queryAnalysis.answerComposition ||
    queryAnalysis.factConfirmation
  ) {
    return active.slice(0, PREFERENCE_RECALL_LIMIT);
  }

  return active
    .filter(
      (preference) =>
        language.tokenOverlap(
          preferenceSearchText(preference),
          query,
          queryLocale,
          { excludeStopwords: true },
        ) >= 0.15,
    )
    .slice(0, PREFERENCE_RECALL_LIMIT);
}

export function selectReferences(
  references: ReferenceMemory[],
  query: string,
  language: LanguageService,
  queryLocale: string,
  routingDecision: RoutingDecision,
  referenceTime: string,
  semanticScores?: Map<string, number>,
  evidenceCountsByMemoryId?: Map<string, number>,
  providedQueryAnalysis?: LanguageQueryAnalysis,
): { references: ReferenceMemory[]; traces: RecallCandidateTrace[] } {
  const queryAnalysis = providedQueryAnalysis ??
    language.analyzeQuery(query, queryLocale);
  const ranked = rankReferenceCandidates(
    buildReferenceCandidates(
      references,
      query,
      language,
      queryLocale,
      referenceTime,
      semanticScores,
      evidenceCountsByMemoryId,
    ),
    routingDecision.strategy,
  );
  const traces: RecallCandidateTrace[] = ranked.map((entry) => ({
    memoryId: entry.reference.id,
    memoryType: "reference",
    slot: "generic",
    returned: false,
    whySuppressed: !language.localesCompatible(queryLocale, entry.locale)
      ? "locale mismatch"
      : !isActiveMemoryLifecycle(entry.reference)
        ? "inactive lifecycle"
        : "not selected",
    intentScore: entry.intentScore,
    lexicalScore: entry.lexicalScore,
    freshnessScore: entry.freshnessScore,
    explicitnessScore: entry.explicitnessScore,
    evidenceScore: entry.evidenceScore,
    fallback: "none",
  }));
  const compatible = ranked.filter(
    (entry) =>
      isActiveMemoryLifecycle(entry.reference) &&
      language.localesCompatible(queryLocale, entry.locale),
  );
  const slotSpecificNonReferenceQuery =
    !routingDecision.requestedSlots.includes("reference") &&
    (routingDecision.requestedSlots.includes("role") ||
      routingDecision.requestedSlots.includes("focus") ||
      routingDecision.requestedSlots.includes("blocker") ||
      routingDecision.requestedSlots.includes("open_loop"));
  const signaled = rankReferenceCandidates(
    compatible.filter((entry) => entry.lexicalScore > 0 || entry.subjectScore >= 0.2),
    routingDecision.strategy,
  );

  if (slotSpecificNonReferenceQuery) {
    for (const trace of traces) {
      if (trace.whySuppressed === "not selected") {
        trace.whySuppressed = "non-reference slot query";
      }
    }
    return {
      references: [],
      traces,
    };
  }

  if (routingDecision.requestedSlots.includes("reference")) {
    const selected = signaled[0] ?? (compatible.length === 1 ? compatible[0] : null);

    if (selected) {
      markSelectedTrace(
        traces,
        selected.reference.id,
        "reference",
        selected.intentScore,
        selected.lexicalScore,
        selected.freshnessScore,
        selected.explicitnessScore,
        selected.evidenceScore,
        0,
        signaled[0] ? "none" : "same_slot_unique_candidate",
      );
      for (const trace of traces) {
        if (trace.memoryId !== selected.reference.id && trace.whySuppressed === "not selected") {
          trace.whySuppressed = "same-slot candidate not chosen";
        }
      }
      return {
        references: [selected.reference],
        traces,
      };
    }

    for (const trace of traces) {
      if (trace.whySuppressed === "not selected") {
        trace.whySuppressed = "no reference signal";
      }
    }
    return {
      references: [],
      traces,
    };
  }

  const genericSelected =
    signaled[0] ??
    ((queryAnalysis.answerComposition &&
      rankReferenceCandidates(compatible, routingDecision.strategy)[0]) ||
      null);
  if (!genericSelected) {
    for (const trace of traces) {
      if (trace.whySuppressed === "not selected") {
        trace.whySuppressed = "below generic threshold";
      }
    }
    return {
      references: [],
      traces,
    };
  }

  markSelectedTrace(
    traces,
    genericSelected.reference.id,
    "generic",
    genericSelected.intentScore,
    genericSelected.lexicalScore,
    genericSelected.freshnessScore,
    genericSelected.explicitnessScore,
    genericSelected.evidenceScore,
    0,
    signaled[0] ? "none" : "same_slot_unique_candidate",
  );
  for (const trace of traces) {
    if (trace.memoryId !== genericSelected.reference.id && trace.whySuppressed === "not selected") {
      trace.whySuppressed = "same-slot candidate not chosen";
    }
  }
  return {
    references: [genericSelected.reference],
    traces,
  };
}

export function selectEpisodes(
  episodes: EpisodeMemory[],
  query: string,
  language: LanguageService,
  queryLocale: string,
  routingDecision: RoutingDecision,
  referenceTime: string,
  semanticScores?: Map<string, number>,
): { episodes: EpisodeMemory[]; traces: RecallCandidateTrace[] } {
  const ranked = rankEpisodeCandidates(
    buildEpisodeCandidates(
      episodes,
      query,
      language,
      queryLocale,
      referenceTime,
      semanticScores,
    ),
    routingDecision.strategy,
  );
  const traces: RecallCandidateTrace[] = ranked.map((entry) => ({
    memoryId: entry.episode.id,
    memoryType: "episode",
    slot: "generic",
    returned: false,
    whySuppressed: !language.localesCompatible(queryLocale, entry.locale)
      ? "locale mismatch"
      : "not selected",
    intentScore: routingDecision.continuation ? 0.6 : 0,
    lexicalScore: entry.lexicalScore,
    freshnessScore: entry.freshnessScore,
    explicitnessScore: 0,
    fallback: "none",
  }));
  const compatible = ranked.filter((entry) =>
    language.localesCompatible(queryLocale, entry.locale),
  );
  const slotSpecificQuery =
    routingDecision.requestedSlots.includes("role") ||
    routingDecision.requestedSlots.includes("focus") ||
    routingDecision.requestedSlots.includes("blocker") ||
    routingDecision.requestedSlots.includes("open_loop") ||
    routingDecision.requestedSlots.includes("reference");
  const withSignal = rankEpisodeCandidates(
    compatible.filter(
      (entry) => entry.lexicalScore > 0 || routingDecision.continuation,
    ),
    routingDecision.strategy,
  );

  if (slotSpecificQuery && !routingDecision.continuation) {
    for (const trace of traces) {
      if (trace.whySuppressed === "not selected") {
        trace.whySuppressed = "slot-specific query";
      }
    }
    return {
      episodes: [],
      traces,
    };
  }

  if (!routingDecision.continuation) {
    for (const trace of traces) {
      if (trace.whySuppressed === "not selected") {
        trace.whySuppressed = "no continuation signal";
      }
    }
    return {
      episodes: [],
      traces,
    };
  }

  if (withSignal.length === 0) {
    for (const trace of traces) {
      if (trace.whySuppressed === "not selected") {
        trace.whySuppressed = "no continuation signal";
      }
    }
    return {
      episodes: [],
      traces,
    };
  }

  const selected = withSignal.slice(0, 2);
  for (const entry of selected) {
    markSelectedTrace(
      traces,
      entry.episode.id,
      "generic",
      routingDecision.continuation ? 0.6 : 0,
      entry.lexicalScore,
      entry.freshnessScore,
      0,
      0,
      0,
      "none",
    );
  }
  for (const trace of traces) {
    if (!trace.returned && trace.whySuppressed === "not selected") {
      trace.whySuppressed = "lower-ranked continuation candidate";
    }
  }
  return {
    episodes: selected.map((entry) => entry.episode),
    traces,
  };
}

export function selectArchives(
  archives: SessionArchive[],
  query: string,
  language: LanguageService,
  queryLocale: string,
  routingDecision: RoutingDecision,
  referenceTime: string,
): { archives: SessionArchive[]; traces: RecallCandidateTrace[] } {
  const ranked = buildArchiveCandidates(
    archives,
    query,
    language,
    queryLocale,
    referenceTime,
  );
  const traces: RecallCandidateTrace[] = ranked.map((entry) => ({
    memoryId: entry.archive.id,
    memoryType: "archive",
    slot: "generic",
    returned: false,
    whySuppressed: !language.localesCompatible(queryLocale, entry.locale)
      ? "locale mismatch"
      : "not selected",
    intentScore: routingDecision.continuation ? 0.7 : 0,
    lexicalScore: entry.lexicalScore,
    freshnessScore: entry.freshnessScore,
    explicitnessScore: 0,
    fallback: "none",
  }));
  const compatible = ranked.filter((entry) =>
    language.localesCompatible(queryLocale, entry.locale),
  );
  const withSignal = rankArchiveCandidates(
    compatible.filter(
      (entry) => entry.lexicalScore > 0 || routingDecision.continuation,
    ),
  );

  if (!routingDecision.continuation) {
    for (const trace of traces) {
      if (trace.whySuppressed === "not selected") {
        trace.whySuppressed = "no continuation signal";
      }
    }

    return {
      archives: [],
      traces,
    };
  }

  if (withSignal.length === 0) {
    for (const trace of traces) {
      if (trace.whySuppressed === "not selected") {
        trace.whySuppressed = "no continuation signal";
      }
    }

    return {
      archives: [],
      traces,
    };
  }

  const selected = withSignal.slice(0, 1);
  for (const entry of selected) {
    markSelectedTrace(
      traces,
      entry.archive.id,
      "generic",
      0.7,
      entry.lexicalScore,
      entry.freshnessScore,
      0,
      0,
      0,
      "none",
    );
  }
  for (const trace of traces) {
    if (!trace.returned && trace.whySuppressed === "not selected") {
      trace.whySuppressed = "lower-ranked continuation candidate";
    }
  }

  return {
    archives: selected.map((entry) => entry.archive),
    traces,
  };
}
