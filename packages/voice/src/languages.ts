import type { VoiceModelInfo, VoiceOption } from "./types";

const NAMES = new Intl.DisplayNames(["en"], { type: "language", fallback: "none" });
const REGIONS = new Intl.DisplayNames(["en"], { type: "region", fallback: "none" });

/** Every two-letter language by its English name, for the ids and labels that spell it ("Portuguese_Narrator"). */
const BY_NAME = new Map<string, string>();
const LETTERS = [..."abcdefghijklmnopqrstuvwxyz"];
for (const a of LETTERS)
  for (const b of LETTERS) {
    const name = NAMES.of(a + b)?.toLowerCase();
    // "mo" and "ro" are both "Romanian": the one in use today.
    if (name && !BY_NAME.has(name)) BY_NAME.set(name, Intl.getCanonicalLocales(a + b)[0] as string);
  }
BY_NAME.set("cantonese", "yue");

/** Kokoro's ids start with a letter for the language and one for the gender: "pf_dora". */
const KOKORO: Record<string, string> = {
  a: "en-US",
  b: "en-GB",
  e: "es",
  f: "fr",
  h: "hi",
  i: "it",
  j: "ja",
  p: "pt-BR",
  z: "zh",
};

/** "pt_br", "pt-BR" and "Portuguese" as one tag; undefined for what names no language. */
export function languageTag(raw: string | undefined): string | undefined {
  const text = raw?.trim().toLowerCase() ?? "";
  const named = BY_NAME.get(text);
  if (named) return named;
  const [, code = "", region = ""] = /^([a-z]{2,3})(?:[-_]([a-z]{2}))?$/.exec(text) ?? [];
  if (!code || !NAMES.of(code)) return undefined;
  if (!region) return code;
  return REGIONS.of(region.toUpperCase()) ? `${code}-${region.toUpperCase()}` : undefined;
}

/** The language a voice's id says, the way each maker writes it. Undefined when it says none. */
export function languageOfId(id: string): string | undefined {
  const kokoro = /^([abefhijpz])[fm]_/.exec(id);
  if (kokoro) return KOKORO[kokoro[1] as string];
  const locale = /^[a-z]{2,3}-[A-Z]{2}(?=-)/.exec(id) ?? /^[a-z]{2}(?=_)/.exec(id);
  const end = /[-_]([a-z]{2}[-_][a-z]{2})$/i.exec(id);
  const last = /[-_]([a-z]{2})$/i.exec(id);
  const spelled = [...BY_NAME.keys()].find(
    // Short names hide inside other words ("Latin" in "Latina"): those only count as the id's first word.
    (name) => id.toLowerCase().startsWith(`${name}_`) || (name.length > 6 && id.toLowerCase().includes(name)),
  );
  const tag = languageTag(locale?.[0]) ?? languageTag(end?.[1]) ?? languageTag(last?.[1]) ?? languageTag(spelled);
  return tag === "pt" && /brazil/i.test(id) ? "pt-BR" : tag;
}

const withLanguage = (voice: VoiceOption): VoiceOption => {
  const { language: said, ...rest } = voice;
  const language = languageTag(said) ?? languageOfId(voice.id);
  return language ? { ...rest, language } : rest;
};

/** Each voice with its language, and each model with the ones its maker says or, where none are said, its voices'. */
export function withLanguages<T extends { models: VoiceModelInfo[]; voices: VoiceOption[] }>(catalog: T): T {
  const models = catalog.models.map((model) => {
    const voices = model.voices?.map(withLanguage);
    const said = (model.languages ?? []).map(languageTag);
    const tags = new Set(said.length > 0 ? said : (voices ?? []).map((v) => v.language));
    // "fr" beside "fr-FR" says nothing more.
    const languages = [...tags].filter(
      (l) => l !== undefined && ![...tags].some((other) => other?.startsWith(`${l}-`)),
    );
    const { languages: _, ...rest } = model;
    return {
      ...rest,
      ...(voices ? { voices } : {}),
      ...(languages.length > 0 ? { languages: languages as string[] } : {}),
    };
  });
  return { ...catalog, models, voices: catalog.voices.map(withLanguage) };
}

/** The voices of a language: those of its very region, else of the language, else all (a voice may speak many). */
export function voicesIn<T extends { language?: string }>(voices: readonly T[], language: string | undefined): T[] {
  const base = (tag?: string) => tag?.split("-")[0];
  const exact = language ? voices.filter((v) => v.language === language) : [];
  if (exact.length > 0) return exact;
  const near = language ? voices.filter((v) => base(v.language) === base(language)) : [];
  return near.length > 0 ? near : [...voices];
}
