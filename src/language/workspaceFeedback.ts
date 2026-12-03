import type { LanguageService } from "./contracts";

// Only a request with no topic of its own can inherit an earlier one. Match
// the whole utterance; a short command may be too small for locale detection.
const forms = [
  /^(?:请|請)?(?:继续|繼續|接着|接著|往下|接下去)(?:写|寫|说|說|讲|講|做)?(?:吧)?$/u,
  /^(?:请)?继续(?:刚才|上次|之前)(?:中断|没完成|未完成)的(?:任务|工作)(?:[:,]\s*从停下的地方(?:接着|继续)(?:写|做))?(?:,\s*已完成的(?:不要|不用)重(?:做|写))?$/u,
  /^(?:please\s+)?(?:continue(?: writing)?|resume(?: writing)?|keep (?:going|writing)|go on|carry on)(?:,? please)?$/iu,
  /^(?:続けて(?:ください)?|続き(?:を(?:書いて|お願い)?)?|そのまま続けて)$/u,
  /^(?:계속(?:해\s?줘|해\s?주세요|해|하세요)?|이어서\s?(?:써\s?줘|써\s?주세요))$/u,
  /^(?:continúa|continúe|sigue|seguir|prosigue)(?: escribiendo)?(?:,? por favor)?$/iu,
];

export function isBareContinuation(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length > 64) return false;
  const phrase = trimmed.normalize("NFKC").replace(/[.!。！…]+$/u, "").trimEnd();
  return forms.some((form) => form.test(phrase));
}

/** Preserve short names and phrases even when the local segmenter splits them into single characters. */
export function workspaceFeedbackTerms(text: string, language: LanguageService, locale: string): string[] {
  const terms = new Set(language.tokenize(text, locale, { excludeStopwords: true })
    .filter((term) => !/^\p{Script=Han}$/u.test(term)));
  for (const span of text.matchAll(/\p{Script=Han}{2,}/gu)) {
    const chars = Array.from(span[0]);
    for (let size = 2; size <= 4; size++) {
      for (let i = 0; i + size <= chars.length; i++) terms.add(chars.slice(i, i + size).join(""));
    }
  }
  return [...terms];
}
