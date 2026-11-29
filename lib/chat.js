// The room's chat: messages, replies, reactions, edits, deletes, pins and read receipts.

import { randomUUID } from 'node:crypto';

const MAX_MESSAGES = 200;
const MAX_TEXT = 4000;
const MAX_ATTACHMENT = 400_000; // characters of a data URL
const ROOM_ATTACHMENTS = 6_000_000;
const SERVER_ATTACHMENTS = 120_000_000; // keeps a small server within memory
const EDIT_WINDOW_MS = 15 * 60 * 1000;
const DATA_URL = {
  image: /^data:image\/(?:jpeg|png|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/,
  audio: /^data:audio\/(?:webm|ogg|mp4)(?:;codecs=[\w.,-]+)?;base64,[A-Za-z0-9+/]+={0,2}$/,
};
const EMOJI = /^(?=.*\p{Extended_Pictographic})[\p{Extended_Pictographic}\p{Emoji_Component}‍️]{1,16}$/u;

const cleanText = (value) => (typeof value === 'string' ? value.trim().slice(0, MAX_TEXT) : '');

function cleanAttachment(raw) {
  if (!raw || !Object.hasOwn(DATA_URL, raw.type)) return null;
  const { type, data, duration } = raw;
  if (typeof data !== 'string' || data.length > MAX_ATTACHMENT || !DATA_URL[type].test(data)) return null;
  if (type === 'image') return { type, data };
  return { type, data, duration: Number.isFinite(duration) ? Math.min(Math.max(duration, 0), 600) : 0 };
}

/** The short quote shown above a reply. */
function quote(message) {
  const label = { image: '📷 Photo', audio: '🎤 Voice message' }[message.attachment?.type];
  return {
    id: message.id,
    from: message.from,
    name: message.name,
    text: message.deleted ? 'This message was deleted' : message.text.slice(0, 120) || label || '',
  };
}

export function newChat() {
  return { chat: [], pinned: null, receipts: {} };
}

const size = (room) => room.chat.reduce((sum, m) => sum + (m.attachment?.data?.length || 0), 0);

export function createChatHandlers({ now, rooms, broadcast }) {
  const find = (room, id) => room.chat.find((m) => m.id === id);
  const update = (room, message, changes) => {
    Object.assign(message, changes);
    broadcast(room, { type: 'chat-update', id: message.id, changes });
  };
  const pin = (room, id, by) => {
    room.pinned = id;
    broadcast(room, { type: 'pinned', id, by });
  };

  /** Drops the oldest photos and voice notes until the limits are met. */
  function makeSpace(room, incoming) {
    let others = 0;
    for (const other of rooms.values()) if (other !== room) others += size(other);
    let mine = size(room);
    for (const message of room.chat) {
      if (mine + incoming <= ROOM_ATTACHMENTS && others + mine + incoming <= SERVER_ATTACHMENTS) break;
      if (!message.attachment?.data) continue;
      mine -= message.attachment.data.length;
      update(room, message, { attachment: { type: message.attachment.type, expired: true } });
    }
    return others + mine + incoming <= SERVER_ATTACHMENTS;
  }

  return {
    chat(member, { text, replyTo, attachment }) {
      const { room } = member;
      const file = cleanAttachment(attachment);
      const body = cleanText(text);
      if (attachment && !file) {
        member.send({ type: 'notice', message: 'That attachment is too large or not supported.' });
        return;
      }
      if (!body && !file) return;
      if (file && !makeSpace(room, file.data.length)) {
        member.send({ type: 'notice', message: 'The server is out of space for attachments. Try again later.' });
        return;
      }
      const original = find(room, replyTo);
      room.seq += 1;
      const message = {
        id: randomUUID(),
        seq: room.seq,
        from: member.id,
        name: member.name,
        text: body,
        at: now(),
        replyTo: original && !original.deleted ? quote(original) : null,
        attachment: file,
        reactions: {},
        edited: false,
        deleted: false,
      };
      room.chat.push(message);
      if (room.chat.length > MAX_MESSAGES) {
        const dropped = room.chat.shift();
        if (room.pinned === dropped.id) pin(room, null);
      }
      broadcast(room, { type: 'chat', message });
    },
    /** One reaction per person; sending no emoji removes it. */
    react(member, { messageId, emoji }) {
      const message = find(member.room, messageId);
      if (!message || message.deleted) return;
      const reactions = { ...message.reactions };
      if (!emoji) delete reactions[member.id];
      else if (typeof emoji === 'string' && EMOJI.test(emoji)) reactions[member.id] = emoji;
      else return;
      update(member.room, message, { reactions });
    },
    edit(member, { messageId, text }) {
      const message = find(member.room, messageId);
      const body = cleanText(text);
      if (!message || message.deleted || message.from !== member.id) return;
      if (now() - message.at > EDIT_WINDOW_MS || !body || body === message.text) return;
      update(member.room, message, { text: body, edited: true });
    },
    /** Delete for everyone. Only the sender may. */
    delete(member, { messageId }) {
      const { room } = member;
      const message = find(room, messageId);
      if (!message || message.deleted || message.from !== member.id) return;
      update(room, message, { deleted: true, text: '', attachment: null, replyTo: null, reactions: {} });
      // Quotes of it must not keep the words alive.
      for (const reply of room.chat) {
        if (reply.replyTo?.id === message.id) update(room, reply, { replyTo: quote(message) });
      }
      if (room.pinned === message.id) pin(room, null);
    },
    pin(member, { messageId }) {
      if (messageId === null) return pin(member.room, null, member.name);
      const message = find(member.room, messageId);
      if (message && !message.deleted) pin(member.room, message.id, member.name);
    },
    /** Records how far this person has received and read. */
    receipt(member, { delivered, read }) {
      const { room } = member;
      const before = room.receipts[member.id] || { delivered: 0, read: 0 };
      const upTo = (value, floor) =>
        Number.isSafeInteger(value) ? Math.max(floor, Math.min(value, room.seq)) : floor;
      const seen = upTo(read, before.read);
      const next = { delivered: Math.max(upTo(delivered, before.delivered), seen), read: seen };
      if (next.delivered === before.delivered && next.read === before.read) return;
      room.receipts[member.id] = next;
      broadcast(room, { type: 'receipts', id: member.id, ...next });
    },
    typing(member, { state }) {
      const value = state === 'typing' || state === 'recording' ? state : null;
      broadcast(member.room, { type: 'typing', name: member.name, state: value }, member);
    },
  };
}
