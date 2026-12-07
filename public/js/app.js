import { APP_VERSION, ROOM_CODE, codeFromHash, newRoomCode, parseLink } from './shared.js';
import { createPlayer } from './player.js';
import { createCall } from './call.js';
import { createChat } from './chat.js';
import { SERVER_URL } from './config.js';

const $ = (id) => document.getElementById(id);
const REACTIONS = ['❤️', '😂', '😮', '😢', '🔥', '👏', '😘', '🍿'];

// Per tab: a refresh keeps your seat, a second tab counts as a second person.
const clientId = sessionStorage.getItem('clientId') || crypto.randomUUID?.() || newRoomCode() + newRoomCode();
sessionStorage.setItem('clientId', clientId);

let socket = null;
let room = null; // room code while we're in a room
let myName = '';
let peer = null;
let clockOffset = 0; // server time minus our time
let bestRoundTrip = Infinity;
let retryDelay = 1000;
let retryTimer;
let pingTimer;
let view = 'player';
let inRoom = false; // false while connecting or waiting to be accepted
let requests = []; // people asking to join
let unread = 0;
let linkState = 'new'; // the direct connection between the two devices
let amOwner = false;
let reloading = false;

const serverNow = () => Date.now() + clockOffset;
const send = (message) => {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
};

const player = createPlayer({ send, serverNow });
const chat = createChat({
  serverNow,
  send,
  isOpen: () => socket?.readyState === WebSocket.OPEN,
  notify: (text) => banner(text),
  onUnread: (count) => {
    unread = count;
    updateTitle();
  },
});
const call = createCall({
  sendSignal: (data) => send({ type: 'signal', data }),
  onRemote: showRemote,
  onState: (state) => {
    linkState = state;
    if (state === 'failed') {
      banner('Could not connect your call directly. Chat and playback still work. (The site may need a TURN server.)');
    } else if (state === 'connected') banner('');
  },
});

// ---------- Rooms you own ----------

/** Rooms created in this browser, newest first. The key is what proves ownership. */
function ownedRooms() {
  try {
    return JSON.parse(localStorage.getItem('ownedRooms')) || [];
  } catch {
    return [];
  }
}
const ownerKeyFor = (code) => ownedRooms().find((r) => r.code === code)?.key;

async function createRoom() {
  // Hashing needs https or localhost; without it, make a room with no owner.
  if (!crypto.subtle) return newRoomCode();
  const key = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
  const code = codeFromHash(new Uint8Array(hash));
  localStorage.setItem('ownedRooms', JSON.stringify([{ code, key, at: Date.now() }, ...ownedRooms()].slice(0, 20)));
  return code;
}

function showMyRooms() {
  const list = ownedRooms();
  $('my-rooms').hidden = !list.length;
  $('my-rooms-list').replaceChildren(
    ...list.map(({ code, at }) => {
      const open = document.createElement('button');
      open.type = 'button';
      open.textContent = `${code} · created ${new Date(at).toLocaleDateString([], { day: 'numeric', month: 'short' })}`;
      open.onclick = () => {
        $('code').value = code;
        labelJoin();
        $('join-form').requestSubmit();
      };
      const row = document.createElement('li');
      row.append(open);
      return row;
    }),
  );
}

// ---------- Lobby ----------

function codeFrom(input) {
  const value = input.trim();
  const fromLink = value.match(/\/r\/([a-z0-9]{12}|[a-z0-9]{8})\/?(?:[?#].*)?$/i)?.[1];
  return (fromLink || value).toLowerCase();
}

function lobbyError(message) {
  $('lobby-error').textContent = message;
  $('lobby-error').hidden = !message;
}

function showLobby(message = '') {
  inRoom = false;
  $('room').hidden = true;
  $('lobby').hidden = false;
  $('join-form').hidden = false;
  $('waiting').hidden = true;
  showMyRooms();
  lobbyError(message);
}

function showWaiting(message) {
  inRoom = false;
  $('room').hidden = true;
  $('lobby').hidden = false;
  $('join-form').hidden = true;
  $('my-rooms').hidden = true;
  $('waiting').hidden = false;
  $('waiting-text').textContent = message;
}

function showRoom() {
  inRoom = true;
  $('lobby').hidden = true;
  $('room').hidden = false;
}

$('name').value = localStorage.getItem('name') || '';
$('code').value = location.pathname.match(/^\/r\/([a-z0-9]{12}|[a-z0-9]{8})\/?$/)?.[1] || '';
const labelJoin = () => ($('join-button').textContent = $('code').value.trim() ? 'Join room' : 'Create room');
$('code').addEventListener('input', labelJoin);
labelJoin();
showMyRooms();

$('join-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  myName = $('name').value.trim();
  const typed = $('code').value.trim();
  if (!myName) return lobbyError('Enter your name.');
  if (typed && !ROOM_CODE.test(codeFrom(typed))) return lobbyError('That room code or link is not complete.');
  if (SERVER_URL === null) return lobbyError('Rooms are not available yet: the room server is not connected.');
  const code = typed ? codeFrom(typed) : await createRoom();
  localStorage.setItem('name', myName);
  lobbyError('');
  enter(code);
});

function enter(code) {
  room = code;
  history.replaceState(null, '', `/r/${code}`);
  $('room-code').textContent = code;
  $('my-name').textContent = `${myName} (you)`;
  $('my-avatar').textContent = initial(myName);
  chat.clear();
  setPeer(null);
  showWaiting('Connecting… a sleeping server can take about a minute to wake.');
  connect();
}

function exit(message) {
  room = null;
  clearTimeout(retryTimer);
  clearInterval(pingTimer);
  socket?.close();
  socket = null;
  clearRoom();
  $('leave-dialog').close();
  history.replaceState(null, '', '/');
  $('code').value = '';
  labelJoin();
  showLobby(message);
}

/** Turns devices off and drops the call, playback and any pending requests. */
function clearRoom() {
  for (const slot of Object.keys(call.local)) {
    call.local[slot]?.stop();
    call.setTrack(slot, null);
  }
  call.stop();
  player.stop();
  chat.reset();
  refreshMediaButtons();
  banner('');
  setRequests([]);
}

$('leave').addEventListener('click', () => {
  const parts = [
    amOwner
      ? 'This is your room. You can come back any time from “Your rooms”.'
      : 'To come back you will need to be accepted again.',
  ];
  if (call.local.movie || call.local.movieAudio) parts.push('The video you are sending will stop for them.');
  if (call.local.screen) parts.push('Your screen sharing will stop.');
  $('leave-text').textContent = parts.join(' ');
  $('leave-dialog').returnValue = '';
  $('leave-dialog').showModal();
});
$('leave-dialog').addEventListener('close', () => {
  if ($('leave-dialog').returnValue !== 'leave') return;
  send({ type: 'leave' });
  exit('');
});
// Closing, refreshing or going back asks first.
addEventListener('beforeunload', (event) => {
  if (!inRoom || reloading) return;
  event.preventDefault();
  event.returnValue = '';
});
$('cancel-wait').addEventListener('click', () => exit(''));

// ---------- Requests to join ----------

function setRequests(next) {
  requests = next;
  const [first] = requests;
  $('request').hidden = !first;
  $('request-text').textContent = first ? `${first.name} wants to join your room.` : '';
  updateTitle();
}

function updateTitle() {
  const [first] = requests;
  if (first) document.title = `🔔 ${first.name} wants to join`;
  else document.title = unread ? `(${unread}) Convo` : 'Convo — watch and listen together';
}

function answer(accept) {
  const [first, ...rest] = requests;
  if (!first || socket?.readyState !== WebSocket.OPEN) return;
  send({ type: 'answer', id: first.id, accept });
  setRequests(rest);
}
$('accept').addEventListener('click', () => answer(true));
$('decline').addEventListener('click', () => answer(false));

// ---------- Connection ----------

function connect() {
  const address = new URL('/ws', SERVER_URL || location.origin);
  address.protocol = address.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(address);
  socket = ws;
  ws.onopen = () => ws.send(JSON.stringify({ type: 'join', room, name: myName, clientId, ownerKey: ownerKeyFor(room) }));
  ws.onmessage = (event) => {
    if (socket === ws) receive(JSON.parse(event.data));
  };
  ws.onclose = () => {
    if (socket !== ws || !room) return;
    clearInterval(pingTimer);
    setRequests([]); // the server sends them again once we are back
    if (inRoom) banner('Connection lost. Reconnecting…');
    else showWaiting('Connection lost. Reconnecting…');
    retryTimer = setTimeout(connect, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 10000);
  };
}

function ping() {
  send({ type: 'ping', t: Date.now() });
}

const handlers = {
  waiting({ answerable }) {
    retryDelay = 1000;
    if (inRoom) clearRoom();
    showWaiting(answerable
      ? 'Waiting for them to accept you…'
      : 'The person who can accept you is not in the room right now. Keep this open, or try again later.');
  },
  'join-request'({ id, name }) {
    setRequests([...requests.filter((r) => r.id !== id), { id, name }]);
  },
  'join-cancelled'({ id }) {
    setRequests(requests.filter((r) => r.id !== id));
  },
  joined(message) {
    // Only when the server is newer: during a deploy the page can briefly be ahead.
    if (message.version > APP_VERSION) return reloadOnce(message.version);
    retryDelay = 1000;
    amOwner = message.owner;
    showRoom();
    banner('');
    setRequests([]);
    clockOffset = message.serverTime - Date.now();
    bestRoundTrip = Infinity;
    clearInterval(pingTimer);
    ping();
    setTimeout(ping, 500);
    setTimeout(ping, 1500);
    pingTimer = setInterval(() => {
      bestRoundTrip = Infinity;
      ping();
    }, 30000);
    call.configure(message.iceServers);
    linkState = 'new';
    call.wait();
    setPeer(message.peer);
    chat.load(message);
    applyState(message.state);
    sendStatus();
  },
  'peer-joined'({ peer: joined }) {
    setPeer(joined);
    chat.system(`${joined.name} joined`);
    call.start();
    sendStatus();
  },
  'peer-left'() {
    if (peer) chat.system(`${peer.name} left`);
    chat.setTyping({ state: null });
    setPeer(null);
    call.stop();
  },
  signal: ({ data }) => data && call.signal(data),
  status({ status }) {
    if (!peer) return;
    const startedSharing = status.screen && !peer.status.screen;
    peer.status = status;
    if (startedSharing) view = 'screen';
    refreshStage();
    updateStreaming();
  },
  state(message) {
    if (message.action === 'load') view = 'player';
    applyState(message.state);
    const verbs = { load: 'changed what’s playing', play: 'pressed play', pause: 'paused', seek: 'skipped', 'queue-add': 'added to the queue' };
    if (peer && message.by === peer.name && verbs[message.action]) {
      chat.system(`${message.by} ${verbs[message.action]}`);
    }
    refreshStage();
  },
  chat: ({ message }) => chat.add(message),
  'chat-update': ({ id, changes }) => chat.update(id, changes),
  pinned: ({ id }) => chat.setPinned(id),
  receipts: (message) => chat.setReceipt(message),
  typing: (message) => chat.setTyping(message),
  notice: ({ message }) => banner(message),
  reaction: ({ emoji }) => floatEmoji(emoji),
  pong({ t, serverTime }) {
    const roundTrip = Date.now() - t;
    // The quickest round trip gives the most accurate clock estimate.
    if (roundTrip < bestRoundTrip) {
      bestRoundTrip = roundTrip;
      clockOffset = serverTime + roundTrip / 2 - Date.now();
    }
  },
  error({ message }) {
    exit(message);
  },
};

/** A tab left open across an update would misbehave, so load the new page. */
function reloadOnce(version) {
  const key = `reloaded-for-${version}`;
  if (!sessionStorage.getItem(key)) {
    sessionStorage.setItem(key, '1');
    reloading = true;
    return location.reload();
  }
  exit('This page is out of date. Close the tab and open the link again.');
}

function receive(message) {
  handlers[message.type]?.(message);
}

// ---------- Presence, faces and shared screen ----------

const initial = (name) => ([...name][0] || '?').toUpperCase();

function banner(text) {
  $('banner').textContent = text;
  $('banner').hidden = !text;
}

function setPeer(next) {
  peer = next;
  $('presence').textContent = peer ? `♥ Together with ${peer.name}` : 'Waiting for your partner. Send them the invite.';
  $('peer-name').textContent = peer?.name || 'Waiting…';
  $('peer-avatar').textContent = peer ? initial(peer.name) : '?';
  refreshStage();
}

let remoteTracks = null;
function showRemote(tracks) {
  remoteTracks = tracks;
  player.setRemote(tracks);
  const stream = (...list) => new MediaStream(list.filter(Boolean));
  $('peer-voice').srcObject = tracks ? stream(tracks.mic) : null;
  $('peer-cam').srcObject = tracks ? stream(tracks.cam) : null;
  refreshStage();
}

function playRemote(element) {
  element.play().catch((error) => {
    if (error.name !== 'NotAllowedError') return;
    banner('Click anywhere to hear your partner.');
    document.addEventListener('click', () => {
      banner('');
      element.play().catch(() => {});
    }, { once: true });
  });
}

function refreshStage() {
  const theirs = Boolean(peer?.status.screen && remoteTracks);
  const mine = Boolean(call.local.screen);
  const sharing = theirs || mine;

  $('peer-cam').hidden = !(peer?.status.cam && remoteTracks);
  $('peer-avatar').hidden = !$('peer-cam').hidden;
  if (!$('peer-cam').hidden) playRemote($('peer-cam'));
  if (peer?.status.mic || theirs) playRemote($('peer-voice'));

  const screen = $('screen-video');
  const wanted = theirs
    ? [remoteTracks.screen, remoteTracks.screenAudio]
    : mine ? [call.local.screen] : [];
  const tracks = wanted.filter(Boolean);
  const shown = screen.srcObject?.getTracks() || [];
  if (tracks.length !== shown.length || tracks.some((t) => !shown.includes(t))) {
    screen.srcObject = tracks.length ? new MediaStream(tracks) : null;
  }
  // Never play back our own shared audio.
  screen.muted = !theirs;
  if (sharing) playRemote(screen);
  $('screen-label').textContent = theirs ? `${peer.name}’s screen` : 'You are sharing your screen';

  if (!sharing) view = 'player';
  $('view-tabs').hidden = !sharing;
  $('screen-view').hidden = view !== 'screen';
  // visibility rather than display, so a playing video is not interrupted.
  $('player-view').style.visibility = view === 'player' ? '' : 'hidden';
  for (const tab of $('view-tabs').children) {
    tab.setAttribute('aria-pressed', String(tab.dataset.view === view));
  }
}

$('view-tabs').addEventListener('click', (event) => {
  const next = event.target.dataset.view;
  if (!next) return;
  view = next;
  refreshStage();
});

// ---------- Mic, camera, screen ----------

function sendStatus() {
  send({
    type: 'status',
    status: {
      mic: Boolean(call.local.mic),
      cam: Boolean(call.local.cam),
      screen: Boolean(call.local.screen),
      needsStream: (toldNeedsStream = player.needsStream()),
      version: APP_VERSION,
    },
  });
}

// ---------- Sending an opened file to the other person ----------

let toldNeedsStream = false;
let warnedCannotStream = null;

/** Why the other person's file has not appeared yet, in words they can act on. */
function streamHint() {
  if (!peer) return 'The person who opened it is not here. They need to come back and open it again.';
  const { name, status } = peer;
  if (!(status.version >= APP_VERSION)) return `Ask ${name} to refresh their page, then open the file again.`;
  if (status.needsStream) return `${name}’s page no longer has the file. Ask them to tap “Open file” and pick it again.`;
  if (linkState === 'failed' || linkState === 'disconnected') {
    return 'Your two devices cannot connect directly. Try the same Wi‑Fi. Across networks the site needs a relay (TURN) server.';
  }
  if (linkState !== 'connected') return `Connecting to ${name}’s device… If this stays, your networks may be blocking it.`;
  return `It plays straight from ${name}’s device. Ask them to keep this page open and in front, and press play.`;
}

function updateStreaming() {
  if (!inRoom) return;
  if (player.needsStream()) player.setHint(streamHint());
  if (player.needsStream() !== toldNeedsStream) sendStatus();
  const tracks = peer?.status.needsStream ? player.movieTracks() : null;
  if (tracks?.unsupported && warnedCannotStream !== peer.id) {
    warnedCannotStream = peer.id;
    banner(`This browser cannot send the file to ${peer.name}. Use Chrome or Edge, or ask them to choose their own copy.`);
  }
  for (const slot of ['movie', 'movieAudio']) {
    const track = tracks?.[slot] || null;
    if (call.local[slot] !== track) call.setTrack(slot, track);
  }
}
setInterval(updateStreaming, 500);

function refreshMediaButtons() {
  const set = (id, on, onText, offText) => {
    $(id).textContent = on ? onText : offText;
    $(id).setAttribute('aria-pressed', String(on));
  };
  set('mic', Boolean(call.local.mic), '🎙 Mic on', '🎙 Mic off');
  set('cam', Boolean(call.local.cam), '📷 Camera on', '📷 Camera off');
  set('share', Boolean(call.local.screen), '🖥 Stop sharing', '🖥 Share screen');
  $('my-cam').srcObject = call.local.cam ? new MediaStream([call.local.cam]) : null;
  $('my-cam').hidden = !call.local.cam;
  $('my-avatar').hidden = Boolean(call.local.cam);
}

async function mediaChanged() {
  refreshMediaButtons();
  refreshStage();
  sendStatus();
}

async function toggleDevice(slot, constraints, label) {
  const button = $(slot);
  if (call.local[slot]) {
    call.local[slot].stop();
    await call.setTrack(slot, null);
    return mediaChanged();
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    return banner('Camera and microphone need a secure (https) address.');
  }
  button.disabled = true;
  try {
    const stream = await navigator.mediaDevices.getUserMedia(constraints);
    const [track] = stream.getTracks();
    if (!room) return track.stop();
    track.onended = async () => {
      await call.setTrack(slot, null);
      mediaChanged();
    };
    await call.setTrack(slot, track);
    banner('');
    mediaChanged();
  } catch {
    banner(`Could not use your ${label}. Check the browser’s permission setting.`);
  } finally {
    button.disabled = false;
  }
}

$('mic').addEventListener('click', () =>
  toggleDevice('mic', { audio: { echoCancellation: true, noiseSuppression: true } }, 'microphone'));
$('cam').addEventListener('click', () =>
  toggleDevice('cam', { video: { width: { ideal: 640 }, height: { ideal: 480 } } }, 'camera'));

async function stopSharing() {
  for (const slot of ['screen', 'screenAudio']) {
    call.local[slot]?.stop();
    await call.setTrack(slot, null);
  }
  mediaChanged();
}

$('share').addEventListener('click', async () => {
  if (call.local.screen) return stopSharing();
  if (!navigator.mediaDevices?.getDisplayMedia) {
    return banner('This browser cannot share its screen. Use Chrome, Edge, Firefox or Safari on a computer.');
  }
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 30 } },
      // Movie sound must not be filtered like speech.
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    if (!room) return stream.getTracks().forEach((t) => t.stop());
    const [video] = stream.getVideoTracks();
    video.contentHint = 'motion';
    video.onended = stopSharing; // the browser's own "Stop sharing" button
    await call.setTrack('screen', video);
    await call.setTrack('screenAudio', stream.getAudioTracks()[0] || null);
    view = 'screen';
    banner(stream.getAudioTracks().length ? '' : 'Sharing without sound. To include it, share a browser tab and tick “Share tab audio”.');
    mediaChanged();
  } catch (error) {
    if (error.name !== 'NotAllowedError') banner('Screen sharing failed to start.');
  }
});

// ---------- What to play ----------

function addError(message) {
  $('add-error').textContent = message;
  $('add-error').hidden = !message;
}

function submitLink(type) {
  const item = parseLink($('link').value);
  if (!item) return addError('Paste a full link that starts with http:// or https://');
  addError('');
  send({ type, item });
  $('link').value = '';
}

$('add-form').addEventListener('submit', (event) => {
  event.preventDefault();
  submitLink('load');
});
$('queue-link').addEventListener('click', () => submitLink('queue-add'));
$('open-file').addEventListener('change', (event) => {
  const [file] = event.target.files;
  event.target.value = '';
  if (!file) return;
  addError('');
  send({ type: 'load', item: player.addFile(file) });
});
$('match-file').addEventListener('change', (event) => {
  const [file] = event.target.files;
  event.target.value = '';
  if (!file) return;
  addError(player.matchFile(file) ? '' : 'That is a different file: the size does not match theirs.');
});

function applyState(state) {
  player.apply(state);
  $('queue-count').textContent = state.queue.length ? `(${state.queue.length})` : '';
  $('queue-empty').hidden = state.queue.length > 0;
  $('queue').replaceChildren(
    ...state.queue.map((item) => {
      const row = document.createElement('li');
      const label = document.createElement('span');
      label.textContent = item.title;
      const by = document.createElement('small');
      by.textContent = `added by ${item.addedBy}`;
      label.append(by);
      const button = (text, name, type) => {
        const b = document.createElement('button');
        b.textContent = text;
        b.setAttribute('aria-label', `${name} ${item.title}`);
        b.onclick = () => send({ type, id: item.id });
        return b;
      };
      row.append(label, button('▶', 'Play', 'queue-play'), button('✕', 'Remove', 'queue-remove'));
      return row;
    }),
  );
}

$('fullscreen').addEventListener('click', () => {
  if (document.fullscreenElement) return document.exitFullscreen();
  const stage = $('stage');
  if (stage.requestFullscreen) stage.requestFullscreen();
  // iPhone Safari can only make a <video> full screen.
  else $(view === 'screen' ? 'screen-video' : 'video').webkitEnterFullscreen?.();
});

// ---------- Side panel and reactions ----------

document.querySelector('.side-tabs').addEventListener('click', (event) => {
  const panel = event.target.closest('button')?.dataset.panel;
  if (!panel) return;
  for (const tab of document.querySelectorAll('.side-tabs button')) {
    tab.setAttribute('aria-pressed', String(tab.dataset.panel === panel));
  }
  $('chat-panel').hidden = panel !== 'chat';
  $('queue-panel').hidden = panel !== 'queue';
});

function floatEmoji(emoji) {
  const span = document.createElement('span');
  span.className = 'float';
  span.textContent = emoji;
  span.style.left = `${5 + Math.random() * 85}%`;
  span.addEventListener('animationend', () => span.remove());
  $('reactions-layer').append(span);
}

$('reaction-bar').append(
  ...REACTIONS.map((emoji) => {
    const button = document.createElement('button');
    button.textContent = emoji;
    button.setAttribute('aria-label', `React ${emoji}`);
    button.onclick = () => send({ type: 'reaction', emoji });
    return button;
  }),
);

$('copy-invite').addEventListener('click', async () => {
  const link = `${location.origin}/r/${room}`;
  try {
    await navigator.clipboard.writeText(link);
    banner('Invite link copied.');
    setTimeout(() => $('banner').textContent === 'Invite link copied.' && banner(''), 2500);
  } catch {
    banner(`Send this link: ${link}`);
  }
});
