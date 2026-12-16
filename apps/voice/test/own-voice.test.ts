import { expect, test } from "bun:test";
import { BANDS, fbank } from "../src/fbank";
import { ownVoice } from "../src/own-voice";
import { type Phrase, PhraseCutter } from "../src/segments";

// Made-up prints: the person's, and someone's nothing like it.
const PERSON = Float32Array.of(1, 0.1, 0);
const OTHER = Float32Array.of(0, 0.1, 1);
/** Who speaks is in the first sample. */
const print = async (pcm: Int16Array) => (pcm[0] === 1 ? PERSON : pcm[0] === 2 ? OTHER : null);
const of = (who: 0 | 1 | 2) => Int16Array.of(who);

test("the person is known by what they say; a weaker voice that isn't theirs is someone behind", async () => {
  const own = ownVoice(print);
  for (let i = 0; i < 5; i++) expect(await own(of(1), 4000)).toBe(true);
  expect(await own(of(2), 1000)).toBe(false);
  expect(await own(of(1), 500)).toBe(true);
  expect(await own(of(0), 500)).toBe(true);
});

test("someone as near the mic as the person is heard too", async () => {
  const own = ownVoice(print);
  await own(of(1), 4000);
  expect(await own(of(2), 4000)).toBe(true);
  expect(await own(of(1), 4000)).toBe(true);
  expect(await own(of(2), 1500)).toBe(false);
});

test("a person taken for someone else gets back in before long", async () => {
  const own = ownVoice(print);
  for (let i = 0; i < 5; i++) await own(of(2), 4000);
  let turned = 0;
  while (!(await own(of(1), 2000))) turned++;
  expect(turned).toBeGreaterThan(5);
  expect(turned).toBeLessThan(12);
  // Who they were taken for speaks again: a weak voice is someone behind once more.
  await own(of(2), 4000);
  expect(await own(of(1), 2000)).toBe(false);
});

test("a TV heard first is not the person once someone nearer speaks", async () => {
  const own = ownVoice(print);
  expect(await own(of(2), 1000)).toBe(true);
  expect(await own(of(1), 4000)).toBe(true);
  expect(await own(of(2), 1000)).toBe(false);
});

const voice = (ms: number, level: number) => new Int16Array(ms * 16).fill(level);
const ME = 8000;
const TV = 3000;

/** A mic that hears these one after the other, every voice told apart by how loud it is. */
async function hear(...parts: [ms: number, level: number][]) {
  const heard: Phrase[] = [];
  const told: string[] = [];
  const cutter = new PhraseCutter<number>(
    {
      start: () => told.push("start"),
      insists: () => told.push("insists"),
      stop: () => told.push("stop"),
      nobody: () => told.push("nobody"),
      phrase: (p) => {
        told.push("phrase");
        heard.push(p);
      },
    },
    (step) => (step.some((v) => v > 500) ? 0.9 : 0.1),
    async (pcm) => pcm.filter((v) => v === ME).length > pcm.length / 3,
  );
  let now = 0;
  for (const [ms, level] of parts)
    for (let at = 0; at < ms; at += 32) {
      now += 32;
      cutter.push(voice(32, level), now);
      await Promise.resolve().then(() => new Promise((r) => setImmediate(r)));
    }
  return { heard, told };
}

test("a TV alone is no phrase, and lets go of the agent it held up", async () => {
  const { heard, told } = await hear([6000, TV], [1000, 0]);
  expect(heard).toHaveLength(0);
  expect(told).toEqual(["start", "insists", "nobody"]);
});

test("a person's turn ends though a TV goes on, and it is not in their words", async () => {
  const { heard, told } = await hear([3000, ME], [9000, TV], [1000, 0]);
  expect(told).toEqual(["start", "insists", "stop", "phrase"]);
  const pcm = heard[0]?.pcm ?? new Int16Array();
  expect(pcm.filter((v) => v === ME).length / 16).toBeGreaterThan(2900);
  expect(pcm.filter((v) => v === TV).length / 16).toBeLessThan(1500);
  expect(heard[0]?.endMs).toBeLessThan(4600);
});

test("a person who speaks over a TV is heard, from when it is them", async () => {
  const { heard, told } = await hear([5000, TV], [3000, ME], [1000, 0]);
  expect(told).toEqual(["start", "insists", "nobody", "start", "insists", "stop", "phrase"]);
  expect((heard[0]?.pcm ?? []).filter((v) => v === ME).length / 16).toBeGreaterThan(2900);
  expect((heard[0]?.pcm ?? []).filter((v) => v === TV).length / 16).toBeLessThan(1500);
});

test("the sound's features are Kaldi's", () => {
  const sound = Int16Array.from({ length: 1600 }, (_, n) =>
    Math.round(
      6000 * Math.sin((2 * Math.PI * 220 * n) / 16_000) +
        2500 * Math.sin((2 * Math.PI * 1730 * n) / 16_000 + 0.5) * Math.sin((2 * Math.PI * 7 * n) / 16_000),
    ),
  );
  const x = fbank(sound);
  expect(x.length).toBe(10 * BANDS);
  // From kaldi-native-fbank on the same sound: frame, band, value.
  for (const [f, b, v] of [
    [0, 0, 2.276],
    [3, 7, 0.158],
    [5, 79, -0.833],
    [9, 33, 8.282],
  ] as const)
    expect(x[f * BANDS + b]).toBeCloseTo(v, 2);
});
