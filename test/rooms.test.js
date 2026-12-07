import test from 'node:test';
import assert from 'node:assert/strict';
import { createHub, ownedCode, publicId } from '../lib/rooms.js';
import { expectedPosition, newRoomCode, parseLink, ROOM_CODE } from '../public/js/shared.js';

function setup() {
  const clock = { t: 1_000_000 };
  const hub = createHub({ now: () => clock.t });
  const join = (id, room = 'abcd2345') => {
    const inbox = [];
    const member = hub.join({ room, name: id, clientId: id }, (m) => inbox.push(structuredClone(m)));
    return { member, inbox, last: (type) => inbox.findLast((m) => m.type === type) };
  };
  /** Joins, and has whoever is already inside accept. */
  const admit = (id, room = 'abcd2345') => {
    const joined = join(id, room);
    const [host] = joined.member?.room.members.values() ?? [];
    if (joined.member?.pending) hub.handle(host, { type: 'answer', id: joined.member.id, accept: true });
    return joined;
  };
  return { hub, clock, join, admit };
}
const link = { kind: 'video', src: 'https://example.com/a.mp4' };

test('links are recognised', () => {
  for (const url of [
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=2',
    'https://youtu.be/dQw4w9WgXcQ',
    'https://music.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://youtube.com/shorts/dQw4w9WgXcQ',
  ]) {
    assert.deepEqual([parseLink(url).kind, parseLink(url).src], ['youtube', 'dQw4w9WgXcQ'], url);
  }
  assert.equal(parseLink('https://x.test/My%20Song.mp3').kind, 'audio');
  assert.equal(parseLink('https://x.test/My%20Song.mp3').title, 'My Song.mp3');
  assert.equal(parseLink('https://x.test/film.mp4').kind, 'video');
  assert.equal(parseLink('javascript:alert(1)'), null);
  assert.equal(parseLink('hello'), null);
  assert.match(newRoomCode(), ROOM_CODE);
});

test('the second person waits to be accepted', () => {
  const { hub, join } = setup();
  const a = join('a');
  hub.handle(a.member, { type: 'chat', text: 'private' });
  const b = join('b');
  assert.equal(b.last('joined'), undefined);
  assert.equal(b.last('waiting').answerable, true);
  assert.equal(a.last('join-request').name, 'b');
  // While waiting they can neither act nor accept themselves.
  hub.handle(b.member, { type: 'chat', text: 'let me in' });
  hub.handle(b.member, { type: 'answer', id: b.member.id, accept: true });
  assert.equal(a.member.room.chat.length, 1);
  assert.equal(b.last('joined'), undefined);
  hub.handle(a.member, { type: 'answer', id: b.member.id, accept: true });
  assert.equal(b.last('joined').peer.name, 'a');
  assert.equal(a.last('peer-joined').peer.name, 'b');
});

test('declining turns them away for a while', () => {
  const { hub, clock, join } = setup();
  const a = join('a');
  const b = join('b');
  hub.handle(a.member, { type: 'answer', id: b.member.id, accept: false });
  assert.equal(b.last('error').code, 'declined');
  assert.equal(b.last('joined'), undefined);
  assert.equal(join('b').last('error').code, 'declined');
  clock.t += 31_000;
  assert.ok(join('b').last('waiting'));
});

test('a room holds two people', () => {
  const { join, admit } = setup();
  admit('a');
  admit('b');
  const c = join('c');
  assert.equal(c.member, null);
  assert.equal(c.last('error').code, 'room-full');
});

test('others waiting are turned away once the seat is taken', () => {
  const { hub, join } = setup();
  const a = join('a');
  const b = join('b');
  const c = join('c');
  hub.handle(a.member, { type: 'answer', id: b.member.id, accept: true });
  assert.equal(c.last('error').code, 'room-full');
  assert.equal(a.last('join-cancelled').id, publicId('c'));
});

test('cancelling a request withdraws it', () => {
  const { hub, join } = setup();
  const a = join('a');
  const b = join('b');
  hub.leave(b.member);
  assert.equal(a.last('join-cancelled').id, b.member.id);
  assert.equal(a.member.room.waiting.size, 0);
});

test('accepted people come back without asking, unless they chose to leave', () => {
  const { hub, join, admit } = setup();
  const a = join('a');
  const b = admit('b');
  hub.leave(b.member); // lost connection
  const back = join('b');
  assert.ok(back.last('joined'));
  hub.handle(back.member, { type: 'leave' });
  hub.leave(back.member);
  assert.ok(join('b').last('waiting'));
  assert.equal(a.last('join-request').id, publicId('b'));
});

test('a returning member sees who is waiting; nobody gets in unanswered', () => {
  const { hub, join } = setup();
  const a = join('a');
  const b = join('b');
  hub.leave(a.member);
  assert.equal(b.last('waiting').answerable, false);
  const again = join('a');
  assert.equal(again.last('join-request').id, publicId('b'));
  assert.equal(b.last('joined'), undefined);
});

test('a stranger entering an empty room sees nothing from before', () => {
  const { hub, join } = setup();
  const a = join('a');
  hub.handle(a.member, { type: 'chat', text: 'private' });
  hub.handle(a.member, { type: 'load', item: link });
  hub.leave(a.member);
  const c = join('c');
  assert.deepEqual(c.last('joined').chat, []);
  assert.equal(c.last('joined').state.current, null);
  assert.ok(join('a').last('waiting'));
});

test('reconnecting keeps your seat, and the old socket closing does not remove you', () => {
  const { hub, join, admit } = setup();
  const first = join('a');
  const b = admit('b');
  const again = join('a');
  assert.ok(again.member);
  assert.equal(first.last('error').code, 'replaced');
  hub.leave(first.member);
  assert.equal(b.last('peer-left'), undefined);
  assert.equal(again.member.room.members.size, 2);
});

test('playback is shared and follows the clock', () => {
  const { hub, clock, join, admit } = setup();
  const a = join('a');
  const b = admit('b');
  hub.handle(a.member, { type: 'load', item: link });
  const { current } = b.last('state').state;
  clock.t += 10_000;
  hub.handle(b.member, { type: 'pause', itemId: current.id, position: 10 });
  assert.equal(a.last('state').state.playing, false);
  assert.equal(expectedPosition(a.last('state').state, clock.t + 5000), 10);
  hub.handle(a.member, { type: 'play', itemId: current.id, position: 10 });
  assert.equal(expectedPosition(b.last('state').state, clock.t + 5000), 15);
});

test('stale and invalid requests are ignored', () => {
  const { hub, join } = setup();
  const a = join('a');
  hub.handle(a.member, { type: 'load', item: link });
  const { rev, current } = a.member.room.state;
  hub.handle(a.member, { type: 'seek', itemId: 'old', position: 3 });
  hub.handle(a.member, { type: 'seek', itemId: current.id, position: -1 });
  hub.handle(a.member, { type: 'load', item: { kind: 'video', src: 'javascript:alert(1)' } });
  hub.handle(a.member, { type: 'constructor' });
  hub.handle(a.member, null);
  assert.equal(a.member.room.state.rev, rev);
});

test('the queue advances once even if both report the end', () => {
  const { hub, join, admit } = setup();
  const a = join('a');
  const b = admit('b');
  for (const n of [1, 2, 3]) {
    hub.handle(a.member, { type: 'queue-add', item: { src: `https://x.test/${n}.mp3` } });
  }
  const state = a.member.room.state;
  const first = state.current.id;
  assert.equal(state.queue.length, 2);
  hub.handle(a.member, { type: 'ended', itemId: first });
  hub.handle(b.member, { type: 'ended', itemId: first });
  assert.equal(state.current.title, '2.mp3');
  assert.equal(state.queue.length, 1);
});

test('empty rooms pause, then expire', () => {
  const { hub, clock, join } = setup();
  const a = join('a');
  hub.handle(a.member, { type: 'load', item: link });
  clock.t += 4000;
  hub.leave(a.member);
  assert.equal(a.member.room.state.playing, false);
  assert.equal(a.member.room.state.position, 4);
  hub.sweep();
  assert.equal(hub.rooms.size, 1);
  clock.t += 7 * 60 * 60 * 1000;
  hub.sweep();
  assert.equal(hub.rooms.size, 0);
});

test('the id shown to the other person cannot be used to get back in', () => {
  const { hub, join, admit } = setup();
  const a = join('a');
  const b = admit('b');
  const seen = b.last('joined').peer.id;
  hub.handle(b.member, { type: 'leave' });
  hub.leave(b.member);
  const impostor = join(seen);
  assert.equal(impostor.last('joined'), undefined);
  assert.equal(a.member.room.members.get(a.member.id), a.member);
});

function pair() {
  const room = setup();
  const a = room.join('a');
  const b = room.admit('b');
  const say = (who, extra) => {
    room.hub.handle(who.member, { type: 'chat', ...extra });
    return a.member.room.chat.at(-1);
  };
  const act = (who, type, extra) => room.hub.handle(who.member, { type, ...extra });
  return { ...room, a, b, say, act, state: a.member.room };
}
const photo = (length = 100) => ({ type: 'image', data: `data:image/jpeg;base64,${'A'.repeat(length)}` });

test('replies quote the original', () => {
  const { a, b, say } = pair();
  const first = say(a, { text: 'movie tonight?' });
  const reply = say(b, { text: 'yes', replyTo: first.id });
  assert.deepEqual(reply.replyTo, { id: first.id, from: a.member.id, name: 'a', text: 'movie tonight?' });
  assert.equal(say(b, { text: 'x', replyTo: 'missing' }).replyTo, null);
});

test('each person has one reaction per message and can remove it', () => {
  const { a, b, say, act } = pair();
  const m = say(a, { text: 'hi' });
  act(b, 'react', { messageId: m.id, emoji: '❤️' });
  act(b, 'react', { messageId: m.id, emoji: '👍🏽' });
  act(a, 'react', { messageId: m.id, emoji: '👨‍👩‍👧' });
  for (const emoji of ['hello', '1', '<b>', '❤️'.repeat(20)]) act(a, 'react', { messageId: m.id, emoji });
  assert.deepEqual(m.reactions, { [b.member.id]: '👍🏽', [a.member.id]: '👨‍👩‍👧' });
  act(b, 'react', { messageId: m.id, emoji: null });
  assert.deepEqual(Object.keys(m.reactions), [a.member.id]);
  assert.deepEqual(b.last('chat-update').changes.reactions, m.reactions);
});

test('only the sender can edit, and only for a while', () => {
  const { a, b, say, act, clock } = pair();
  const m = say(a, { text: 'helo' });
  act(b, 'edit', { messageId: m.id, text: 'hacked' });
  assert.equal(m.text, 'helo');
  act(a, 'edit', { messageId: m.id, text: 'hello' });
  assert.deepEqual([m.text, m.edited], ['hello', true]);
  clock.t += 16 * 60 * 1000;
  act(a, 'edit', { messageId: m.id, text: 'late' });
  assert.equal(m.text, 'hello');
});

test('delete for everyone removes the words, the quotes and the pin', () => {
  const { a, b, say, act, state } = pair();
  const m = say(a, { text: 'secret', attachment: photo() });
  const reply = say(b, { text: 'ok', replyTo: m.id });
  act(b, 'pin', { messageId: m.id });
  act(b, 'delete', { messageId: m.id });
  assert.equal(m.deleted, false);
  act(a, 'delete', { messageId: m.id });
  assert.deepEqual([m.deleted, m.text, m.attachment, state.pinned], [true, '', null, null]);
  assert.equal(reply.replyTo.text, 'This message was deleted');
  assert.ok(!JSON.stringify(state.chat).includes('secret'));
});

test('attachments are checked', () => {
  const { a, say, state, clock } = pair();
  for (const attachment of [
    { type: 'image', data: 'data:image/svg+xml;base64,AAAA' },
    { type: 'image', data: 'https://evil.example/x.png' },
    { type: 'file', data: 'data:image/png;base64,AAAA' },
    photo(500_000),
  ]) {
    clock.t += 1000;
    say(a, { attachment });
  }
  assert.equal(state.chat.length, 0);
  assert.ok(a.last('notice'));
  clock.t += 1000;
  say(a, { attachment: { type: 'audio', data: 'data:audio/webm;codecs=opus;base64,AAAA', duration: 4 } });
  assert.equal(state.chat[0].attachment.duration, 4);
});

test('old attachments are dropped to save memory', () => {
  const { a, say, state, clock } = pair();
  for (let i = 0; i < 18; i++) {
    clock.t += 1000;
    say(a, { attachment: photo(390_000) });
  }
  assert.equal(state.chat[0].attachment.expired, true);
  assert.ok(state.chat.at(-1).attachment.data);
  assert.ok(state.chat.reduce((n, m) => n + (m.attachment.data?.length || 0), 0) <= 6_000_000);
});

test('read receipts only move forward and never past the last message', () => {
  const { a, b, say, act, state } = pair();
  say(a, { text: '1' });
  say(a, { text: '2' });
  act(b, 'receipt', { delivered: 99, read: 1 });
  assert.deepEqual(state.receipts[b.member.id], { delivered: 2, read: 1 });
  act(b, 'receipt', { delivered: 0, read: 0 });
  assert.deepEqual(state.receipts[b.member.id], { delivered: 2, read: 1 });
  assert.equal(a.last('receipts').read, 1);
});

test('each side learns which version the other is running', () => {
  const { a, b, act } = pair();
  act(a, 'status', { status: { version: 3 } });
  assert.equal(b.last('status').status.version, 3);
  act(a, 'status', { status: { version: 'x' } });
  assert.equal(b.last('status').status.version, 0);
});

test('the person with a file reports its length once', () => {
  const { a, b, act, state } = pair();
  act(a, 'load', { item: { kind: 'file', src: 'film.mp4', fileSize: 10 } });
  const itemId = state.state.current.id;
  act(a, 'duration', { itemId, duration: -5 });
  act(a, 'duration', { itemId, duration: 90 });
  act(b, 'duration', { itemId, duration: 5 });
  assert.equal(state.state.current.duration, 90);
});

function owned() {
  const room = setup();
  const code = ownedCode('owner-key');
  const enter = (id, extra) => {
    const inbox = [];
    const member = room.hub.join({ room: code, name: id, clientId: id, ...extra }, (m) => inbox.push(structuredClone(m)));
    return { member, inbox, last: (type) => inbox.findLast((m) => m.type === type) };
  };
  const owner = (device = 'o') => enter(device, { ownerKey: 'owner-key' });
  const accept = (host, guest) => room.hub.handle(host.member, { type: 'answer', id: guest.member.id, accept: true });
  return { ...room, code, enter, owner, accept };
}

test('the owner walks in at any time, even after a guest', () => {
  const { hub, enter, owner, accept, code } = owned();
  assert.match(code, ROOM_CODE);
  const first = enter('g');
  assert.equal(first.last('waiting').answerable, false, 'a guest cannot take over an empty owned room');
  const o = owner();
  assert.equal(o.last('joined').owner, true);
  assert.equal(o.last('join-request').name, 'g');
  accept(o, first);
  hub.handle(o.member, { type: 'chat', text: 'kept' });
  hub.handle(o.member, { type: 'leave' });
  hub.leave(o.member);
  const back = owner('another-device');
  assert.equal(back.last('joined').peer.name, 'g');
  assert.equal(back.last('joined').chat.length, 1);
});

test('only the owner can accept, and one guest seat exists', () => {
  const { hub, enter, owner, accept } = owned();
  const o = owner();
  const g = enter('g');
  accept(o, g);
  assert.equal(enter('x').last('error').code, 'room-full');
  hub.leave(o.member);
  hub.handle(g.member, { type: 'leave' });
  hub.leave(g.member);
  const x = enter('x');
  assert.equal(x.last('joined'), undefined);
  assert.ok(owner().last('joined'));
});

test('a wrong key does not make you the owner', () => {
  const { enter, owner } = owned();
  owner();
  const fake = enter('f', { ownerKey: 'guess' });
  assert.equal(fake.last('joined'), undefined);
  assert.ok(fake.last('waiting'));
});

test('the owner stays the owner after a server restart', () => {
  assert.equal(owned().owner().last('joined').owner, true);
});

test('pressing Leave frees the seat before the socket closes', () => {
  const { hub, enter, owner, accept } = owned();
  const o = owner();
  const g = enter('g');
  accept(o, g);
  hub.handle(g.member, { type: 'leave' });
  assert.equal(o.last('peer-left').id, g.member.id);
  assert.ok(enter('x').last('waiting'));
});
