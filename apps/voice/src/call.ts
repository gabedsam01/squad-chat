import type { Bridge, Pcm, ServiceVoice, VoiceEvent } from "./bridge";
import type { LiveKit } from "./livekit";
import type { Ears, Media, Mouth } from "./media";
import { HEARD_RATE, type Phrase, PhraseCutter, wavOf } from "./segments";
import { type Line, messagesOf, sentencesOf, systemOf, WORK_MARK, whoAnswers } from "./turns";

export interface AgentJoin {
  agentId: string;
  name: string;
  voiceId: string | null;
  voiceSource: "auto" | "chosen";
  voiceHint: "feminine" | "masculine";
  takenVoiceIds: string[];
}

export interface Log {
  warn(message: string, fields?: Record<string, unknown>): void;
}

export interface CallDeps {
  callId: string;
  /** When the room opened: phrases are timed from it. */
  openedAt: number;
  bridge: Bridge;
  livekit: LiveKit;
  media: Media;
  log: Log;
  now?: () => number;
}

interface Seat {
  id: string;
  name: string;
  voiceId: string;
  mouth: Mouth;
}

/** A person talks over an agent for this long before it stops: an "uh-huh" doesn't cut it off. */
const BARGE_MS = 350;
/** Quiet a finished piece of work waits for before its agent speaks up. */
const QUIET_MS = 1200;
const ACTIVITY_MS = 15_000;
/** No audio for this long: the mic went off in the middle of a phrase. */
const SILENT_MS = 900;
const JOIN_WAIT_MS = 3000;
const LINES_KEPT = 200;

const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/** The voice of no choice: the provider's own default. */
export const DEFAULT_VOICE = "default";

/** An agent's one voice: the one it has while it is there and fits its name, else a free one that does. */
export function pickVoice(voices: readonly ServiceVoice[], join: AgentJoin): string {
  const had = voices.find((v) => v.id === join.voiceId);
  const fits = (v: ServiceVoice) => v.gender === join.voiceHint;
  if (had && (join.voiceSource === "chosen" || !had.gender || fits(had))) return had.id;
  const free = voices.filter((v) => !join.takenVoiceIds.includes(v.id));
  return (free.find(fits) ?? voices.find(fits) ?? free[0] ?? voices[0])?.id ?? join.voiceId ?? DEFAULT_VOICE;
}

/** One live call: who hears, whose turn it is, and what is said. */
export class CallSession {
  private readonly seats = new Map<string, Promise<Seat>>();
  private readonly lines: Line[] = [];
  private readonly names = new Map<string, string>();
  private readonly cutters = new Map<string, { cutter: PhraseCutter; silent?: ReturnType<typeof setTimeout> }>();
  private readonly talking = new Set<string>();
  private readonly toSay: { agentId: string; text: string }[] = [];
  private people = 1;
  private ears: Promise<Ears> | null = null;
  private turn: AbortController | null = null;
  private speaking = false;
  private saying = false;
  private closed = false;
  private last: { agentId: string; to: string; at: number } | null = null;
  private lastVoiceAt = 0;
  private lastActivityAt = 0;
  private outgoing: Promise<void> = Promise.resolve();
  private readonly now: () => number;

  constructor(private readonly deps: CallDeps) {
    this.now = deps.now ?? Date.now;
  }

  has(agentId: string) {
    return this.seats.has(agentId);
  }

  /** In order, each sent again a few times: the server takes a repeat as nothing new. */
  report(event: VoiceEvent): Promise<void> {
    this.outgoing = this.outgoing.then(async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await this.deps.bridge.events([event]);
        } catch (error) {
          if (attempt === 3) return this.deps.log.warn("voice event lost", { type: event.type, error: String(error) });
          await wait(300 * 2 ** attempt);
        }
      }
    });
    return this.outgoing;
  }

  async addAgent(join: AgentJoin): Promise<{ state: "joined" | "joining"; voice: "on"; voiceId: string }> {
    const { agentId } = join;
    const there = this.seats.get(agentId);
    const voiceId = there
      ? null
      : pickVoice(
          await this.deps.bridge.voices().then(
            (v) => v.voices,
            () => [],
          ),
          join,
        );
    // Asked twice at once: the first one's seat counts.
    let seat = this.seats.get(agentId);
    if (!seat) {
      seat = this.sit(agentId, join.name, voiceId ?? DEFAULT_VOICE);
      this.seats.set(agentId, seat);
      seat.then(
        () => this.report({ ...this.event("agent_state"), agentId, state: "joined", voice: "on" }),
        (error) => {
          this.seats.delete(agentId);
          this.deps.log.warn("an agent could not join its call", { error: String(error) });
          void this.report({ ...this.event("agent_state"), agentId, state: "left", voice: "on" });
        },
      );
      this.listen();
    }
    const joined = await Promise.race([seat, wait(JOIN_WAIT_MS).then(() => null)]);
    return {
      state: joined ? "joined" : "joining",
      voice: "on",
      voiceId: joined?.voiceId ?? voiceId ?? join.voiceId ?? DEFAULT_VOICE,
    };
  }

  async removeAgent(agentId: string) {
    const seat = this.seats.get(agentId);
    if (!seat) return;
    this.seats.delete(agentId);
    if (this.last?.agentId === agentId) {
      this.turn?.abort();
      this.last = null;
    }
    await (await seat.catch(() => null))?.mouth.close();
    if (this.seats.size > 0) return;
    const ears = this.ears;
    this.ears = null;
    await (await ears?.catch(() => null))?.close();
  }

  /** What an agent's finished work has to tell: spoken once nobody is. */
  say(agentId: string, text: string) {
    this.toSay.push({ agentId, text });
    void this.sayQueued();
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.turn?.abort();
    for (const c of this.cutters.values()) clearTimeout(c.silent);
    await Promise.all([...this.seats.keys()].map((id) => this.removeAgent(id)));
    await this.report(this.event("transcript_closed"));
  }

  private event<T extends VoiceEvent["type"]>(type: T) {
    return { id: crypto.randomUUID(), type, callId: this.deps.callId };
  }

  private async sit(agentId: string, name: string, voiceId: string): Promise<Seat> {
    const { callId, livekit, media } = this.deps;
    const token = await livekit.token({
      room: callId,
      identity: `a:${agentId}`,
      name,
      grants: { canUpdateOwnMetadata: true },
    });
    const mouth = await media.speakAs({ url: livekit.url, token });
    mouth.show({ state: "listening", voice: "on" });
    this.names.set(`a:${agentId}`, name);
    return { id: agentId, name, voiceId, mouth };
  }

  private listen() {
    if (this.ears) return;
    const { callId, livekit, media, log } = this.deps;
    this.ears = livekit
      .token({ room: callId, identity: `ears:${callId}`, grants: { hidden: true, canPublish: false } })
      .then((token) =>
        media.listen(
          { url: livekit.url, token },
          { audio: (identity, pcm) => this.heard(identity, pcm), gone: (identity) => this.gone(identity) },
        ),
      );
    this.ears.catch((error) => {
      this.ears = null;
      log.warn("a call could not be heard", { error: String(error) });
    });
  }

  private heard(identity: string, pcm: Int16Array) {
    let mine = this.cutters.get(identity);
    if (!mine) {
      const cutter = new PhraseCutter({
        start: () => this.startedTalking(identity),
        stop: () => {
          this.talking.delete(identity);
          this.lastVoiceAt = this.now();
        },
        phrase: (phrase) => void this.phrase(identity, phrase),
      });
      mine = { cutter };
      this.cutters.set(identity, mine);
    }
    const { cutter } = mine;
    clearTimeout(mine.silent);
    mine.silent = setTimeout(() => cutter.flush(this.now()), SILENT_MS);
    cutter.push(pcm, this.now());
  }

  private gone(identity: string) {
    const mine = this.cutters.get(identity);
    if (!mine) return;
    clearTimeout(mine.silent);
    mine.cutter.flush(this.now());
    this.cutters.delete(identity);
  }

  private startedTalking(identity: string) {
    this.talking.add(identity);
    const now = this.now();
    if (now - this.lastActivityAt > ACTIVITY_MS) {
      this.lastActivityAt = now;
      void this.report({ ...this.event("activity"), at: new Date(now).toISOString() });
    }
    if (!this.speaking) return;
    const turn = this.turn;
    setTimeout(() => {
      if (this.talking.has(identity)) turn?.abort();
    }, BARGE_MS);
  }

  private async phrase(speaker: string, phrase: Phrase) {
    let said: { text: string; lang: string | null };
    try {
      said = await this.deps.bridge.transcribe(wavOf(phrase.pcm, HEARD_RATE));
    } catch (error) {
      this.deps.log.warn("a phrase could not be written down", { error: String(error) });
      return;
    }
    const text = said.text.trim().slice(0, 4000);
    if (!/\p{L}|\p{N}/u.test(text) || this.closed) return;
    const line: Line = { speaker, name: this.names.get(speaker) ?? "Someone", text, at: this.now() };
    this.keep(line, phrase, said.lang);
    const seats = await this.seated();
    // Any agent's line carries people's captions: the apps read only what agents send.
    const id = `${speaker}:${phrase.startMs}`;
    seats[0]?.mouth.data("captions", { id, speaker, text, final: true, lang: said.lang });
    const seat = whoAnswers({
      text,
      speaker,
      agents: seats,
      people: this.people,
      last: this.last,
      now: this.now(),
    });
    if (seat) await this.answer(seat, line);
  }

  private keep(line: Line, at: { startMs: number; endMs: number }, lang: string | null) {
    this.lines.push(line);
    if (this.lines.length > LINES_KEPT) this.lines.shift();
    const { openedAt } = this.deps;
    const item = {
      speaker: line.speaker,
      startMs: Math.max(0, Math.round(at.startMs - openedAt)),
      endMs: Math.max(0, Math.round(at.endMs - openedAt)),
      text: line.text.slice(0, 4000),
      lang: lang?.slice(0, 16) ?? null,
    };
    void this.report({ ...this.event("utterances"), items: [item] });
  }

  private async seated(): Promise<Seat[]> {
    const all = await Promise.all([...this.seats.values()].map((s) => s.catch(() => null)));
    return all.filter((s) => s !== null);
  }

  private async answer(seat: Seat, line: Line) {
    const { bridge, callId, log } = this.deps;
    const { speaker, text } = line;
    this.turn?.abort();
    const turn = new AbortController();
    this.turn = turn;
    this.last = { agentId: seat.id, to: speaker, at: this.now() };
    seat.mouth.show({ state: "thinking" });
    seat.mouth.data("face", { k: "gaze", to: speaker });
    try {
      const context = await bridge.context(callId, seat.id);
      for (const r of context.roster) this.names.set(r.identity, r.name);
      this.people = context.roster.filter((r) => r.kind === "person").length;
      if (turn.signal.aborted) return;
      const written = bridge.reply(
        {
          callId,
          agentId: seat.id,
          system: systemOf(context),
          // What it answers comes last, also when its own cut-off line was kept after it.
          messages: messagesOf(
            [...this.lines.filter((l) => l !== line), line].map((l) => ({
              ...l,
              name: this.names.get(l.speaker) ?? l.name,
            })),
            seat.id,
          ),
          maxTokens: 300,
        },
        turn.signal,
      );
      await this.speak(
        seat,
        this.takingWork(written, () => bridge.handoff({ callId, agentId: seat.id, speaker, text })),
        turn.signal,
      );
    } catch (error) {
      if (!turn.signal.aborted) log.warn("an agent could not answer in a call", { error: String(error) });
    } finally {
      if (this.turn === turn) {
        this.turn = null;
        this.last = { agentId: seat.id, to: speaker, at: this.now() };
      }
      seat.mouth.show({ state: "listening" });
      void this.sayQueued();
    }
  }

  /** The answer without its mark; a marked one is handed over before a word of it is said. */
  private async *takingWork(written: AsyncIterable<string>, handOff: () => Promise<void>) {
    let head: string | null = "";
    for await (const piece of written) {
      if (head === null) {
        yield piece;
        continue;
      }
      head += piece;
      const start = head.trimStart();
      if (WORK_MARK.startsWith(start) && start.length < WORK_MARK.length) continue;
      if (start.startsWith(WORK_MARK)) {
        await handOff();
        yield start.slice(WORK_MARK.length);
      } else yield head;
      head = null;
    }
    // An answer that was only (part of) the mark still hands the work over.
    if (head?.trim()) await handOff();
  }

  private async speak(seat: Seat, written: AsyncIterable<string>, signal: AbortSignal) {
    const { bridge, callId, log } = this.deps;
    const speaker = `a:${seat.id}`;
    const id = crypto.randomUUID();
    const pieces: { text: string; audio: Promise<Pcm | null> }[] = [];
    let wake: () => void = () => {};
    let done = false;
    let failure: unknown = null;
    const add = (sentences: string[]) => {
      for (const text of sentences) {
        const voiceId = seat.voiceId === DEFAULT_VOICE ? null : seat.voiceId;
        const audio = bridge.synthesize({ text, voiceId }, signal).catch((error) => {
          if (!signal.aborted) log.warn("a sentence could not be spoken", { error: String(error) });
          return null;
        });
        pieces.push({ text, audio });
      }
      wake();
    };
    const reading = (async () => {
      let rest = "";
      for await (const piece of written) {
        const cut = sentencesOf(rest + piece, false);
        rest = cut.rest;
        add(cut.ready);
      }
      add(sentencesOf(rest, true).ready);
    })()
      .catch((error) => {
        failure = error;
      })
      .finally(() => {
        done = true;
        wake();
      });

    const said: string[] = [];
    const unsaid: string[] = [];
    let startedAt = 0;
    try {
      for (let i = 0; !signal.aborted; i++) {
        while (i >= pieces.length && !done) await new Promise<void>((next) => (wake = next));
        const piece = pieces[i];
        if (!piece) break;
        const audio = await piece.audio;
        if (signal.aborted) break;
        if (!audio) {
          unsaid.push(piece.text);
          continue;
        }
        if (!startedAt) {
          startedAt = this.now();
          this.speaking = true;
          seat.mouth.show({ state: "speaking" });
          seat.mouth.data("face", { k: "speak", p: "start" });
        }
        said.push(piece.text);
        seat.mouth.data("captions", { id, speaker, text: said.join(" "), final: false, lang: null });
        await seat.mouth.play(audio, signal);
      }
    } finally {
      this.speaking = false;
    }
    await reading;
    if (startedAt) {
      const text = said.join(" ");
      seat.mouth.data("face", { k: "speak", p: "end" });
      seat.mouth.data("captions", { id, speaker, text, final: true, lang: null });
      this.keep({ speaker, name: seat.name, text, at: this.now() }, { startMs: startedAt, endMs: this.now() }, null);
    }
    this.lastVoiceAt = this.now();
    // No voice for it (a key out of credit, a provider down): the words still reach the conversation.
    if (unsaid.length > 0 && !signal.aborted)
      await bridge.chat({ callId, agentId: seat.id, text: unsaid.join(" ").slice(0, 4000) });
    if (failure && !signal.aborted) throw failure;
  }

  private async sayQueued() {
    if (this.saying) return;
    this.saying = true;
    try {
      while (this.toSay.length > 0 && !this.closed) {
        if (this.turn || this.talking.size > 0 || this.now() - this.lastVoiceAt < QUIET_MS) {
          await wait(200);
          continue;
        }
        const next = this.toSay.shift();
        const seat = await this.seats.get(next?.agentId ?? "")?.catch(() => null);
        if (!next || !seat) continue;
        const turn = new AbortController();
        this.turn = turn;
        try {
          await this.speak(seat, once(next.text), turn.signal);
        } catch (error) {
          this.deps.log.warn("an agent's news could not be told", { error: String(error) });
        } finally {
          if (this.turn === turn) this.turn = null;
          seat.mouth.show({ state: "listening" });
        }
      }
    } finally {
      this.saying = false;
    }
  }
}

async function* once(text: string) {
  yield text;
}
