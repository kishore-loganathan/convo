// Room state and the message protocol. Knows nothing about sockets: each member
// is given a `send(message)` function, which keeps this file easy to test.

import { createHash, randomUUID } from 'node:crypto';
import { APP_VERSION, OWNED_CODE_LENGTH, ROOM_CODE, codeFromHash, expectedPosition, parseLink } from '../public/js/shared.js';
import { createChatHandlers, newChat } from './chat.js';

export const ROOM_SIZE = 2;
const MAX_QUEUE = 50;
const MAX_ROOMS = 5000;
const MAX_WAITING = 3;
const DECLINE_COOLDOWN_MS = 30 * 1000;
const EMPTY_ROOM_TTL_MS = 6 * 60 * 60 * 1000;
const REACTIONS = ['❤️', '😂', '😮', '😢', '🔥', '👏', '😘', '🍿'];

const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const seconds = (value) => (Number.isFinite(value) && value >= 0 ? Math.min(value, 1e6) : null);

/**
 * The client id is a secret that proves who may come back unasked, so the other
 * person is only ever shown a one-way fingerprint of it.
 */
export const publicId = (clientId) => createHash('sha256').update(clientId).digest('hex').slice(0, 16);

export const ownedCode = (ownerKey) => codeFromHash(createHash('sha256').update(ownerKey).digest());

/** Rebuilds an item from client input so nothing unchecked reaches the other person. */
function cleanItem(raw, addedBy) {
  if (!raw || typeof raw !== 'object') return null;
  let item;
  if (raw.kind === 'file') {
    const name = text(raw.src, 200);
    if (!name || !Number.isSafeInteger(raw.fileSize) || raw.fileSize <= 0) return null;
    item = {
      kind: 'file',
      src: name,
      title: name,
      fileSize: raw.fileSize,
      media: raw.media === 'audio' ? 'audio' : 'video',
    };
  } else if (raw.kind === 'youtube') {
    item = parseLink(`https://youtu.be/${text(raw.src, 20)}`);
    if (item?.kind !== 'youtube') return null;
  } else {
    if (typeof raw.src !== 'string' || raw.src.length > 2000) return null;
    item = parseLink(raw.src);
    if (!item) return null;
  }
  return { ...item, title: text(raw.title, 200) || item.title, id: randomUUID(), addedBy };
}

export function createHub({ now = Date.now, iceServers = [] } = {}) {
  const rooms = new Map();

  /** Forgets everything private, ready for a new first person. */
  function reset(room) {
    room.admitted = new Set(); // ids that may come back without asking again
    room.declined = new Map(); // id -> when they may ask again
    Object.assign(room, newChat());
    room.emptySince = null;
    const rev = (room.state?.rev ?? -1) + 1;
    room.state = { current: null, playing: false, position: 0, updatedAt: now(), queue: [], rev };
  }

  function getRoom(code) {
    let room = rooms.get(code);
    if (!room) {
      if (rooms.size >= MAX_ROOMS) sweep(0);
      if (rooms.size >= MAX_ROOMS) return null;
      room = { code, members: new Map(), waiting: new Map(), seq: 0 };
      reset(room);
      rooms.set(code, room);
    }
    return room;
  }

  const publicMember = (m) => ({ id: m.id, name: m.name, status: m.status });

  function broadcast(room, message, except) {
    for (const member of room.members.values()) {
      if (member !== except) member.send(message);
    }
  }

  function commit(room, by, action) {
    room.state.rev += 1;
    broadcast(room, { type: 'state', state: room.state, by, action, serverTime: now() });
  }

  function setPlayback(state, playing, position) {
    state.playing = playing;
    state.position = position;
    state.updatedAt = now();
  }

  function startItem(state, item) {
    state.current = item;
    setPlayback(state, Boolean(item), 0);
  }

  const isOwned = (room) => room.code.length === OWNED_CODE_LENGTH;
  /** In an owned room only the owner decides who comes in. */
  const canAnswer = (m) => !isOwned(m.room) || m.owner;
  const hostPresent = (room) => [...room.members.values()].some(canAnswer);
  /** Is there a seat for someone who is not the owner? The owner's is always kept free. */
  const hasSeat = (room) =>
    isOwned(room) ? ![...room.members.values()].some((m) => !m.owner) : room.members.size < ROOM_SIZE;

  const request = (m) => ({ type: 'join-request', id: m.id, name: m.name });
  const roomFull = { type: 'error', code: 'room-full', message: 'This room already has two people in it.' };

  /** Closes an older socket belonging to someone who has connected again. */
  function retire(old) {
    old?.send({ type: 'error', code: 'replaced', message: 'You joined from somewhere else.' });
    old?.close?.();
  }

  /** Puts someone in a seat, taking over their old socket if they had one. */
  function enter(member) {
    const { room, id, send } = member;
    const previous = room.members.get(id);
    member.pending = false;
    room.members.set(id, member);
    room.admitted.add(id);
    room.emptySince = null;
    // Same person reconnecting: retire the old socket.
    retire(previous);

    const peer = [...room.members.values()].find((m) => m !== member);
    send({
      type: 'joined',
      version: APP_VERSION,
      owner: member.owner,
      owned: isOwned(room),
      you: publicMember(member),
      peer: peer ? publicMember(peer) : null,
      state: room.state,
      chat: room.chat,
      pinned: room.pinned,
      receipts: room.receipts,
      serverTime: now(),
      iceServers,
    });
    broadcast(room, { type: 'peer-joined', peer: publicMember(member) }, member);

    // Anyone still waiting is either turned away (no seat left) or shown to the newcomer.
    for (const other of [...room.waiting.values()]) {
      if (!hasSeat(room)) dismiss(other, roomFull);
      else if (canAnswer(member)) send(request(other));
    }
  }

  /** Removes someone from the waiting list and tells them why. */
  function dismiss(waiter, reason) {
    const { room, id } = waiter;
    room.waiting.delete(id);
    broadcast(room, { type: 'join-cancelled', id });
    waiter.send(reason);
    waiter.close?.();
  }

  /**
   * The owner always walks in. In a room without an owner the first person does.
   * Everyone else waits to be accepted.
   * Returns the member handle, or null (after sending the reason) if the join is refused.
   */
  function join({ room: code, name, clientId, ownerKey }, send, close) {
    const refuse = (reason, message) => {
      send({ type: 'error', code: reason, message });
      return null;
    };
    if (typeof code !== 'string' || !ROOM_CODE.test(code)) {
      return refuse('bad-room', 'That room code is not valid.');
    }
    const secret = text(clientId, 64);
    if (!secret) return refuse('bad-client', 'Missing client id.');
    const key = text(ownerKey, 64);
    const owner = code.length === OWNED_CODE_LENGTH && key !== '' && ownedCode(key) === code;
    // The owner is the same person on every tab and device.
    const id = publicId(owner ? `owner:${key}` : secret);
    const room = getRoom(code);
    if (!room) return refuse('server-full', 'The server is full. Try again later.');

    const member = {
      id,
      owner,
      name: text(name, 30) || 'Guest',
      status: { mic: false, cam: false, screen: false, needsStream: false },
      send,
      close,
      room,
      pending: true,
      tokens: 60,
      refilledAt: now(),
    };

    if (!owner && !room.members.has(id)) {
      if (!hasSeat(room)) return refuse(roomFull.code, roomFull.message);
      if (!room.admitted.has(id)) {
        if (isOwned(room) || room.members.size > 0) return knock(member, refuse);
        // A stranger finding the room empty starts afresh and sees nothing from before.
        reset(room);
      }
    }
    const earlier = room.waiting.get(id);
    if (earlier) {
      room.waiting.delete(id);
      broadcast(room, { type: 'join-cancelled', id });
      retire(earlier);
    }
    enter(member);
    return member;
  }

  function knock(member, refuse) {
    const { room, id } = member;
    if (room.declined.get(id) > now()) {
      return refuse('declined', 'Your request was declined. Wait a little before asking again.');
    }
    const earlier = room.waiting.get(id);
    if (!earlier && room.waiting.size >= MAX_WAITING) {
      return refuse('busy', 'Too many people are waiting to join this room.');
    }
    room.waiting.set(id, member);
    retire(earlier);
    member.send({ type: 'waiting', answerable: hostPresent(room) });
    for (const host of room.members.values()) if (canAnswer(host)) host.send(request(member));
    return member;
  }

  function leave(member) {
    const { room } = member;
    if (member.pending) {
      if (room.waiting.get(member.id) !== member) return;
      room.waiting.delete(member.id);
      broadcast(room, { type: 'join-cancelled', id: member.id });
      return;
    }
    if (room.members.get(member.id) !== member) return; // already replaced
    room.members.delete(member.id);
    broadcast(room, { type: 'peer-left', id: member.id });
    if (room.members.size === 0) {
      room.emptySince = now();
      // Nobody is watching, so don't let the clock run on.
      if (room.state.playing) {
        setPlayback(room.state, false, expectedPosition(room.state, now()));
        room.state.rev += 1;
      }
    }
    if (!hostPresent(room)) {
      for (const waiter of room.waiting.values()) {
        waiter.send({ type: 'waiting', answerable: false });
      }
    }
  }

  function allow(member, cost) {
    const t = now();
    member.tokens = Math.min(60, member.tokens + ((t - member.refilledAt) / 1000) * 30);
    member.refilledAt = t;
    if (member.tokens < cost) return false;
    member.tokens -= cost;
    return true;
  }

  const handlers = {
    signal(member, { data }) {
      broadcast(member.room, { type: 'signal', data }, member);
    },
    status(member, { status }) {
      member.status = {
        mic: status?.mic === true,
        cam: status?.cam === true,
        screen: status?.screen === true,
        needsStream: status?.needsStream === true,
        version: Number.isSafeInteger(status?.version) ? status.version : 0,
      };
      broadcast(member.room, { type: 'status', status: member.status }, member);
    },
    load(member, { item }) {
      const clean = cleanItem(item, member.name);
      if (!clean) return;
      startItem(member.room.state, clean);
      commit(member.room, member.name, 'load');
    },
    'queue-add'(member, { item }) {
      const { state } = member.room;
      const clean = cleanItem(item, member.name);
      if (!clean || state.queue.length >= MAX_QUEUE) return;
      if (state.current) state.queue.push(clean);
      else startItem(state, clean);
      commit(member.room, member.name, 'queue-add');
    },
    'queue-remove'(member, { id }) {
      const { state } = member.room;
      const index = state.queue.findIndex((i) => i.id === id);
      if (index < 0) return;
      state.queue.splice(index, 1);
      commit(member.room, member.name, 'queue-remove');
    },
    'queue-play'(member, { id }) {
      const { state } = member.room;
      const index = state.queue.findIndex((i) => i.id === id);
      if (index < 0) return;
      startItem(state, state.queue.splice(index, 1)[0]);
      commit(member.room, member.name, 'load');
    },
    next(member, { itemId }) {
      const { state } = member.room;
      // itemId guards against both people pressing "next" at the same moment.
      if (!state.current || state.current.id !== itemId) return;
      startItem(state, state.queue.shift() || null);
      commit(member.room, member.name, 'next');
    },
    ended(member, { itemId, position }) {
      const { state } = member.room;
      if (!state.current || state.current.id !== itemId || !state.playing) return;
      if (state.queue.length) startItem(state, state.queue.shift());
      else setPlayback(state, false, seconds(position) ?? expectedPosition(state, now()));
      commit(member.room, member.name, 'ended');
    },
    duration(member, { itemId, duration, soundOnly }) {
      const item = member.room.state.current;
      const value = seconds(duration);
      if (item?.id !== itemId || item.kind !== 'file' || item.duration || !value) return;
      item.duration = value;
      if (soundOnly === true) item.media = 'audio';
      commit(member.room, member.name, 'duration');
    },
    play: playback('play', () => true),
    pause: playback('pause', () => false),
    seek: playback('seek', (state) => state.playing),
    title(member, { itemId, title }) {
      const { state } = member.room;
      const item = [state.current, ...state.queue].find((i) => i?.id === itemId);
      const clean = text(title, 200);
      if (!item || item.kind !== 'youtube' || !clean || item.title === clean) return;
      item.title = clean;
      commit(member.room, member.name, 'title');
    },
    ...createChatHandlers({ now, rooms, broadcast }),
    reaction(member, { emoji }) {
      if (REACTIONS.includes(emoji)) broadcast(member.room, { type: 'reaction', emoji });
    },
    answer(member, { id, accept }) {
      const { room } = member;
      const waiter = room.waiting.get(id);
      if (!waiter || !canAnswer(member)) return;
      if (accept !== true) {
        room.declined.set(id, now() + DECLINE_COOLDOWN_MS);
        dismiss(waiter, { type: 'error', code: 'declined', message: 'Your request to join was declined.' });
      } else if (hasSeat(room)) {
        room.waiting.delete(id);
        broadcast(room, { type: 'join-cancelled', id });
        enter(waiter);
      }
    },
    // Leaving on purpose gives up the right to come back without asking. The seat is
    // freed now, because a proxy can be slow to report that the socket closed.
    leave(member) {
      member.room.admitted.delete(member.id);
      leave(member);
      member.close?.();
    },
    ping(member, { t }) {
      member.send({ type: 'pong', t, serverTime: now() });
    },
  };

  function playback(action, playingAfter) {
    return (member, { itemId, position }) => {
      const { state } = member.room;
      const at = seconds(position);
      if (!state.current || state.current.id !== itemId || at === null) return;
      setPlayback(state, playingAfter(state), at);
      commit(member.room, member.name, action);
    };
  }

  function handle(member, message) {
    if (member.room.members.get(member.id) !== member) return;
    if (!message || !Object.hasOwn(handlers, message.type)) return;
    // Calls, clock pings and read receipts can't be starved by chat spam.
    const free = ['signal', 'ping', 'receipt'].includes(message.type);
    // Attachments are heavy, so they use up more of the allowance.
    if (!free && !allow(member, message.attachment ? 15 : 1)) return;
    handlers[message.type](member, message);
  }

  function sweep(ttl = EMPTY_ROOM_TTL_MS) {
    for (const [code, room] of rooms) {
      const idle = room.emptySince !== null && room.waiting.size === 0;
      if (idle && now() - room.emptySince >= ttl) rooms.delete(code);
    }
  }

  return { join, leave, handle, sweep, rooms };
}
