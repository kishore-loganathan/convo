import test from 'node:test';
import assert from 'node:assert/strict';
import { createHub } from '../lib/rooms.js';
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
    if (joined.member?.pending) hub.handle(host, { type: 'answer', id, accept: true });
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
  hub.handle(b.member, { type: 'answer', id: 'b', accept: true });
  assert.equal(a.member.room.chat.length, 1);
  assert.equal(b.last('joined'), undefined);
  hub.handle(a.member, { type: 'answer', id: 'b', accept: true });
  assert.equal(b.last('joined').peer.name, 'a');
  assert.equal(a.last('peer-joined').peer.name, 'b');
});

test('declining turns them away for a while', () => {
  const { hub, clock, join } = setup();
  const a = join('a');
  const b = join('b');
  hub.handle(a.member, { type: 'answer', id: 'b', accept: false });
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
  join('b');
  const c = join('c');
  hub.handle(a.member, { type: 'answer', id: 'b', accept: true });
  assert.equal(c.last('error').code, 'room-full');
  assert.equal(a.last('join-cancelled').id, 'c');
});

test('cancelling a request withdraws it', () => {
  const { hub, join } = setup();
  const a = join('a');
  const b = join('b');
  hub.leave(b.member);
  assert.equal(a.last('join-cancelled').id, 'b');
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
  assert.equal(a.last('join-request').id, 'b');
});

test('a returning member sees who is waiting; nobody gets in unanswered', () => {
  const { hub, join } = setup();
  const a = join('a');
  const b = join('b');
  hub.leave(a.member);
  assert.equal(b.last('waiting').answerable, false);
  const again = join('a');
  assert.equal(again.last('join-request').id, 'b');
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
