/** Glossy fish icon (golden by default, teal for the rare fish). */
export function FishIcon({ teal = false, size = 26 }: { teal?: boolean; size?: number }) {
  const id = teal ? 'fishT' : 'fishG';
  const [a, b, c] = teal ? ['#e0fffb', '#4ff0dc', '#1f9d8f'] : ['#fff3d4', '#ffc56b', '#d98a22'];
  return (
    <svg className="fish-icon" viewBox="0 0 32 20" width={size} height={(size * 20) / 32} aria-hidden>
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor={a} />
          <stop offset="0.45" stopColor={b} />
          <stop offset="1" stopColor={c} />
        </linearGradient>
      </defs>
      <path d="M22 10 L31 3.5 Q29.5 10 31 16.5 Z" fill={`url(#${id})`} />
      <path d="M2 10 C4 3.5 11 1.5 16 2.5 C20 3.3 23 6.5 24 10 C23 13.5 20 16.7 16 17.5 C11 18.5 4 16.5 2 10 Z" fill={`url(#${id})`} />
      <path d="M13 3.2 Q16 1 19 3.6" stroke={c} strokeWidth="1.3" fill="none" strokeLinecap="round" />
      <ellipse cx="11" cy="6.2" rx="5" ry="1.6" fill="#fff" opacity="0.55" />
      <circle cx="7" cy="9" r="1.9" fill="#0b1f2e" />
      <circle cx="6.4" cy="8.4" r="0.6" fill="#fff" />
    </svg>
  );
}
