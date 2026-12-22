/** The line icons of the site, as the inside of a 24 x 24 svg. In a page's html, {icon:folder} puts one in place. */
export const ICONS = {
  convert: '<path d="M4 8h15l-4-4M20 16H5l4 4"/>',
  compress: '<path d="M12 2v7M8.5 6l3.5 3.500L15.5 6M12 22v-7M8.5 18l3.5-3.5 3.5 3.500M3 12h18"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M4 17l5-5 4 4 3-3 4 4"/><circle cx="15.5" cy="8.7" r=".8"/>',
  speech: '<path d="M4 9v6h4l5 4V5L8 9z"/><path d="M17 9c1.3 2 1.3 4 0 6M20 6c2.5 4 2.5 8 0 12"/>',
  sum: '<path d="M4 5h16M4 10h16M4 15h9M4 20h5"/>',
  ocr: '<path d="M3 8V4h4M17 4h4v4M21 16v4h-4M7 20H3v-4M8 9h8M12 9v7"/>',
  pdf: '<path d="M5 3h9l5 5v13H5z"/><path d="M9 16c2-5 3-4 3-2s2 1 3 0"/>',
  video: '<rect x="3" y="5" width="18" height="14" rx="3"/><path d="M10 9l5 3-5 3z"/>',
  theme: '<circle cx="12" cy="12" r="8.5"/><path d="M12 3.500v17a8.5 8.5 0 0 0 0-17z" fill="currentColor"/>',
  gear: '<path d="M4 7h9M19 7h1M4 17h1M11 17h9"/><circle cx="16" cy="7" r="2.5"/><circle cx="8" cy="17" r="2.5"/>',
  plus: '<path d="M12 4v16M4 12h16"/>',
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.5 15.500L21 21"/>',
  undo: '<path d="M8 4L3.5 8.5 8 13M4 8.500h10a5.5 5.5 0 0 1 0 11H8"/>',
  redo: '<path d="M16 4l4.5 4.500L16 13M20 8.500H10a5.5 5.5 0 0 0 0 11h6"/>',
  cut: '<path d="M12 4a4 4 0 0 0-2 7.500C6 12.5 4 15 4 20h16c0-5-2-7.5-6-8.500A4 4 0 0 0 12 4z"/>',
  resize: '<path d="M14 4h6v6M20 4l-7 7M10 20H4v-6M4 20l7-7"/>',
  crop: '<path d="M7 2v15h15M2 7h15v15"/>',
  adjust: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.3 1.300M17.7 17.700L19 19M19 5l-1.3 1.300M6.3 17.700L5 19"/>',
  erase: '<path d="M9 20l-5.5-5.500L14 4l6.5 6.500L11 20zM8.5 9.500l6.5 6.500M9 20h11"/>',
  fill: '<path d="M12 3c4 5 6.5 8 6.5 11.500a6.5 6.5 0 0 1-13 0C5.5 11 8 8 12 3z"/>',
  select: '<path d="M6 3l13 9-6 1.500L9.5 20z"/>',
  text: '<path d="M5 7V4h14v3M12 4v16M9 20h6"/>',
  draw: '<path d="M4 20l1.5-5.500L16 4l4 4L9.5 18.500z"/>',
  mark: '<path d="M8 13l7-9 5 4-7 9H9zM9 17l-3 3H3M13 21h8"/>',
  sign: '<path d="M3 16c4 0 7-12 9-12s-4 13-1 13 3-5 5-5-1 5 5 4M3 21h18"/>',
  redact: '<rect x="3" y="8" width="18" height="8" rx="1" fill="currentColor"/>',
  shapes: '<rect x="3" y="3" width="11" height="11" rx="1"/><circle cx="15.5" cy="15.5" r="5.5"/>',
  comment: '<path d="M4 4h16v12h-9l-5 4v-4H4z"/>',
  split: '<path d="M12 2v20M8 7H3v10h5M16 7h5v10h-5"/>',
  bin: '<path d="M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15"/>',
  play: '<path d="M7 4l13 8-13 8z" fill="currentColor"/>',
  prev: '<path d="M19 5l-9 7 9 7zM6 5v14"/>',
  next: '<path d="M5 5l9 7-9 7zM18 5v14"/>',
  full: '<path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/>',
  fx: '<path d="M4 20L15 9M17 2v5M14.5 4.500h5M20 11v3M18.5 12.500h3M9 3v3M7.5 4.500h3"/>',
  moves: '<path d="M3 5h8v14H3zM13 5l8 7-8 7z"/>',
  colour: '<circle cx="9" cy="9" r="6"/><circle cx="15" cy="15" r="6"/>',
  music: '<circle cx="7" cy="18" r="3"/><circle cx="17" cy="16" r="3"/><path d="M10 18V6l10-2v12"/>',
  folder: '<path d="M3 5h7l2 3h9v12H3z"/>',
  chev: '<path d="M6 9l6 6 6-6"/>',
  all: '<circle cx="6.5" cy="6.5" r="3"/><circle cx="17.5" cy="6.5" r="3"/><circle cx="6.5" cy="17.5" r="3"/><circle cx="17.5" cy="17.5" r="3"/>',
  x: '<path d="M5 5l14 14M19 5L5 19"/>',
  back: '<path d="M20 12H4M10 5.500L3.5 12l6.5 6.5"/>',
  fwd: '<path d="M9 5l7 7-7 7"/>',
  shield: '<path d="M12 3l8 3v6c0 4.5-3.2 7.7-8 9.500C7.2 19.7 4 16.5 4 12V6z"/>',
  chip: '<rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9.5 2.500V6M14.5 2.500V6M9.5 18v3.500M14.5 18v3.500M2.5 9.500H6M2.5 14.500H6M18 9.500h3.500M18 14.500h3.5"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="1.5" fill="currentColor"/>',
  minus: '<path d="M4 12h16"/>',
  grid: '<rect x="4" y="4" width="6" height="6" rx="1.5"/><rect x="14" y="4" width="6" height="6" rx="1.5"/><rect x="4" y="14" width="6" height="6" rx="1.5"/><rect x="14" y="14" width="6" height="6" rx="1.5"/>',
};

export type Icon = keyof typeof ICONS;

const svg = (inside: string, className: string) => `<svg class="${className}" viewBox="0 0 24 24" aria-hidden="true">${inside}</svg>`;

export const icon = (name: Icon, className = "i") => svg(ICONS[name], className);

/** The same function for a page with icons of its own, see src/pages/<page>/icons.ts */
export const iconsWith = <T extends Record<string, string>>(own: T) =>
  (name: Icon | keyof T, className = "i") => svg(own[name] ?? ICONS[name as Icon], className);
