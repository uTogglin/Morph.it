// ── Icons ─────────────────────────────────────────────────────────────────────
// The editor's icons, drawn on a 24 × 24 grid. Strokes and fills use the text color.

const S = {
  // Rail
  import: '<path d="M3 19V5h6l2 2.5h10V19Z"/><path d="M12 10.5v6M9 13.5h6"/>',
  filters: '<path d="M4 20 14 10"/><path d="m15.5 3.5.9 3.1 3.1.9-3.1.9-.9 3.1-.9-3.1-3.1-.9 3.1-.9ZM6 5v3M4.5 6.5h3M19 14.5v3M17.5 16h3"/>',
  transitions: '<rect x="4" y="4" width="16" height="16" rx="1"/><path d="M12 4v4.5l2.5 3.5-2.5 3.5V20"/>',
  titles: '<path d="M3 8V5.5h11V8M8.5 5.5V18.5M14 13v-2h7.5v2M17.7 11v7.5"/>',
  stickers: '<path d="M20.5 12A8.5 8.5 0 1 1 12 3.5c0 5 3.5 8.5 8.5 8.5Z"/><path d="M12 3.5 20.5 12"/>',
  tools: '<path d="m4 4 4 1.5L9 9l10.5 10.5M9 9 5.5 8 4 4M20 5.5 16.5 9 15 7.5 18.5 4a4 4 0 0 0-5.3 5L4.5 17.7a1.6 1.6 0 0 0 2.3 2.3l8.7-8.7A4 4 0 0 0 20 5.5Z"/>',
  back: '<path d="m14.5 5-7 7 7 7"/>',
  menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
  // Toolbar
  undo: '<path d="M4 9.5h10.5a5 5 0 0 1 0 10H12M4 9.5l5-5M4 9.5l5 5"/>',
  redo: '<path d="M20 9.5H9.5a5 5 0 0 0 0 10H12M20 9.5l-5-5M20 9.5l-5 5"/>',
  trash: '<path d="M4.5 7h15M9 7V4.5h6V7M6.5 7v13h11V7M10 11v5.5M14 11v5.5"/>',
  cut: '<circle cx="7" cy="18" r="2.5"/><circle cx="17" cy="18" r="2.5"/><path d="M8.3 15.8 16.5 3.5M15.7 15.8 7.5 3.5"/>',
  rotate: '<path d="M19 13.5a7.5 7.5 0 1 1-2.5-6.8L19.5 9M19.5 4v5h-5"/>',
  crop: '<path d="M7 2.5V17h14.5M2.5 7H17v14.5"/>',
  color: '<circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 0 1 0 16Z" fill="currentColor"/>',
  properties: '<path d="M3 6h18M3 12h18M3 18h18"/><path d="M8 4v4M16 10v4M10 16v4" stroke-width="2.5"/>',
  wizard: '<path d="M7.5 17H4V5h13v3.5"/><rect x="8" y="8.5" width="13" height="11.5"/><path d="M13 8.5v3l2.5 2.7-2.5 2.8v3"/>',
  marker: '<path d="M6 21V4h13l-3.5 5 3.5 5H6"/>',
  addTrack: '<path d="M3 6h14M3 11.5h14M3 17h8M18 13.5v7M14.5 17h7"/>',
  // Preview
  previous: '<path d="M6.5 5v14M18 5.5v13L9 12Z" fill="currentColor"/>',
  play: '<path d="M7 4.5v15L19.5 12Z" fill="currentColor"/>',
  pause: '<path d="M7.5 5v14M16.5 5v14" stroke-width="3.5" stroke-linecap="butt"/>',
  next: '<path d="M17.5 5v14M6 5.5v13L15 12Z" fill="currentColor"/>',
  chevron: '<path d="m7 9.5 5 5 5-5"/>',
  volume: '<path d="M3 9.5v5h4l5.5 4.5V5L7 9.5ZM16 9a4.5 4.5 0 0 1 0 6M18.5 6a8.5 8.5 0 0 1 0 12"/>',
  volumeOff: '<path d="M3 9.5v5h4l5.5 4.5V5L7 9.5ZM16 9.5l5 5M21 9.5l-5 5"/>',
  expand: '<path d="M14.5 4H20v5.5M20 4l-6 6M9.5 20H4v-5.5M4 20l6-6M4 9.5V4h5.5M4 4l6 6M20 14.5V20h-5.5M20 20l-6-6"/>',
  popOut: '<path d="M10.5 5H4v15h15v-6.5M14 3.5h6.5V10M20.5 3.5 11 13"/>',
  // Track headers
  eye: '<path d="M2 12c4.5-7.5 15.5-7.5 20 0-4.5 7.5-15.5 7.5-20 0Z"/><circle cx="12" cy="12" r="3"/>',
  eyeOff: '<path d="M2 12c4.5-7.5 15.5-7.5 20 0-4.5 7.5-15.5 7.5-20 0ZM4 20 20 4"/>',
  sound: '<path d="M3 9.5v5h4l5.5 4.5V5L7 9.5ZM16 9a4.5 4.5 0 0 1 0 6M18.5 6a8.5 8.5 0 0 1 0 12"/>',
  soundOff: '<path d="M3 9.5v5h4l5.5 4.5V5L7 9.5ZM16 9.5l5 5M21 9.5l-5 5"/>',
  link: '<path d="M10 7H7a5 5 0 0 0 0 10h3M14 7h3a5 5 0 0 1 0 10h-3M8.5 12h7"/>',
  linkOff: '<path d="M10 7H7a5 5 0 0 0 0 10h3M14 7h3a5 5 0 0 1 0 10h-3M5 20.5 19 3.5"/>',
  trackText: '<path d="M4.5 7.5V4.5h15v3M12 4.5V20M9.5 20h5"/>',
  trackVideo: '<path d="M6 3v18M18 3v18M6 12h12" /><path d="M3 4.5v2M3 9v2M3 13.5v2M3 18v2M21 4.5v2M21 9v2M21 13.5v2M21 18v2" stroke-width="3" stroke-linecap="butt"/>',
  trackAudio: '<path d="M9 18V5.5L20 3v12.5"/><ellipse cx="6.5" cy="18" rx="2.7" ry="2.3" fill="currentColor"/><ellipse cx="17.5" cy="15.5" rx="2.7" ry="2.3" fill="currentColor"/>',
  // Panels and bars
  grid: '<path d="M4 4h5v5H4ZM15 4h5v5h-5ZM4 15h5v5H4ZM15 15h5v5h-5Z" fill="currentColor" stroke="none"/>',
  hillsSmall: '<path d="m4 17 5-6 3 3.5 3-2.5 5 5Z" fill="currentColor" stroke="none"/>',
  hillsLarge: '<path d="m1 19 7.5-11 4.5 6 4-3.5L23 19Z" fill="currentColor" stroke="none"/>',
  bell: '<path d="M5 17.5h14c-1.5-1.5-2-3-2-7a5 5 0 0 0-10 0c0 4-.5 5.5-2 7ZM10 20.5h4M12 5.5v-2"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  picker: '<path d="m13 7 4 4M4 20l1-4 9.5-9.5 3 3L8 19ZM15 6l2-2a2 2 0 0 1 3 3l-2 2"/>',
  flipX: '<path d="M12 3v18M9 7v10H3ZM15 7v10h6Z"/>',
  flipY: '<path d="M3 12h18M7 9h10V3ZM7 15h10v6Z"/>',
  // Tools, for "All tools"
  animation: '<path d="M2 19C6 6 15 5 20.5 15M21 9.5V15h-5.5"/>',
  pan: '<path d="M3 8V4h4M17 4h4v4M21 16v4h-4M7 20H3v-4M12 8v8M8 12h8"/>',
  pip: '<rect x="3" y="4.5" width="18" height="15" rx="1"/><rect x="12" y="11.5" width="6.5" height="5.5" fill="currentColor"/>',
  conceal: '<rect x="3" y="4.5" width="18" height="15" rx="1"/><path d="M8 9h3v3H8ZM11 12h3v3h-3ZM14 9h2.5v3H14Z" fill="currentColor" stroke="none"/>',
  chroma: '<path d="M12 3.5c3.5 4.5 5.5 7 5.5 10.5a5.5 5.5 0 0 1-11 0C6.5 10.5 8.5 8 12 3.5Z"/><path d="M12 17a3 3 0 0 0 3-3"/>',
  slow: '<path d="M4 18a9 9 0 1 1 16 0"/><path d="m12 14-4-4"/><circle cx="12" cy="14.5" r="1.2" fill="currentColor"/>',
  scenes: '<rect x="3" y="6" width="18" height="12"/><path d="M9 3.5v17M15 3.5v17" stroke-dasharray="2.5 2"/>',
  mixer: '<path d="M6 4v16M12 4v16M18 4v16"/><path d="M3.5 14h5M9.5 8h5M15.5 16h5" stroke-width="2.5"/>',
};

export type IconName = keyof typeof S;

export function icon(name: IconName): string {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${S[name]}</svg>`;
}
