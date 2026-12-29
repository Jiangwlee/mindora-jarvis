import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Nova, NovaWave, nextWave, novaHit } from '../src/pet/orb/Nova';

describe('Nova', () => {
  it('keeps the crest clickable without intercepting clicks on the side waves', () => {
    for (const size of [48, 67, 120, 240]) {
      expect(novaHit(size * .16, size * .18, size)).toBe(true);
      expect(novaHit(size / 2, size * .91, size)).toBe(true);
      expect(novaHit(size * .16, size * .91, size)).toBe(false);
      expect(novaHit(size * -.1, size / 2, size)).toBe(false);
    }
  });
  it('hides at silence, follows measured volume, then releases the tail', () => {
    let samples: number[] = [];
    for (const value of [0, .01, .03, NaN]) expect(nextWave(samples, value)).toBe(samples);
    expect(renderToStaticMarkup(<NovaWave samples={samples}/>)).toBe('');
    samples = nextWave(samples, .08);
    samples = nextWave(samples, .45);
    expect(samples[0]).toBeGreaterThan(samples[1]!);
    const wave = renderToStaticMarkup(<NovaWave samples={samples}/>);
    expect(wave.match(/<path /g)).toHaveLength(12);
    expect(wave).not.toContain('animation');
    for (let i = 0; i < 6; i++) samples = nextWave(samples, 0);
    expect(samples).toEqual([]);
  });
  it('shows the question expression instead of running effects while awaiting a reply', () => {
    const running = renderToStaticMarkup(<Nova status="tool" muted={false}/>);
    const ask = renderToStaticMarkup(<Nova status="tool" asking muted={false}/>);
    expect(running).toContain('nova-comet');
    expect(ask).not.toContain('nova-comet');
    expect(ask).toContain('nova-query');
    expect(ask).not.toContain('nova-star');
    expect(renderToStaticMarkup(<Nova status="listening" muted={false}/>)).not.toContain('nova-wave');
  });
});
