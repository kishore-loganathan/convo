// Vercel build step: points the static site at the room server named in SERVER_URL.
import { writeFileSync } from 'node:fs';

const raw = process.env.SERVER_URL?.trim();
let value = null; // not configured yet
if (raw) {
  const url = new URL(raw);
  if (url.protocol !== 'https:') throw new Error('SERVER_URL must start with https://');
  value = url.origin;
}
writeFileSync(
  new URL('../public/js/config.js', import.meta.url),
  `export const SERVER_URL = ${JSON.stringify(value)};\n`,
);
console.log(value ? `Room server: ${value}` : 'SERVER_URL is not set: rooms are disabled.');
