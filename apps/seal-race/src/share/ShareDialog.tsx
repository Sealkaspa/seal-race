/**
 * The Share preview: the card as the server drew it, Post on X, Download image and Copy link. One overlay for the race
 * card (Results) and the outfit card (Shop). Keys go to the dialog while it is open (Enter on the results would
 * otherwise go back to the lobby); Escape closes it; a race starting closes it.
 */
import { useEffect, useRef, useState } from 'react';
import { useUi } from '../store';
import { cardImage, closeShare, shareLink, useShare, xIntent } from './store';
import './share.css';

/** The server answers 503 while it is busy drawing; the picture is asked again this many times. */
const RETRIES = 4;

export function ShareDialog() {
  const open = useShare((s) => s.open);
  const screen = useUi((s) => s.screen);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [copied, setCopied] = useState(false);
  const [saving, setSaving] = useState(false);
  const panel = useRef<HTMLDivElement>(null);

  useEffect(() => { setLoaded(false); setFailed(false); setAttempt(0); setCopied(false); }, [open?.code, open?.kind]);
  // a race starting takes the screen back
  useEffect(() => { if (open && screen === 'race') closeShare(); }, [open, screen]);
  useEffect(() => {
    if (!open) return;
    panel.current?.querySelector<HTMLElement>('.share-x')?.focus();
    // first, before the game's own keys (window, bubble): Escape closes, nothing else reaches the game
    const onKey = (e: KeyboardEvent) => {
      if (e.code === 'Escape') { e.preventDefault(); closeShare(); }
      if (e.code !== 'Tab') e.stopImmediatePropagation();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open]);
  if (!open) return null;

  const link = shareLink(open.kind, open.code);
  const src = `${cardImage(open.kind, open.code)}${attempt > 0 ? `?try=${attempt}` : ''}`;
  const name = `seal-race-${open.kind === 'race' ? 'race' : 'fit'}-${open.code}.png`;

  const download = async () => {
    setSaving(true);
    try {
      const r = await fetch(cardImage(open.kind, open.code), { credentials: 'omit' });
      if (!r.ok) throw new Error(String(r.status));
      const url = URL.createObjectURL(await r.blob());
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link);
    } catch {
      // no clipboard permission: select the link so Cmd/Ctrl+C works
      const input = panel.current?.querySelector<HTMLInputElement>('.share-link input');
      input?.select();
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className="share-backdrop" role="presentation" onPointerDown={(e) => { if (e.target === e.currentTarget) closeShare(); }}>
      <div ref={panel} className="share-panel glass" role="dialog" aria-modal="true" aria-label={open.kind === 'race' ? 'Share your race' : 'Share your fit'}>
        <div className="share-head">
          <div>
            <div className="eyebrow">Kasseal · Seal Race</div>
            <h2>{open.kind === 'race' ? 'Share your race' : 'Share your fit'}</h2>
          </div>
          <button type="button" className="share-close" aria-label="Close" onClick={closeShare}>×</button>
        </div>
        <div className={`share-card ${loaded ? 'in' : ''}`}>
          {!loaded && !failed && <div className="share-shimmer" aria-hidden />}
          {failed ? (
            <div className="share-fail">The card could not be drawn right now. Try again in a moment.</div>
          ) : (
            <img
              key={src}
              src={src}
              alt={open.kind === 'race' ? 'Your race card' : 'Your outfit card'}
              width={1200}
              height={630}
              onLoad={() => setLoaded(true)}
              onError={() => {
                if (attempt < RETRIES) setTimeout(() => setAttempt((n) => n + 1), 900 * (attempt + 1));
                else setFailed(true);
              }}
            />
          )}
        </div>
        <div className="share-actions">
          <a className="btn primary share-x" href={xIntent(open.text, link)} target="_blank" rel="noopener noreferrer">
            <svg viewBox="0 0 24 24" aria-hidden width="18" height="18"><path fill="currentColor" d="M17.75 3h3.07l-6.7 7.66L22 21h-6.17l-4.83-6.32L5.47 21H2.4l7.17-8.2L2 3h6.33l4.37 5.77L17.75 3Zm-1.08 16.17h1.7L7.4 4.74H5.58l11.09 14.43Z" /></svg>
            Post on X
          </a>
          <button type="button" className="btn" onClick={() => void download()} disabled={saving}>{saving ? 'Saving…' : 'Download image'}</button>
          <button type="button" className="btn" onClick={() => void copy()}>{copied ? 'Link copied' : 'Copy link'}</button>
        </div>
        <label className="share-link">
          <span>Link</span>
          <input readOnly value={link} onFocus={(e) => e.currentTarget.select()} />
        </label>
      </div>
    </div>
  );
}
