import { expect, test } from "bun:test";
import { type Phrase, PhraseCutter, wavOf } from "../src/segments";
import { echoes, type Line, messagesOf, namedAgent, sentencesOf, whoAnswers } from "../src/turns";

const ada = { id: "ada", name: "Ada" };
const atlas = { id: "atlas", name: "Átlas Silva" };
const agents = [ada, atlas];

test("an agent is called by its first name, accents and one wrong letter aside", () => {
  expect(namedAgent("Atlas, what's on today?", agents)).toBe(atlas);
  expect(namedAgent("ok atlaz, pode ver isso?", agents)).toBe(atlas);
  expect(namedAgent("the canada trip", agents)).toBeNull();
  // A short name has no room for a wrong letter.
  expect(namedAgent("add it", agents)).toBeNull();
  expect(namedAgent("Ada, ask Atlas", agents)).toBe(ada);
});

test("alone with agents someone always answers; among people, only who was named or just spoken with", () => {
  const ask = { text: "and tomorrow?", speaker: "u:1", agents, now: 20_000 };
  expect(whoAnswers({ ...ask, people: 1, last: null })).toBe(ada);
  expect(whoAnswers({ ...ask, people: 1, last: { agentId: "atlas", to: "u:1", at: 0 } })).toBe(atlas);
  expect(whoAnswers({ ...ask, people: 2, last: null })).toBeNull();
  expect(whoAnswers({ ...ask, people: 2, last: { agentId: "atlas", to: "u:1", at: 15_000 } })).toBe(atlas);
  expect(whoAnswers({ ...ask, people: 2, last: { agentId: "atlas", to: "u:1", at: 0 } })).toBeNull();
  expect(whoAnswers({ ...ask, people: 2, last: { agentId: "atlas", to: "u:2", at: 15_000 } })).toBeNull();
});

test("an agent reads the call as its own conversation, which starts with someone else's words", () => {
  const line = (speaker: string, name: string, text: string): Line => ({ speaker, name, text, at: 0 });
  const lines = [
    line("a:ada", "Ada", "Hello."),
    line("u:1", "Bia", "Hi."),
    line("a:atlas", "Atlas", "Hey."),
    line("a:ada", "Ada", "Yes?"),
    line("u:1", "Bia", "What's next?"),
  ];
  expect(messagesOf(lines, "ada")).toEqual([
    { role: "user", content: "Bia: Hi.\nAtlas: Hey." },
    { role: "assistant", content: "Yes?" },
    { role: "user", content: "Bia: What's next?" },
  ]);
  const long = Array.from({ length: 101 }, (_, i) =>
    i % 2 ? line("a:ada", "Ada", `${i}`) : line("u:1", "Bia", `${i}`),
  );
  const kept = messagesOf(long, "ada");
  expect(kept.length).toBeLessThanOrEqual(40);
  expect(kept[0]?.role).toBe("user");
  expect(kept.at(-1)?.content).toBe("Bia: 100");
});

test("an agent's words coming back are its echo; a person's own, or one word of it asked about, are not", () => {
  const spoken = "Ajudo a planejar dados, idempotência e padrões de produção.";
  expect(echoes("planejar dados idempotência e padrões", spoken)).toBe(true);
  expect(echoes("Idempotência?", spoken)).toBe(false);
  expect(echoes("Espera, e os dados de ontem?", spoken)).toBe(false);
});

test("sentences leave as they are finished, never in the middle of a number", () => {
  expect(sentencesOf("It costs 3.50 today. And tomor", false)).toEqual({
    ready: ["It costs 3.50 today."],
    rest: " And tomor",
  });
  expect(sentencesOf("It costs about 3.", false)).toEqual({ ready: [], rest: "It costs about 3." });
  expect(sentencesOf(" And more", true)).toEqual({ ready: ["And more"], rest: "" });
});

test("a phrase is cut where the voice stops, a click is none, and a mic that goes off ends it", () => {
  const heard: Phrase[] = [];
  const cutter = new PhraseCutter(
    { start: () => {}, insists: () => {}, stop: () => {}, phrase: (p) => heard.push(p) },
    (step) => (step.some((v) => Math.abs(v) > 500) ? 0.9 : 0.1),
  );
  const tone = (ms: number, level: number) =>
    Int16Array.from({ length: ms * 16 }, (_, i) => level * Math.sin((i * 2 * Math.PI * 200) / 16_000));
  cutter.push(tone(1000, 20), 1000);
  cutter.push(tone(100, 8000), 1100);
  cutter.push(tone(1000, 20), 2100);
  expect(heard).toHaveLength(0);
  cutter.push(tone(1200, 8000), 3300);
  cutter.push(tone(1000, 20), 4300);
  expect(heard).toHaveLength(1);
  const ms = (heard[0]?.pcm.length ?? 0) / 16;
  expect(ms).toBeGreaterThan(1200);
  expect(ms).toBeLessThan(2400);
  expect(heard[0]?.level).toBeGreaterThan(5000);
  cutter.push(tone(600, 8000), 5000);
  cutter.flush(5000);
  expect(heard).toHaveLength(2);
  expect(wavOf(new Int16Array(160), 16_000).byteLength).toBe(44 + 320);
});
