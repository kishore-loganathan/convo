// Logic used by both the browser and the server.

// Raise this whenever the page and server change together, so open tabs know to reload.
export const APP_VERSION = 4;

// 12 characters for rooms with an owner; 8 for older rooms without one.
export const ROOM_CODE = /^(?:[a-z0-9]{12}|[a-z0-9]{8})$/;
export const OWNED_CODE_LENGTH = 12;
// No 0/o/1/l/i, so a code can be read aloud without confusion.
const CODE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

export function newRoomCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
}

/**
 * An owned room's code is made from a hash of the owner's secret key, so the
 * server can recognise the owner without storing anything.
 */
export function codeFromHash(bytes) {
  return Array.from(bytes.slice(0, OWNED_CODE_LENGTH), (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
}

const YT_ID = /^[A-Za-z0-9_-]{11}$/;
const AUDIO_EXT = /\.(mp3|m4a|aac|ogg|oga|opus|wav|flac)$/i;

export function youtubeId(url) {
  const host = url.hostname.replace(/^(www|m|music)\./, '');
  let id = null;
  if (host === 'youtu.be') {
    id = url.pathname.split('/')[1];
  } else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    if (url.pathname === '/watch') id = url.searchParams.get('v');
    else id = url.pathname.match(/^\/(?:embed|shorts|live)\/([^/]+)/)?.[1];
  }
  return id && YT_ID.test(id) ? id : null;
}

/** Turns a pasted link into a playable item, or null if it is not an http(s) link. */
export function parseLink(text) {
  let url;
  try {
    url = new URL(String(text).trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;

  const id = youtubeId(url);
  if (id) return { kind: 'youtube', src: id, title: 'YouTube video' };

  let name = url.pathname.split('/').filter(Boolean).pop() || url.hostname;
  try {
    name = decodeURIComponent(name);
  } catch {
    /* keep the raw name */
  }
  return { kind: AUDIO_EXT.test(url.pathname) ? 'audio' : 'video', src: url.href, title: name };
}

/** Where playback should be at `now` (server time, ms). */
export function expectedPosition(state, now) {
  if (!state.playing) return state.position;
  return state.position + Math.max(0, now - state.updatedAt) / 1000;
}

export function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const s = Math.floor(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}
