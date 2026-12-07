/** Kaspa coin icon (the teal coin with a gold rim and the white K), for the results and the race card. */
export function CoinIcon({ size = 18 }: { size?: number }) {
  return (
    <svg className="coin-icon" viewBox="0 0 20 20" width={size} height={size} aria-hidden>
      <defs>
        <linearGradient id="coinRim" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#fff3d4" />
          <stop offset="0.5" stopColor="#ffc56b" />
          <stop offset="1" stopColor="#c9821f" />
        </linearGradient>
        <linearGradient id="coinFace" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#9eeee2" />
          <stop offset="1" stopColor="#2a9d92" />
        </linearGradient>
      </defs>
      <circle cx="10" cy="10" r="9.2" fill="url(#coinRim)" />
      <circle cx="10" cy="10" r="7.2" fill="url(#coinFace)" />
      <path d="M7.4 5.6 V14.4 M7.4 10 L12.6 5.6 M8.9 8.8 L12.6 14.4" stroke="#fff" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" fill="none" />
      <ellipse cx="8" cy="5.2" rx="3.6" ry="1.1" fill="#fff" opacity="0.35" />
    </svg>
  );
}
