import { expect, test } from "bun:test";
import { Aloud, EchoCanceller } from "../src/echo";

const RATE = 16_000;
const STEP = RATE / 100;

/** Something that rises and falls like speech: bursts of a buzz, each of its own length, pitch and loudness. */
function speech(seconds: number, seed: number): Int16Array {
  let s = seed;
  const random = () => {
    s = (s * 1_103_515_245 + 12_345) % 2 ** 31;
    return s / 2 ** 31;
  };
  const out = new Int16Array(seconds * RATE);
  for (let at = 0; at < out.length; ) {
    const long = Math.round(RATE * (0.08 + random() * 0.25));
    const [pitch, loud] = [90 + random() * 160, 2500 + random() * 6000];
    for (let i = 0; i < long && at + i < out.length; i++) {
      let v = 0;
      for (let h = 1; h < 12; h++) v += Math.sin((2 * Math.PI * pitch * h * i) / RATE) / h;
      out[at + i] = v * loud * Math.sin((Math.PI * i) / long) + (random() - 0.5) * 200;
    }
    at += long + Math.round(RATE * random() * 0.12);
  }
  return out;
}

const power = (pcm: Int16Array) => 10 * Math.log10(pcm.reduce((sum, v) => sum + v * v, 1) / pcm.length);

/** A mic beside a loudspeaker the agent comes out of `late` ms after it was played. */
function call(agent: Int16Array, person: Int16Array, late: number): Int16Array {
  const aloud = new Aloud();
  const mic = new EchoCanceller(aloud);
  const out = new Int16Array(agent.length);
  const delay = (late * RATE) / 1000;
  for (let at = 0; at < agent.length; at += STEP) {
    const now = 1_000_000 + (at * 1000) / RATE;
    if (at % (STEP * 5) === 0) aloud.add(agent.slice(at, at + STEP * 5), now);
    const heard = new Int16Array(STEP);
    for (let i = 0; i < STEP; i++) heard[i] = (person[at + i] ?? 0) + (agent[at + i - delay] ?? 0) * 0.5;
    out.set(mic.hear(heard, now + 10), at);
  }
  return out;
}

for (const late of [120, 300, 600, 900])
  test(`an agent heard back ${late} ms later is taken out of the mic`, () => {
    const agent = speech(10, 7);
    const heard = call(agent, new Int16Array(agent.length), late);
    const last = RATE * 5;
    expect(power(heard.subarray(last))).toBeLessThan(power(agent.subarray(last)) - 6 - 20);
  });

test("a person is heard as they are while nobody plays", () => {
  const person = speech(6, 3);
  const heard = call(new Int16Array(person.length), person, 0);
  const last = RATE * 2;
  expect(Math.abs(power(heard.subarray(last)) - power(person.subarray(last)))).toBeLessThan(4);
});

test("what was cut short never came out", () => {
  const aloud = new Aloud();
  aloud.add(new Int16Array(STEP * 10).fill(5), 1000);
  aloud.cut(1050);
  expect(aloud.read(16 * 1040)[0]).toBe(5);
  expect(aloud.read(16 * 1050)[0]).toBe(0);
  aloud.add(new Int16Array(STEP).fill(9), 1060);
  expect(aloud.read(16 * 1060)[0]).toBe(9);
});
