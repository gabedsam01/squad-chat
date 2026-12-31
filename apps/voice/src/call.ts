import { type Bridge, BridgeError, type Pcm, type ServiceVoice, type VoiceEvent } from "./bridge";
import { Aloud } from "./echo";
import type { LiveKit } from "./livekit";
import type { Ears, Media, Mouth } from "./media";
import { ownVoice } from "./own-voice";
import { HEARD_RATE, type Phrase, PhraseCutter, wavOf } from "./segments";
import { echoes, type Line, messagesOf, sentencesOf, systemOf, WORK_MARK, whoAnswers } from "./turns";
import { createVoiceDetector, type VoiceDetector } from "./vad";
import type { VoicePrint } from "./voiceprint";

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
  /** Tells a voice from a noise, one per person. */
  detector?: () => VoiceDetector;
  /** Tells one person's voice from another's. Without it, whoever a mic hears is its person. */
  print?: VoicePrint | null;
}

/** Something a person is saying: the turn it talks over, if an agent was speaking. */
interface Remark {
  over: AbortController | null;
}

interface Seat {
  id: string;
  name: string;
  voiceId: string;
  mouth: Mouth;
}

/** While an agent speaks, a voice this many times weaker than the person's own is someone behind them, or a TV. */
const FAR = 4;
/** Quiet a finished piece of work waits for before its agent speaks up. */
const QUIET_MS = 1200;
const ACTIVITY_MS = 15_000;
/** No audio for this long: the mic went off in the middle of a phrase. */
const SILENT_MS = 900;
/** Both under the 5 s the server waits for an agent to join. */
const VOICES_MS = 1500;
const JOIN_WAIT_MS = 2500;
/** An agent whose room never opens is given up, and can be added again. */
const SIT_MS = 20_000;
const RELISTEN_MS = 2000;
const CLOSE_MS = 2000;
const LINES_KEPT = 200;

const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/** The voice of no choice: the provider's own default. */
const RETRY_MS = 300;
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
  /** The seats whose agent is in the room: one still on its way in holds nobody up. */
  private readonly ready = new Map<string, Seat>();
  private readonly lines: Line[] = [];
  private readonly names = new Map<string, string>();
  private readonly cutters = new Map<
    string,
    { cutter: PhraseCutter<Remark>; silent?: ReturnType<typeof setTimeout> }
  >();
  private readonly talking = new Set<string>();
  /** Remarks not written down yet: an agent waits in its place until it is known whether anything was said. */
  private readonly holding = new Set<Remark>();
  /** How loud each person usually is. */
  private readonly usual = new Map<string, number>();
  /** What the agents play, to take it out of the mics that hear it. */
  private readonly played = new Aloud();
  /** What the agent speaking has said so far, to know its echo. */
  private aloud = "";
  private readonly toSay: { agentId: string; text: string }[] = [];
  private people = new Set<string>();
  private ears: Promise<Ears> | null = null;
  private turn: AbortController | null = null;
  private answering: Promise<void> = Promise.resolve();
  private speaking = false;
  private saying = false;
  private closed = false;
  private transcriptClosed = false;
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
    if (event.type === "participant") this.people[event.joined ? "add" : "delete"](event.identity);
    this.outgoing = this.outgoing.then(async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await this.deps.bridge.events([event]);
        } catch (error) {
          // Refused, not missed: saying it again changes nothing and holds up what comes after.
          const refused = error instanceof BridgeError && error.status < 500 && error.status !== 429;
          if (refused || attempt === 3)
            return this.deps.log.warn("voice event lost", { type: event.type, error: String(error) });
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
          await Promise.race([
            this.deps.bridge.voices().then(
              (v) => v.voices,
              () => [],
            ),
            wait(VOICES_MS).then(() => [] as ServiceVoice[]),
          ]),
          join,
        );
    // Asked twice at once: the first one's seat counts.
    let seat = this.seats.get(agentId);
    if (!seat) {
      const mine = this.sit(agentId, join.name, voiceId ?? DEFAULT_VOICE);
      seat = mine;
      this.seats.set(agentId, mine);
      mine.then(
        (sat) => {
          if (this.seats.get(agentId) !== mine) return;
          this.ready.set(agentId, sat);
          void this.report({ ...this.event("agent_state"), agentId, state: "joined", voice: "on" });
        },
        (error) => {
          if (this.seats.get(agentId) !== mine) return;
          this.seats.delete(agentId);
          this.deps.log.warn("an agent could not join its call", { error: String(error) });
          void this.report({ ...this.event("agent_state"), agentId, state: "left", voice: "on" });
        },
      );
    }
    this.listen();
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
    const sat = this.ready.get(agentId);
    this.seats.delete(agentId);
    this.ready.delete(agentId);
    if (this.last?.agentId === agentId) {
      this.turn?.abort();
      this.last = null;
    }
    // One still on its way in leaves as it arrives.
    if (sat) await sat.mouth.close().catch(() => undefined);
    else void seat.then((s) => s.mouth.close()).catch(() => undefined);
    if (this.seats.size > 0) return;
    const ears = this.ears;
    this.ears = null;
    await ears?.then((e) => e.close()).catch(() => undefined);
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
    // What an agent was saying is in the transcript before it closes.
    await Promise.race([this.answering, wait(CLOSE_MS)]);
    await Promise.all([...this.seats.keys()].map((id) => this.removeAgent(id)));
    this.transcriptClosed = true;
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
    const joining = media.speakAs({ url: livekit.url, token }, this.played);
    const mouth = await Promise.race([joining, wait(SIT_MS).then(() => null)]);
    if (!mouth) {
      void joining.then((m) => m.close()).catch(() => undefined);
      throw new Error("the room did not open in time");
    }
    mouth.show({ state: "listening", voice: "on" });
    this.names.set(`a:${agentId}`, name);
    return { id: agentId, name, voiceId, mouth };
  }

  private listen() {
    if (this.ears || this.closed) return;
    const { callId, livekit, media, log } = this.deps;
    const lost = () => {
      if (this.ears !== mine) return;
      this.ears = null;
      void this.listenAgain();
    };
    const mine: Promise<Ears> = livekit
      .token({ room: callId, identity: `ears:${callId}`, grants: { hidden: true, canPublish: false } })
      .then((token) =>
        media.listen(
          { url: livekit.url, token },
          { audio: (identity, pcm) => this.heard(identity, pcm), gone: (identity) => this.gone(identity), lost },
          this.played,
        ),
      );
    this.ears = mine;
    mine.catch((error) => {
      log.warn("a call could not be heard", { error: String(error) });
      lost();
    });
  }

  private async listenAgain(): Promise<void> {
    await wait(RELISTEN_MS);
    if (this.closed || this.ears || this.seats.size === 0) return;
    // Joining a room that closed would open it anew.
    const open = await this.deps.livekit.roomOpenedAt(this.deps.callId).catch(() => undefined);
    if (open === null) return;
    if (open === undefined) return this.listenAgain();
    if (this.seats.size > 0) this.listen();
  }

  private heard(identity: string, pcm: Int16Array) {
    this.people.add(identity);
    let mine = this.cutters.get(identity);
    if (!mine) {
      const { print } = this.deps;
      const cutter = new PhraseCutter<Remark>(
        {
          start: () => {
            this.startedTalking(identity);
            return { over: this.speaking ? this.turn : null };
          },
          insists: (level, remark) => {
            if (!remark.over || !this.isFar(identity, level)) this.holding.add(remark);
          },
          stop: () => {
            this.talking.delete(identity);
            this.lastVoiceAt = this.now();
          },
          nobody: (remark) => {
            this.talking.delete(identity);
            this.holding.delete(remark);
          },
          phrase: (phrase, remark) => {
            void this.phrase(identity, phrase, remark.over).finally(() => this.holding.delete(remark));
          },
        },
        (this.deps.detector ?? createVoiceDetector)(),
        print ? ownVoice(print) : null,
      );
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

  private isFar(identity: string, level: number) {
    return level * FAR < (this.usual.get(identity) ?? 0);
  }

  private startedTalking(identity: string) {
    this.talking.add(identity);
    const now = this.now();
    if (now - this.lastActivityAt > ACTIVITY_MS) {
      this.lastActivityAt = now;
      void this.report({ ...this.event("activity"), at: new Date(now).toISOString() });
    }
  }

  /** `over`: the turn that was being spoken when it started. Words of the person's own end it, anything else doesn't. */
  private async phrase(speaker: string, phrase: Phrase, over: AbortController | null) {
    if (over && this.isFar(speaker, phrase.level)) return;
    let said: { text: string; lang: string | null };
    try {
      said = await this.deps.bridge.transcribe(wavOf(phrase.pcm, HEARD_RATE));
    } catch (error) {
      this.deps.log.warn("a phrase could not be written down", { error: String(error) });
      return;
    }
    const text = said.text.trim().slice(0, 4000);
    if (!/\p{L}|\p{N}/u.test(text) || this.closed) return;
    if (over && echoes(text, this.aloud)) return;
    over?.abort();
    const usual = this.usual.get(speaker);
    this.usual.set(speaker, usual ? usual * 0.7 + phrase.level * 0.3 : phrase.level);
    const line: Line = { speaker, name: this.names.get(speaker) ?? "Someone", text, at: this.now() };
    this.keep(line, phrase, said.lang);
    const seats = [...this.ready.values()];
    // Any agent's line carries people's captions: the apps read only what agents send.
    const id = `${speaker}:${phrase.startMs}`;
    seats[0]?.mouth.data("captions", { id, speaker, text, final: true, lang: said.lang });
    const seat = whoAnswers({
      text,
      speaker,
      agents: seats,
      people: Math.max(1, this.people.size),
      last: this.last,
      now: this.now(),
    });
    if (!seat) return;
    this.answering = this.answer(seat, line);
  }

  private keep(line: Line, at: { startMs: number; endMs: number }, lang: string | null) {
    if (this.transcriptClosed) return;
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
      this.people = new Set(context.roster.filter((r) => r.kind === "person").map((r) => r.identity));
      if (turn.signal.aborted) return;
      const written = bridge.reply(
        {
          callId,
          agentId: seat.id,
          speaker,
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
        turn,
      );
    } catch (error) {
      if (!turn.signal.aborted) log.warn("an agent could not answer in a call", { error: String(error) });
    } finally {
      if (this.turn === turn) {
        this.turn = null;
        this.last = { agentId: seat.id, to: speaker, at: this.now() };
      }
      // Cut off by its own next answer, it is thinking already.
      if (!this.turn || this.last?.agentId !== seat.id) seat.mouth.show({ state: "listening" });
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

  private async speak(seat: Seat, written: AsyncIterable<string>, turn: AbortController) {
    const { bridge, callId, log } = this.deps;
    const { signal } = turn;
    const speaker = `a:${seat.id}`;
    const id = crypto.randomUUID();
    const pieces: { text: string; audio: Promise<Pcm | null> }[] = [];
    const voiceId = seat.voiceId === DEFAULT_VOICE ? null : seat.voiceId;
    const voiced = (text: string) =>
      bridge.synthesize({ text, voiceId }, signal).catch((error) => {
        if (!signal.aborted) log.warn("a sentence could not be spoken", { error: String(error) });
        return null;
      });
    let wake: () => void = () => {};
    let done = false;
    let failure: unknown = null;
    const add = (sentences: string[]) => {
      for (const text of sentences) pieces.push({ text, audio: voiced(text) });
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
        let audio = await piece.audio;
        if (!audio && !signal.aborted) {
          // Once more on its turn: a provider may refuse what is asked beside the other sentences and the answer itself.
          await new Promise((r) => setTimeout(r, RETRY_MS));
          if (!signal.aborted) audio = await voiced(piece.text);
        }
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
        this.aloud = said.join(" ");
        await seat.mouth.play(audio, signal, () => this.holding.size > 0);
      }
    } catch (error) {
      log.warn("an agent was cut off", { error: String(error) });
      turn.abort();
    }
    this.speaking = false;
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
        const seat = this.ready.get(next?.agentId ?? "");
        if (!next || !seat) continue;
        const turn = new AbortController();
        this.turn = turn;
        try {
          await this.speak(seat, once(next.text), turn);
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
