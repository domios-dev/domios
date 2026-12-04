import { useEffect, useRef, useState } from "react";
import { Button } from "../../../../../src/components/shared/Button";
import { EMOTIONS, INTENSITIES, bodyFor, type Emotion, type Intensity } from "./emotions";
import { FerroDriver, FerroRenderer, moodColor, readPalette } from "./ferro";
import { gestureById } from "./gestures";
import { EXAMPLES, VOCABULARY, parseScript } from "./script";
import { SWARM_DURATION } from "./swarm";
import "./ferro.css";

const SPACES = [
  { id: "chat", label: "Chat width", width: 720, height: 200 },
  { id: "sidebar", label: "Sidebar width", width: 272, height: 168 },
] as const;

const MARK: Record<Intensity, string> = { soft: ".", medium: "", strong: "!" };
const wait = (seconds: number) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));

function FerroSurface({ width, height, driver }: { width: number; height: number; driver: FerroDriver }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [failure, setFailure] = useState("");
  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    el.width = Math.round(width * dpr);
    el.height = Math.round(height * dpr);
    let renderer: FerroRenderer;
    try { renderer = new FerroRenderer(el); } catch (error) { setFailure((error as Error).message); return; }
    let palette = readPalette(el);
    let age = 0;
    let last = performance.now();
    let visible = true;
    const io = new IntersectionObserver(([entry]) => { visible = entry?.isIntersecting ?? true; });
    io.observe(el);
    let raf = 0;
    const frame = (now: number) => {
      age += (now - last) / 1000;
      last = now;
      if (age > 1) { palette = readPalette(el); age = 0; }
      if (visible && !document.hidden) {
        driver.advance(now);
        renderer.draw(driver, palette);
      }
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => { cancelAnimationFrame(raf); io.disconnect(); };
  }, [width, height, driver]);
  return failure
    ? <div className="ax-ferro__failure" style={{ width, height }}>{failure}</div>
    : <canvas ref={canvas} className="ax-ferro__canvas" width={width} height={height} style={{ width, height }} aria-hidden="true" />;
}

/** Russell's circumplex: pleasant to the right, activated to the top. Each emotion is a point you can pick. */
function EmotionMap({ selected, onPick }: { selected: Emotion; onPick(emotion: Emotion): void }) {
  return <div className="ax-ferro__map" role="radiogroup" aria-label="Feeling">
    <span className="ax-ferro__axis ax-ferro__axis--x" aria-hidden="true" />
    <span className="ax-ferro__axis ax-ferro__axis--y" aria-hidden="true" />
    <span className="ax-ferro__pole ax-ferro__pole--top">activated</span>
    <span className="ax-ferro__pole ax-ferro__pole--bottom">calm</span>
    <span className="ax-ferro__pole ax-ferro__pole--left">unpleasant</span>
    <span className="ax-ferro__pole ax-ferro__pole--right">pleasant</span>
    {EMOTIONS.map((emotion) => (
      <button key={emotion.id} type="button" role="radio" aria-checked={selected.id === emotion.id}
        className="ax-ferro__point" onClick={() => onPick(emotion)}
        style={{ left: `${50 + emotion.valence * 42}%`, top: `${50 - emotion.arousal * 40}%` }}>
        <i aria-hidden="true" />{emotion.name}
      </button>
    ))}
  </div>;
}

export function FerroLab() {
  const [driver] = useState(() => new FerroDriver());
  const [emotion, setEmotion] = useState<Emotion>(EMOTIONS.find((e) => e.id === "calm")!);
  const [intensity, setIntensity] = useState<Intensity>("medium");
  const [line, setLine] = useState(emotion.line);
  const [script, setScript] = useState(EXAMPLES[3].script);
  const [error, setError] = useState("");
  const [playing, setPlaying] = useState(false);
  const [guess, setGuess] = useState<{ answer: Emotion; options: Emotion[]; picked?: string; score: number; rounds: number } | null>(null);
  const host = useRef<HTMLDivElement>(null);

  /** Legibility check: a random feeling plays with its line hidden, and you pick what it is. */
  const nextGuess = (score = guess?.score ?? 0, rounds = guess?.rounds ?? 0) => {
    const answer = EMOTIONS[Math.floor(Math.random() * EMOTIONS.length)];
    const others = EMOTIONS.filter((e) => e.id !== answer.id).sort(() => Math.random() - 0.5).slice(0, 3);
    const options = [answer, ...others].sort(() => Math.random() - 0.5);
    setGuess({ answer, options, score, rounds });
    feel(answer, "medium");
  };

  const feel = (next: Emotion, level: Intensity, say = next.line) => {
    setEmotion(next);
    setIntensity(level);
    setLine(say);
    const palette = readPalette(host.current ?? document.documentElement);
    driver.feel(bodyFor(next, INTENSITIES[level]), moodColor(palette, next.mood), next.burst);
  };

  const [pointed, setPointed] = useState<number>(0);
  const pointTimer = useRef(0);

  /** Every gesture-like token: a body gesture, a swarm (figure, splash, swarm) or pointing at a choice. */
  const gesture = (id: string, level: Intensity = intensity, say?: string) => {
    if (say) setLine(say);
    if (id === "left" || id === "right") {
      const side = id === "left" ? -1 : 1;
      driver.point(side, 2.4);
      setPointed(side);
      window.clearTimeout(pointTimer.current);
      pointTimer.current = window.setTimeout(() => setPointed(0), 2400);
      return 2.4;
    }
    if (id in SWARM_DURATION) {
      driver.swarm(id);
      return SWARM_DURATION[id];
    }
    const g = gestureById(id);
    if (!g) return 0;
    driver.play(g, INTENSITIES[level]);
    return g.duration;
  };

  useEffect(() => { feel(emotion, intensity); // first posture
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const play = async (source = script) => {
    setError("");
    let items;
    try { items = parseScript(source); } catch (failure) { setError((failure as Error).message); return; }
    setPlaying(true);
    for (const item of items) {
      if (item.kind === "gap") { await wait(item.seconds); continue; }
      let hold = 1.4;
      if (item.feeling) {
        const next = EMOTIONS.find((e) => e.id === item.feeling)!;
        feel(next, item.level, item.say ?? next.line);
      }
      if (item.gesture) hold = Math.max(hold, gesture(item.gesture, item.level, item.say));
      await wait(item.seconds ?? hold);
    }
    setPlaying(false);
  };

  /** The constructor: every chip appends its token, at the chosen intensity, to the strip. */
  const append = (token: string) => {
    setScript((current) => {
      const trimmed = current.trimEnd();
      const body = trimmed.endsWith("|") ? trimmed.slice(0, -1).trimEnd() : trimmed;
      return `${body}${body.endsWith("|") ? "" : " "}${token}|`;
    });
  };

  return <div className="ax-ferro" ref={host}>
    <div className="ax-ferro__spaces">
      {/* In the chat it lives inside its own message, with no frame: the drop, its line, and the choices it can point at. */}
      <figure className="ax-ferro__space" style={{ width: SPACES[0].width }}>
        <figcaption>{SPACES[0].label} · in its message</figcaption>
        <div className="ax-ferro__message">
          <FerroSurface width={SPACES[0].width} height={SPACES[0].height} driver={driver} />
          <p key={line} className="ax-ferro__message-line">{guess && !guess.picked ? "…" : line}</p>
          <div className="ax-ferro__choices">
            <Button size="sm" variant={pointed === -1 ? "accent" : "ghost"} onClick={() => gesture("left")}>Deploy now</Button>
            <Button size="sm" variant={pointed === 1 ? "accent" : "ghost"} onClick={() => gesture("right")}>Wait for CI</Button>
          </div>
        </div>
      </figure>
      <figure className="ax-ferro__space" style={{ width: SPACES[1].width }}>
        <figcaption>{SPACES[1].label}</figcaption>
        <div className="sidebar-team-unit ax-ferro__card">
          <FerroSurface width={SPACES[1].width} height={SPACES[1].height} driver={driver} />
          <div className="ax-ferro__caption">
            <span className="sidebar-team-name">Rollo</span>
            <span key={line} className="ax-ferro__line">{guess && !guess.picked ? "…" : line}</span>
          </div>
        </div>
      </figure>
    </div>

    <section className="ax-ferro__guess" aria-label="Guess the feeling">
      {!guess ? (
        <Button size="sm" variant="primary" onClick={() => nextGuess(0, 0)}>Guess the feeling</Button>
      ) : (
        <>
          <span className="ax-ferro__guess-ask">{guess.picked ? (guess.picked === guess.answer.id ? `Yes, ${guess.answer.name.toLowerCase()}` : `It was ${guess.answer.name.toLowerCase()}`) : "What does it feel?"}</span>
          <div className="ax-ferro__group">
            {guess.options.map((option) => (
              <Button key={option.id} size="sm"
                variant={guess.picked ? (option.id === guess.answer.id ? "accent" : option.id === guess.picked ? "danger" : "ghost") : "ghost"}
                disabled={Boolean(guess.picked)}
                onClick={() => setGuess({ ...guess, picked: option.id, score: guess.score + (option.id === guess.answer.id ? 1 : 0), rounds: guess.rounds + 1 })}>
                {option.name}
              </Button>
            ))}
          </div>
          <span className="ax-ferro__guess-score">{guess.score} of {guess.rounds}</span>
          {guess.picked && <Button size="sm" variant="primary" onClick={() => nextGuess()}>Next</Button>}
          <Button size="sm" variant="ghost" onClick={() => setGuess(null)}>Stop</Button>
        </>
      )}
    </section>

    <div className="ax-ferro__controls">
      <section className="ax-ferro__panel" aria-label="Feelings">
        <h3>Feelings <span>stay until the next one</span></h3>
        <EmotionMap selected={emotion} onPick={(next) => feel(next, intensity)} />
        <div className="ax-ferro__group" role="radiogroup" aria-label="Intensity">
          {(Object.keys(INTENSITIES) as Intensity[]).map((level) => (
            <Button key={level} role="radio" aria-checked={intensity === level} size="sm" variant={intensity === level ? "accent" : "ghost"}
              onClick={() => feel(emotion, level)}>{level}</Button>
          ))}
        </div>
      </section>

      <section className="ax-ferro__panel" aria-label="Gestures">
        <h3>Gestures <span>play once, over the feeling</span></h3>
        <div className="ax-ferro__chips">
          {VOCABULARY.filter((entry) => entry.kind === "gesture").map((entry) => (
            <Button key={entry.id} size="sm" variant="ghost" onClick={() => gesture(entry.id)}>{entry.emoji[0]} {entry.words[0]}</Button>
          ))}
        </div>
      </section>

      <section className="ax-ferro__panel ax-ferro__panel--script" aria-label="Script">
        <h3>Script <span>what an agent writes</span></h3>
        <div className="ax-ferro__chips">
          {EXAMPLES.map((example) => (
            <Button key={example.name} size="sm" variant="ghost" onClick={() => { setScript(example.script); void play(example.script); }}>{example.name}</Button>
          ))}
        </div>
        <textarea className="ax-ferro__script" rows={3} spellCheck={false} value={script} onChange={(event) => setScript(event.target.value)} aria-label="Animo script" />
        <div className="ax-ferro__group">
          <Button size="sm" variant="primary" loading={playing} onClick={() => void play()}>Play</Button>
          <Button size="sm" variant="ghost" onClick={() => setScript("@animo 1\n||")}>Clear</Button>
          <Button size="sm" variant="ghost" onClick={() => append("-0.4-")}>Pause</Button>
          {error && <span role="alert" className="ax-ferro__error">{error}</span>}
        </div>
        <div className="ax-ferro__chips ax-ferro__chips--tokens" aria-label="Add to the script">
          {VOCABULARY.map((entry) => (
            <button key={entry.id} type="button" className="ax-ferro__token" title={`${entry.words[0]} · ${entry.kind}`}
              onClick={() => append(`${entry.emoji[0]}${MARK[intensity]}`)}>{entry.emoji[0]}</button>
          ))}
        </div>
        <p className="ax-ferro__legend">
          <code>.</code> soft, <code>!</code> strong, <code>2s</code> hold, <code>"…"</code> says, <code>-0.4-</code> pause, <code>😊+👋</code> together.
          Words work too: <code>hi</code>, <code>think</code>, <code>sorry</code>.
        </p>
      </section>
    </div>
  </div>;
}
