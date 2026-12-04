import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { Button } from "../../../../../src/components/shared/Button";
import { EMOTIONS, INTENSITIES, bodyFor, type Emotion, type Intensity } from "./emotions";
import { FerroDriver, FerroRenderer, moodColor, readPalette } from "./ferro";
import { gestureById } from "./gestures";
import { PHRASES, VOCABULARY, parseScript, type ScriptStep } from "./script";
import { SWARM_DURATION } from "./swarm";
import "./ferro.css";

const SPACES = [
  { id: "chat", label: "Chat width", width: 720, height: 200 },
  { id: "sidebar", label: "Sidebar width", width: 272, height: 168 },
] as const;

const MARK: Record<Intensity, string> = { soft: ".", medium: "", strong: "!" };

/** Where choices sit in its space: across the lower part, spread by how many there are. */
const PILL_V = 0.1;
function choiceAt(count: number, index: number) {
  return count === 1 ? 0.5 : count === 2 ? [0.3, 0.7][index] : [0.2, 0.5, 0.8][index];
}
const wait = (seconds: number) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));

function FerroSurface({ width, height, driver, withPills = false }: { width: number; height: number; driver: FerroDriver; withPills?: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const glow = useRef<HTMLDivElement>(null);
  const [failure, setFailure] = useState("");
  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    el.width = Math.round(width * dpr);
    el.height = Math.round(height * dpr);
    let renderer: FerroRenderer;
    try { renderer = new FerroRenderer(el, withPills); } catch (error) { setFailure((error as Error).message); return; }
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
        // The mood's light lives in the page, behind the canvas, following the drop: it spills past the
        // canvas edges instead of stopping at them, and stays gentle.
        const g = glow.current;
        if (g) {
          const b = driver.body;
          const x = 0.5 + b.shift / (2.3 * (width / height));
          const y = 0.5 - (b.rise - 0.12) / 2.3;
          const [r, gr, bl] = driver.mood.map((v) => Math.round(v * 255));
          g.style.setProperty("--ax-glow-x", `${(x * 100).toFixed(1)}%`);
          g.style.setProperty("--ax-glow-y", `${(y * 100).toFixed(1)}%`);
          g.style.setProperty("--ax-glow-color", `rgb(${r} ${gr} ${bl})`);
          g.style.setProperty("--ax-glow-strength", (0.06 + Math.min(1.3, Math.max(0, b.glow)) * 0.11).toFixed(3));
        }
      }
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => { cancelAnimationFrame(raf); io.disconnect(); };
  }, [width, height, driver, withPills]);
  return failure
    ? <div className="ax-ferro__failure" style={{ width, height }}>{failure}</div>
    : <div className="ax-ferro__lit" style={{ width, height }}>
      <div ref={glow} className="ax-ferro__glow" aria-hidden="true" />
      <canvas ref={canvas} className="ax-ferro__canvas" width={width} height={height} style={{ width, height }} aria-hidden="true" />
    </div>;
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
  const [script, setScript] = useState(PHRASES[1].script);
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
    driver.feel(bodyFor(next, INTENSITIES[level]), moodColor(palette, next.mood), next.burst, next.manner);
  };

  /** Choices it has pulled out of itself; they live inside its world, not under it. */
  const [offer, setOffer] = useState<{ key: number; choices: string[]; chosen?: number } | null>(null);
  const offerRef = useRef<HTMLDivElement>(null);

  const offerChoices = (text: string | undefined, level: Intensity, withGesture = true) => {
    const choices = (text ?? "Deploy now / Wait for CI").split("/").map((choice) => choice.trim()).filter(Boolean).slice(0, 3);
    // The choices are there at once; only then does the drop react to them, so nobody waits.
    setOffer({ key: Date.now(), choices });
    const g = gestureById("offer");
    if (g && withGesture) window.setTimeout(() => driver.play(g, INTENSITIES[level]), 80);
    return 0.4;
  };

  /** The 🫴 cue inside a strip: the choices are already out, so it only presents them with the gesture. */
  const presentChoices = (level: Intensity) => {
    const g = gestureById("offer");
    return g ? Math.min(0.6, driver.play(g, INTENSITIES[level])) : 0.4;
  };

  // Once the labels are laid out, hand their sizes to the world so the metal pills fit them exactly.
  useLayoutEffect(() => {
    const host = offerRef.current;
    if (!offer || !host) { driver.setPills([]); return; }
    const height = host.clientHeight || SPACES[0].height;
    const pills = [...host.querySelectorAll<HTMLElement>(".ax-ferro__pill")].map((el, index) => ({
      u: choiceAt(offer.choices.length, index), v: PILL_V + el.offsetHeight / 2 / height,
      w: el.offsetWidth / height, h: el.offsetHeight / height,
    }));
    driver.setPills(pills);
  }, [offer?.key, driver]); // eslint-disable-line react-hooks/exhaustive-deps

  const choose = (index: number, choice: string) => {
    // The user has answered, so the rest of the strip is moot: stop it and respond to the choice instead.
    playId.current++;
    setPlaying(false);
    driver.interrupt();
    setOffer((current) => (current ? { ...current, chosen: index } : current));
    driver.choosePill(index);
    const g = gestureById("yes");
    if (g) driver.play(g, INTENSITIES.soft);
    setLine(`${choice}, on it`);
    window.setTimeout(() => setOffer((current) => (current?.chosen === index ? null : current)), 900);
  };

  /** Every gesture-like token: a body gesture, a swarm (figure, splash, swarm) or pointing at a choice. */
  const gesture = (id: string, level: Intensity = intensity, say?: string) => {
    if (say) setLine(say);
    if (id === "left" || id === "right") {
      // Pointing lights the choice on that side the way a hover does, so the user sees which one it means.
      const side = id === "left" ? -1 : 1;
      driver.point(side, 2.4);
      const target = side < 0 ? 0 : (driver.pills.length || 1) - 1;
      if (driver.pills.length) {
        driver.hoverPill(target);
        window.setTimeout(() => driver.hoverPill(null), 2100);
      }
      return 2.4;
    }
    if (id in SWARM_DURATION) {
      driver.swarm(id);
      return SWARM_DURATION[id];
    }
    const g = gestureById(id);
    if (!g) return 0;
    // Played in the manner of the feeling underneath; the returned time is at that feeling's tempo.
    return driver.play(g, INTENSITIES[level]);
  };

  useEffect(() => { feel(emotion, intensity); // first posture
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const playId = useRef(0);
  const play = async (source = script) => {
    const id = ++playId.current;
    const { items, warnings } = parseScript(source);
    // Choices never wait for the animation: if the strip offers any, they are on the stage from its first
    // frame, and the 🫴 cue later only plays the gesture over them. Otherwise earlier choices fold back in.
    const offered = items.find((item): item is ScriptStep => item.kind === "cue" && item.gestures.includes("offer"));
    if (offered) offerChoices(offered.say, offered.level, false);
    else setOffer(null);
    setError(warnings.join(" · "));
    setPlaying(true);
    for (let index = 0; index < items.length; index++) {
      if (playId.current !== id) return; // a newer strip took over
      const item = items[index];
      if (item.kind === "gap") { await wait(item.seconds); continue; }
      // The feeling goes first, so every gesture in this cue is performed in its manner.
      const offering = item.gestures.includes("offer");
      // When it offers, the quoted text is the choices, not a line to say.
      const say = offering ? undefined : item.say;
      if (item.feeling) {
        const next = EMOTIONS.find((e) => e.id === item.feeling)!;
        feel(next, item.level, say ?? next.line);
      } else if (say) {
        setLine(say);
      }
      let hold = item.gestures.length ? 0 : 1.4;
      for (let round = 0; round < item.repeat; round++) {
        // Gestures written together (a+b) start together, each on its own channel.
        const longest = Math.max(0, ...item.gestures.map((g) => (g === "offer" ? presentChoices(item.level) : gesture(g, item.level))));
        hold = Math.max(hold, longest);
        if (round < item.repeat - 1) {
          await wait(longest * 0.8);
          if (playId.current !== id) return;
        }
      }
      // "a > b": the next cue starts before this one ends, so the two overlap and flow together.
      const next = items[index + 1];
      const flowing = next?.kind === "cue" && next.flow;
      await wait(item.seconds ?? (flowing ? hold * 0.55 : hold));
    }
    if (playId.current === id) setPlaying(false);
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
          <div className="ax-ferro__stage" style={{ width: SPACES[0].width, height: SPACES[0].height }}>
            <FerroSurface width={SPACES[0].width} height={SPACES[0].height} driver={driver} withPills />
            {/* The choices come out of the drop itself and land inside its space; it can point at them. */}
            {/* The pills themselves are liquid metal in its world; these are their labels and hit areas,
                clickable from the first frame so nobody waits for the animation. */}
            {offer && <div key={offer.key} ref={offerRef} className="ax-ferro__offer" data-picked={offer.chosen !== undefined ? "" : undefined}>
              {offer.choices.map((choice, index) => (
                <button key={choice} type="button" className="ax-ferro__pill" data-chosen={offer.chosen === index ? "" : undefined}
                  style={{ left: `${choiceAt(offer.choices.length, index) * 100}%`, bottom: `${PILL_V * 100}%` } as CSSProperties}
                  onMouseEnter={() => driver.hoverPill(index)} onMouseLeave={() => driver.hoverPill(null)}
                  onFocus={() => driver.hoverPill(index)} onBlur={() => driver.hoverPill(null)}
                  onClick={() => choose(index, choice)}>{choice}</button>
              ))}
            </div>}
          </div>
          <p key={line} className="ax-ferro__message-line">{guess && !guess.picked ? "…" : line}</p>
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
          {VOCABULARY.filter((entry) => entry.gesture && !entry.feeling).map((entry) => (
            <Button key={entry.id} size="sm" variant="ghost"
              onClick={() => (entry.id === "offer" ? offerChoices(undefined, intensity) : gesture(entry.id))}>{entry.emoji[0]} {entry.words[0]}</Button>
          ))}
        </div>
      </section>

      <section className="ax-ferro__panel ax-ferro__panel--script" aria-label="Script">
        <h3>Phrasebook <span>everyday moments, written as strips</span></h3>
        <div className="ax-ferro__chips">
          {PHRASES.map((phrase) => (
            <Button key={phrase.name} size="sm" variant="ghost" onClick={() => { setScript(phrase.script); void play(phrase.script); }}>{phrase.name}</Button>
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
            <button key={entry.id} type="button" className="ax-ferro__token"
              title={`${entry.words[0]} · ${entry.feeling && entry.gesture ? "feeling + gesture" : entry.feeling ? "feeling" : "gesture"}`}
              onClick={() => append(`${entry.emoji[0]}${MARK[intensity]}`)}>{entry.emoji[0]}</button>
          ))}
        </div>
        <p className="ax-ferro__legend">
          <code>😟+☝️</code> together: the feeling is how, the gesture is what. <code>&gt;</code> flows on without a seam,
          <code>.</code> soft, <code>!</code> strong, <code>×2</code> repeat, <code>2s</code> hold, <code>"…"</code> says, <code>-0.4-</code> pause,
          <code>🫴 "A / B"</code> offers choices. Some emoji carry both layers: <code>🥳 🙇 🤗 🤦 😅</code>. Words work too.
        </p>
      </section>
    </div>
  </div>;
}
