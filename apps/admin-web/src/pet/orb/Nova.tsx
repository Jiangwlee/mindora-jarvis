import { useEffect, useId, useState } from 'react';
import type { PetStatus } from '../status';
import './nova.css';

interface NovaProps {
  status: PetStatus;
  muted: boolean;
  asking?: boolean;
  readInput?: () => number;
}

// Five peaks, vertical flanks and a true semicircle below the equator.
const outline = 'M16 65 V22 Q16 17 20 20 L29 27 L37 15 Q39 12 41 15 L49 25 L58 11 Q60 8 62 11 L71 25 L79 15 Q81 12 83 15 L91 27 L100 20 Q104 17 104 22 V65 A44 44 0 0 1 16 65 Z';

export function novaHit(x: number, y: number, size: number): boolean {
  if (size <= 0) return false;
  const dx = 120 * x / size - 60;
  const dy = 120 * y / size - 65;
  return dy >= 0 ? Math.hypot(dx, dy) <= 48 : Math.abs(dx) <= 48 && dy >= -57;
}

// Input analyser reports RMS × 3. Use hysteresis so a room's noise floor
// doesn't flash the meter. Each tap travels outwards for ~200 ms.
const taper = [.58, 1, .78, .53, .32, .15];
const waveColors = ['#7c85ff', '#659eff', '#57cbff', '#68eddc', '#89d1ff', '#af99ff'];
export function nextWave(history: number[], level: number): number[] {
  const gate = history.length ? .018 : .036;
  const amplitude = Number.isFinite(level) && level > gate ? Math.min(1, Math.sqrt((level - .018) / .53)) : 0;
  if (!amplitude && !history.length) return history;
  const next = [amplitude, ...history.slice(0, taper.length - 1)];
  return next.some(Boolean) ? next : [];
}

export function NovaWave({ samples }: { samples: number[] }) {
  if (!samples.length) return null;
  return <g className="nova-wave" strokeLinecap="round" strokeWidth="4.4">
    {[-1, 1].map(side => <g key={side} transform={`translate(60 62) scale(${side} 1)`}>
      {taper.map((weight, i) => {
        const volume = (samples[i] ?? 0) * .66 + (samples[i + 1] ?? 0) * .17 + (samples[i - 1] ?? 0) * .17;
        const height = 1 + weight * (3 + volume * 24);
        return <path key={i} stroke={waveColors[i]}
          d={`M${53 + i * 7} ${-height}v${2 * height}`} opacity={.68 + weight * .32}/>;
      })}
    </g>)}
  </g>;
}

function InputWave({ read }: { read: () => number }) {
  const [samples, setSamples] = useState<number[]>([]);
  useEffect(() => {
    const timer = window.setInterval(() => {
      const level = read();
      setSamples(previous => nextWave(previous, level));
    }, 40);
    return () => window.clearInterval(timer);
  }, [read]);
  return <NovaWave samples={samples}/>;
}

export function Nova({ status, muted, asking, readInput }: NovaProps) {
  const id = useId().replace(/:/g, '');
  const paint = (key: string) => `url(#${id}-${key})`;
  const mood = asking ? 'asking' : status;
  const working = mood === 'tool';
  const thinking = mood === 'thinking' || mood === 'connecting';
  const listening = !muted && status !== 'idle' && status !== 'connecting' && status !== 'error';
  return <svg className="nova" viewBox="0 0 120 120" data-state={mood} aria-hidden="true">
    <defs>
      <radialGradient id={`${id}-skin`} cx="35%" cy="24%" r="82%">
        <stop stopColor="#b0beff"/><stop offset=".38" stopColor="#8991ff"/><stop offset=".75" stopColor="#6866fc"/><stop offset="1" stopColor="#4c3ace"/>
      </radialGradient>
      <linearGradient id={`${id}-rim`} x2=".35" y2="1"><stop stopColor="#e0edff"/><stop offset=".46" stopColor="#9492ff"/><stop offset="1" stopColor="#ab8bff"/></linearGradient>
      <linearGradient id={`${id}-trail`} x2="1" y2="0"><stop stopColor="#80d9ff"/><stop offset=".52" stopColor="#b9fff9"/><stop offset="1" stopColor="#a694ff"/></linearGradient>
    </defs>
    {working && <path transform="rotate(-10 60 92)" d="M3 92 A57 15 0 0 1 117 92" fill="none" stroke="#8f90ff" strokeWidth="3" opacity=".75"/>}
    <g className="nova-float">
      <path d={outline} fill={paint('skin')} stroke={paint('rim')} strokeWidth="2" strokeLinejoin="round"/>
      <path d="M23 68 A39 39 0 0 0 60 104 Q27 95 23 68" fill="#c2b8ff" opacity=".55"/>
      <path d="M24 49V36" fill="none" stroke="#edfaff" opacity=".45" strokeWidth="3.5" strokeLinecap="round"/>
      <g className="nova-face" fill="#16163d" stroke="#16163d" strokeLinecap="round" strokeLinejoin="round">
        <g className="nova-eyes">
          {working ? <path d="M39 51 L49 57 L39 63 M81 51 L71 57 L81 63" strokeWidth="5.8" fill="none"/> :
            <><rect x="40" y="49" width="8" height="17" rx="4"/>
              <rect x="72" y={asking ? 44 : 49} width="8" height={asking ? 21 : 17} rx="4"/></>}
        </g>
        {asking ? <><path d="M69 37 Q76 32 82 37" fill="none" strokeWidth="3.8"/><circle cx="60" cy="74" r="5"/></> :
          mood === 'speaking' ? <ellipse className="nova-voice" cx="60" cy="75" rx="6" ry="7"/> :
          <path d={mood === 'error' ? 'M53 78 Q60 69 67 78' : thinking ? 'M56 73 H64' : 'M53 73 Q60 82 67 73'} strokeWidth="4.6" fill="none"/>}
      </g>
    </g>
    {thinking && <g className="nova-thought" fill="#cffaff">
      {[0, 1, 2].map(i => <circle key={i} cx={50 + 10 * i} cy="90" r="3" style={{ animationDelay: `${i * .14}s` }}/>)}
    </g>}
    {working && <g className="nova-orbit" fill="none" stroke={paint('trail')} strokeLinecap="round">
      <path d="M3 92 A57 15 0 0 0 117 92" strokeWidth="3.5"/>
      <path className="nova-comet" d="M3 92 A57 15 0 0 0 117 92" stroke="#fff" strokeWidth="6" strokeDasharray="10 116"/>
    </g>}
    {asking && <g className="nova-query">
      <path d="M99 34 L91 39 L93 28 A18 18 0 1 1 99 34Z" fill="#fff4c6" stroke="#fffdf1" strokeWidth="2"/>
      <path d="M102 13 C102 5 116 6 115 14 C115 19 108 18 108 23" stroke="#493784" strokeLinecap="round" fill="none" strokeWidth="4.5"/>
      <circle cx="108" cy="29" r="2.6" fill="#493784"/>
    </g>}
    {listening && readInput && <InputWave read={readInput}/>}
  </svg>;
}
