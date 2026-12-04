import React, { useEffect, useRef, useState } from 'react';

/** A media element is created only after an explicit play gesture. */
export function MiniPlayer({ src, label, duration }: { src: string; label: string; duration: string }) {
  const audio = useRef<HTMLAudioElement | null>(null);
  const channel = useRef<BroadcastChannel | null>(null);
  const [playing, setPlaying] = useState(false);
  const [position, setPosition] = useState(0);
  const [loop, setLoop] = useState(false);
  const [error, setError] = useState(false);
  const stop = () => {
    const player = audio.current;
    audio.current = null;
    if (player) { player.onended = null; player.onerror = null; player.ontimeupdate = null; player.pause(); player.removeAttribute('src'); player.load(); }
    setPlaying(false); setPosition(0);
  };
  useEffect(() => {
    const stopOther = () => stop();
    const stopWhenHidden = () => { if (document.hidden) stop(); };
    const bc = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('audio-studio-player');
    channel.current = bc;
    if (bc) bc.onmessage = stopOther;
    window.addEventListener('audio-studio-play', stopOther);
    window.addEventListener('pagehide', stopOther);
    document.addEventListener('visibilitychange', stopWhenHidden);
    return () => {
      window.removeEventListener('audio-studio-play', stopOther);
      window.removeEventListener('pagehide', stopOther);
      document.removeEventListener('visibilitychange', stopWhenHidden);
      if (bc) { bc.onmessage = null; bc.close(); }
      channel.current = null;
      const player = audio.current;
      audio.current = null;
      if (player) { player.onended = null; player.onerror = null; player.ontimeupdate = null; player.pause(); player.removeAttribute('src'); player.load(); }
    };
  }, []);
  const play = () => {
    if (playing) { stop(); return; }
    window.dispatchEvent(new Event('audio-studio-play'));
    channel.current?.postMessage({ type: 'play' });
    const player = new Audio();
    audio.current = player;
    player.preload = 'none'; player.loop = loop;
    player.ontimeupdate = () => { if (audio.current === player) setPosition(player.currentTime); };
    player.onended = () => { if (audio.current === player) stop(); };
    player.onerror = () => { if (audio.current === player) { stop(); setError(true); } };
    player.src = src;
    setError(false); setPlaying(true);
    void player.play().catch(() => { if (audio.current === player) { stop(); setError(true); } });
  };
  return <div className="embed-player">
    <button type="button" onClick={play} aria-label={`${playing ? 'Stop' : 'Play'} ${label}`}>{playing ? '■' : '▶'}</button>
    <span>{label} · {playing ? `${Math.floor(position)}s / ` : ''}{duration}</span>
    <button type="button" aria-pressed={loop} onClick={() => { const next = !loop; setLoop(next); if (audio.current) audio.current.loop = next; }}>Loop {loop ? 'on' : 'off'}</button>
    {error && <span role="status">Playback unavailable</span>}
  </div>;
}
