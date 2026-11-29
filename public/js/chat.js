// The chat window. The server owns the messages; this draws them and sends requests.
// Everything a person typed is added as text nodes, never as HTML.

import { formatTime } from './shared.js';

const $ = (id) => document.getElementById(id);
const QUICK = ['👍', '❤️', '😂', '😮', '😢', '🙏'];
const EMOJIS = ('😀 😃 😄 😁 😆 😅 🤣 😂 🙂 🙃 😉 😊 😇 🥰 😍 🤩 😘 😗 😚 😋 😛 😜 🤪 😝 🤗 🤭 🤫 🤔 🤐 😐 😑 😶 ' +
  '😏 😒 🙄 😬 😌 😔 😪 😴 😷 🤒 🥵 🥶 🥴 😵 🤯 🥳 😎 🤓 😕 😟 🙁 😮 😲 😳 🥺 😨 😰 😢 😭 😱 😖 😞 ' +
  '😩 😤 😡 🤬 😈 💀 💩 🤡 👻 🙈 🙉 🙊 💋 💌 💘 💝 💖 💗 💓 💕 💞 ❤️ 🧡 💛 💚 💙 💜 🖤 🤍 💔 🔥 ✨ ' +
  '⭐ 🌙 🌹 🌸 🎉 🎁 🎂 🍿 🍕 🍫 ☕ 🎬 🎵 🎧 👍 👎 👌 ✌️ 🤞 🤟 👋 👏 🙌 🙏 💪 🤝 🫶 👀').split(' ');
const EDIT_WINDOW_MS = 15 * 60 * 1000;
const MAX_ATTACHMENT = 400_000;
const MAX_RECORDING_S = 60;
const ONLY_EMOJI = /^(?:\p{Extended_Pictographic}[\p{Emoji_Component}‍️]*(?:‍\p{Extended_Pictographic}[\p{Emoji_Component}️]*)*\s*){1,3}$/u;
// Links, then WhatsApp-style `code`, *bold*, _italic_ and ~strikethrough~.
const MARKUP = /(https?:\/\/[^\s<]+)|`([^`\n]+)`|(?<![\w*])\*(?=\S)([^*\n]*[^*\s])\*(?![\w*])|(?<!\w)_(?=\S)([^_\n]*[^_\s])_(?!\w)|(?<![\w~])~(?=\S)([^~\n]*[^~\s])~(?![\w~])/g;

function el(tag, className = '', ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children);
  return node;
}

function button(label, className, onClick) {
  const node = el('button', className, label);
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
}

function format(text) {
  const parts = [];
  let last = 0;
  for (const match of text.matchAll(MARKUP)) {
    const [whole, url, code, bold, italic, strike] = match;
    parts.push(text.slice(last, match.index));
    if (url) {
      const link = el('a', '', url);
      link.href = url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      parts.push(link);
    } else {
      const tag = code ? 'code' : bold ? 'strong' : italic ? 'em' : 's';
      parts.push(el(tag, '', code || bold || italic || strike));
    }
    last = match.index + whole.length;
  }
  parts.push(text.slice(last));
  return parts;
}

const readAsDataUrl = (blob) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result);
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(blob);
});

/** Shrinks a photo until it is small enough to send. */
async function compressImage(file) {
  const image = await createImageBitmap(file);
  const canvas = document.createElement('canvas');
  for (const [side, quality] of [[1280, 0.82], [1280, 0.65], [1024, 0.6], [800, 0.55], [640, 0.5]]) {
    const scale = Math.min(1, side / Math.max(image.width, image.height));
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const data = canvas.toDataURL('image/jpeg', quality);
    if (data.length <= MAX_ATTACHMENT) return data;
  }
  throw new Error('too large');
}

export function createChat({ send, isOpen, notify, onUnread, serverNow = Date.now }) {
  const list = $('messages');
  const input = $('chat-input');
  const menu = $('menu');
  const picker = $('emoji-picker');
  const messages = new Map(); // id -> message
  const rows = new Map(); // id -> <li>
  const players = new Map(); // id -> <audio>, kept so a redraw doesn't restart it
  const hidden = new Set(JSON.parse(sessionStorage.getItem('hiddenMessages') || '[]'));
  const coarse = matchMedia('(pointer: coarse)'); // phones and tablets

  let myId = null;
  let receipts = {};
  let pinnedId = null;
  let replyId = null;
  let editId = null;
  let lastDay = '';
  let onScreen = false;
  let myRead = 0;
  let sentReceipt = { delivered: 0, read: 0 };
  let lastTypingSent = 0;
  let typingIdle;
  let typingShown;
  let recording = null;

  const who = (m) => (m.from === myId ? 'You' : m.name);
  const atBottom = () => list.scrollHeight - list.scrollTop - list.clientHeight < 60;
  const toBottom = () => (list.scrollTop = list.scrollHeight);
  const preview = (m) =>
    m.deleted ? 'This message was deleted'
      : m.text || { image: '📷 Photo', audio: '🎤 Voice message' }[m.attachment?.type] || '';

  // ---------- Read state ----------

  function refreshUnread() {
    const seen = onScreen && document.visibilityState === 'visible' && atBottom();
    let delivered = 0;
    for (const m of messages.values()) if (m.from !== myId) delivered = Math.max(delivered, m.seq);
    if (seen) myRead = Math.max(myRead, delivered);
    const waiting = [...messages.values()].filter((m) => m.from !== myId && m.seq > myRead && !m.deleted).length;
    onUnread(waiting);
    $('unread').hidden = !waiting;
    $('unread').textContent = waiting;
    $('to-bottom').hidden = atBottom();
    $('below-count').textContent = waiting || '';
    if (isOpen() && (delivered > sentReceipt.delivered || myRead > sentReceipt.read)) {
      sentReceipt = { delivered, read: myRead };
      send({ type: 'receipt', ...sentReceipt });
    }
  }

  new IntersectionObserver(([entry]) => {
    onScreen = entry.isIntersecting;
    refreshUnread();
  }).observe(list);
  document.addEventListener('visibilitychange', refreshUnread);
  list.addEventListener('scroll', () => {
    closeMenus();
    refreshUnread();
  });
  $('to-bottom').addEventListener('click', () => {
    toBottom();
    refreshUnread();
  });

  // ---------- Drawing ----------

  function ticks(m) {
    const others = Object.entries(receipts).filter(([id]) => id !== myId).map(([, r]) => r);
    const status = others.some((r) => r.read >= m.seq) ? 'read'
      : others.some((r) => r.delivered >= m.seq) ? 'delivered' : 'sent';
    const node = el('span', `ticks ${status}`, status === 'sent' ? '✓' : '✓✓');
    node.setAttribute('role', 'img');
    node.setAttribute('aria-label', status);
    node.title = status[0].toUpperCase() + status.slice(1);
    return node;
  }

  function attachmentNode(m) {
    const { type, data, expired, duration } = m.attachment;
    if (expired) return el('div', 'deleted', type === 'image' ? '📷 Photo no longer available' : '🎤 Voice message no longer available');
    if (type === 'image') {
      const image = el('img');
      image.src = data;
      image.alt = 'Photo';
      const stick = atBottom();
      image.addEventListener('load', () => stick && toBottom());
      return button(image, 'photo', () => {
        $('lightbox-image').src = data;
        $('lightbox').showModal();
      });
    }
    let audio = players.get(m.id);
    if (!audio) {
      audio = el('audio');
      audio.controls = true;
      audio.src = data;
      players.set(m.id, audio);
    }
    return el('div', '', audio, el('small', 'muted', `🎤 ${formatTime(duration)}`));
  }

  function draw(m) {
    const row = rows.get(m.id);
    const mine = m.from === myId;
    const reactions = Object.entries(m.reactions);
    row.className = `msg${mine ? ' mine' : ''}${reactions.length ? ' reacted' : ''}`;
    const bubble = el('div', 'bubble');
    if (m.deleted) {
      bubble.append(el('div', 'deleted', mine ? '🚫 You deleted this message' : '🚫 This message was deleted'));
    } else {
      if (m.replyTo) {
        const quoted = button('', 'quote', () => jump(m.replyTo.id));
        quoted.replaceChildren(el('b', '', who(m.replyTo)), el('span', '', m.replyTo.text));
        bubble.append(quoted);
      }
      if (m.attachment) bubble.append(attachmentNode(m));
      if (m.text) {
        const big = !m.attachment && !m.replyTo && ONLY_EMOJI.test(m.text);
        bubble.append(el('div', big ? 'body big' : 'body', ...format(m.text)));
      }
    }
    const meta = el('div', 'meta');
    if (m.edited && !m.deleted) meta.append(el('span', '', 'edited'));
    const time = new Date(m.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    meta.append(el('span', '', time));
    if (mine && !m.deleted) meta.append(ticks(m));
    const more = button('⌄', 'more', () => openMenu(m.id, more));
    more.setAttribute('aria-label', 'Message options');
    bubble.append(meta, more);
    row.replaceChildren(bubble);

    if (reactions.length) {
      const counts = new Map();
      for (const [id, emoji] of reactions) {
        const entry = counts.get(emoji) || { count: 0, mine: false };
        entry.count += 1;
        entry.mine ||= id === myId;
        counts.set(emoji, entry);
      }
      const bar = el('div', 'reactions');
      for (const [emoji, entry] of counts) {
        const chip = button(entry.count > 1 ? `${emoji} ${entry.count}` : emoji, '', () => react(m.id, emoji));
        chip.setAttribute('aria-pressed', String(entry.mine));
        chip.title = entry.mine ? 'Tap to remove your reaction' : 'React the same';
        bar.append(chip);
      }
      row.append(bar);
    }
  }

  function append(m) {
    messages.set(m.id, m);
    if (hidden.has(m.id)) return;
    const day = new Date(m.at).toDateString();
    if (day !== lastDay) {
      lastDay = day;
      const today = day === new Date().toDateString();
      list.append(el('li', 'day', today ? 'Today' : new Date(m.at).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' })));
    }
    const row = el('li');
    row.dataset.id = m.id;
    rows.set(m.id, row);
    draw(m);
    list.append(row);
  }

  function drawPinned() {
    const m = messages.get(pinnedId);
    $('pinned').hidden = !m || m.deleted;
    if (m) $('pinned-text').textContent = preview(m);
  }

  function jump(id) {
    const row = rows.get(id);
    if (!row) return notify('That message is not available.');
    row.scrollIntoView({ block: 'center' });
    row.classList.add('flash');
    setTimeout(() => row.classList.remove('flash'), 1200);
  }
  $('pinned-jump').addEventListener('click', () => jump(pinnedId));
  $('pinned-remove').addEventListener('click', () => send({ type: 'pin', messageId: null }));

  // ---------- Menu and emoji picker ----------

  function closeMenus() {
    menu.hidden = true;
    picker.hidden = true;
  }

  function place(panel, anchor) {
    panel.hidden = false;
    const at = anchor.getBoundingClientRect();
    const { offsetWidth: width, offsetHeight: height } = panel;
    const top = at.bottom + height + 8 > innerHeight ? at.top - height - 4 : at.bottom + 4;
    panel.style.left = `${Math.max(8, Math.min(at.right - width, innerWidth - width - 8))}px`;
    panel.style.top = `${Math.max(8, Math.min(top, innerHeight - height - 8))}px`;
  }

  function openPicker(anchor, onPick) {
    closeMenus();
    picker.replaceChildren(...EMOJIS.map((emoji) => button(emoji, '', () => onPick(emoji))));
    place(picker, anchor);
  }

  function react(id, emoji) {
    const same = messages.get(id)?.reactions[myId] === emoji;
    send({ type: 'react', messageId: id, emoji: same ? null : emoji });
    closeMenus();
  }

  function openMenu(id, anchor) {
    const m = messages.get(id);
    if (!m) return;
    closeMenus();
    const action = (label, run) => button(label, 'action', () => {
      closeMenus();
      run();
    });
    const items = [];
    if (!m.deleted) {
      const quick = el('div', 'quick');
      for (const emoji of QUICK) {
        const choice = button(emoji, '', () => react(id, emoji));
        choice.setAttribute('aria-pressed', String(m.reactions[myId] === emoji));
        quick.append(choice);
      }
      const other = button('➕', '', (event) => {
        event.stopPropagation();
        openPicker(anchor, (emoji) => react(id, emoji));
      });
      other.setAttribute('aria-label', 'More emoji');
      quick.append(other);
      items.push(quick, action('↩ Reply', () => startReply(id)));
      if (m.text) {
        items.push(action('⧉ Copy', () =>
          navigator.clipboard.writeText(m.text).catch(() => notify('Could not copy.'))));
      }
      if (m.from === myId && m.text && serverNow() - m.at < EDIT_WINDOW_MS) {
        items.push(action('✎ Edit', () => startEdit(id)));
      }
      items.push(action(pinnedId === id ? '📌 Unpin' : '📌 Pin', () =>
        send({ type: 'pin', messageId: pinnedId === id ? null : id })));
    }
    items.push(action('🗑 Delete for me', () => {
      hidden.add(id);
      sessionStorage.setItem('hiddenMessages', JSON.stringify([...hidden]));
      rows.get(id)?.remove();
      rows.delete(id);
    }));
    if (m.from === myId && !m.deleted) {
      items.push(action('🗑 Delete for everyone', () => {
        if (confirm('Delete this message for both of you?')) send({ type: 'delete', messageId: id });
      }));
    }
    menu.replaceChildren(...items);
    place(menu, anchor);
  }

  document.addEventListener('pointerdown', (event) => {
    if (!menu.contains(event.target) && !picker.contains(event.target)) closeMenus();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    closeMenus();
    cancelCompose();
  });

  // Right click, long press, double click and swipe-to-reply.
  let press = null;
  let swallowClick = false;
  const rowOf = (target) => target.closest?.('li.msg');

  list.addEventListener('contextmenu', (event) => {
    const row = rowOf(event.target);
    if (!row || event.target.closest('a')) return;
    event.preventDefault();
    openMenu(row.dataset.id, row.firstChild);
  });
  list.addEventListener('dblclick', (event) => {
    const row = rowOf(event.target);
    if (row && !event.target.closest('a, button, audio')) startReply(row.dataset.id);
  });
  list.addEventListener('pointerdown', (event) => {
    swallowClick = false;
    const row = rowOf(event.target);
    if (!row || event.pointerType === 'mouse' || event.target.closest('audio')) return;
    press = { row, x: event.clientX, y: event.clientY, dx: 0 };
    press.timer = setTimeout(() => {
      swallowClick = true;
      openMenu(row.dataset.id, row.firstChild);
      press = null;
    }, 450);
  });
  list.addEventListener('pointermove', (event) => {
    if (!press) return;
    const dx = event.clientX - press.x;
    const dy = event.clientY - press.y;
    if (Math.hypot(dx, dy) > 10) clearTimeout(press.timer);
    if (dx > 10 && Math.abs(dx) > Math.abs(dy)) {
      press.dx = Math.min(dx, 80);
      press.row.style.transform = `translateX(${press.dx}px)`;
    }
  });
  function endPress(event) {
    if (!press) return;
    clearTimeout(press.timer);
    press.row.style.transform = '';
    if (event.type === 'pointerup' && press.dx > 55) startReply(press.row.dataset.id);
    press = null;
  }
  list.addEventListener('pointerup', endPress);
  list.addEventListener('pointercancel', endPress);
  list.addEventListener('click', (event) => {
    if (!swallowClick) return;
    event.preventDefault();
    event.stopPropagation();
    swallowClick = false;
  }, true);

  // ---------- Writing ----------

  function refreshComposer() {
    const writing = Boolean(input.value.trim()) || editId !== null;
    $('chat-send').hidden = !writing;
    $('record').hidden = writing;
    input.style.height = 'auto';
    input.style.height = `${input.scrollHeight + 2}px`;
  }

  function showComposing(title, text) {
    $('composing').hidden = false;
    $('composing-title').textContent = title;
    $('composing-text').textContent = text;
    refreshComposer();
    input.focus();
  }

  function cancelCompose() {
    if (editId !== null) input.value = '';
    replyId = editId = null;
    $('composing').hidden = true;
    refreshComposer();
  }

  function startReply(id) {
    const m = messages.get(id);
    if (!m || m.deleted) return;
    cancelCompose();
    replyId = id;
    showComposing(`Replying to ${m.from === myId ? 'yourself' : m.name}`, preview(m));
  }

  function startEdit(id) {
    const m = messages.get(id);
    cancelCompose();
    editId = id;
    input.value = m.text;
    showComposing('Editing message', m.text);
  }

  function sendTyping(state) {
    clearTimeout(typingIdle);
    lastTypingSent = state ? Date.now() : 0;
    send({ type: 'typing', state });
  }

  function post(extra) {
    send({ type: 'chat', replyTo: replyId, ...extra });
    cancelCompose();
  }

  const offline = () => {
    if (isOpen()) return false;
    notify('Not connected. Try again in a moment.');
    return true;
  };

  $('chat-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const text = input.value.trim();
    if (!text || offline()) return;
    const editing = editId;
    input.value = '';
    if (editing !== null) {
      send({ type: 'edit', messageId: editing, text });
      editId = null;
      cancelCompose();
    } else post({ text });
    sendTyping(null);
    refreshComposer();
  });
  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing || coarse.matches) return;
    event.preventDefault();
    $('chat-form').requestSubmit();
  });
  input.addEventListener('input', () => {
    refreshComposer();
    if (!input.value.trim()) return sendTyping(null);
    if (Date.now() - lastTypingSent > 2000) sendTyping('typing');
    clearTimeout(typingIdle);
    typingIdle = setTimeout(() => sendTyping(null), 3000);
  });
  $('composing-cancel').addEventListener('click', cancelCompose);
  $('emoji-button').addEventListener('click', () => {
    openPicker($('emoji-button'), (emoji) => {
      input.setRangeText(emoji, input.selectionStart, input.selectionEnd, 'end');
      input.dispatchEvent(new Event('input'));
    });
  });

  // ---------- Photos ----------

  async function sendPhoto(file) {
    if (offline()) return;
    try {
      const data = await compressImage(file);
      if (editId !== null) cancelCompose();
      const text = input.value.trim();
      input.value = '';
      post({ text, attachment: { type: 'image', data } });
    } catch {
      notify('That photo could not be sent. Try a JPEG or PNG.');
    }
  }
  $('photo').addEventListener('change', (event) => {
    const [file] = event.target.files;
    event.target.value = '';
    if (file) sendPhoto(file);
  });
  input.addEventListener('paste', (event) => {
    const file = [...event.clipboardData.files].find((f) => f.type.startsWith('image/'));
    if (!file) return;
    event.preventDefault();
    sendPhoto(file);
  });

  // ---------- Voice messages ----------

  function showRecorder(on) {
    $('recorder').hidden = !on;
    $('chat-form').hidden = on;
  }

  function finishRecording(deliver) {
    const active = recording;
    if (!active) return;
    recording = null;
    clearInterval(active.timer);
    showRecorder(false);
    sendTyping(null);
    active.recorder.onstop = async () => {
      active.stream.getTracks().forEach((t) => t.stop());
      if (!deliver) return;
      const blob = new Blob(active.chunks, { type: active.recorder.mimeType });
      const data = (await readAsDataUrl(blob)).replace(/; /g, ';');
      if (data.length > MAX_ATTACHMENT) return notify('That recording is too long to send.');
      if (offline()) return;
      post({ attachment: { type: 'audio', data, duration: active.seconds() } });
    };
    if (active.recorder.state === 'inactive') active.recorder.onstop();
    else active.recorder.stop();
  }

  $('record').addEventListener('click', async () => {
    if (recording || offline()) return;
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
      return notify('Voice messages need a secure (https) address and a recent browser.');
    }
    $('record').disabled = true;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!isOpen()) return stream.getTracks().forEach((t) => t.stop());
      const mimeType = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus']
        .find((type) => MediaRecorder.isTypeSupported(type));
      const recorder = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 24000 });
      const started = Date.now();
      let stopped = 0;
      const active = {
        stream,
        recorder,
        chunks: [],
        seconds: () => ((stopped || Date.now()) - started) / 1000,
      };
      recorder.ondataavailable = (event) => active.chunks.push(event.data);
      const tick = () => {
        $('record-time').textContent = formatTime(active.seconds());
        // At the limit, stop listening but wait for the person to press Send.
        if (!stopped && active.seconds() >= MAX_RECORDING_S) {
          stopped = Date.now();
          recorder.stop();
          stream.getTracks().forEach((t) => t.stop());
          sendTyping(null);
        } else if (!stopped && Date.now() - lastTypingSent > 2000) sendTyping('recording');
      };
      recorder.start();
      recording = active;
      showRecorder(true);
      tick();
      active.timer = setInterval(tick, 500);
    } catch {
      notify('Could not use your microphone. Check the browser’s permission setting.');
    } finally {
      $('record').disabled = false;
    }
  });
  $('record-send').addEventListener('click', () => finishRecording(true));
  $('record-cancel').addEventListener('click', () => finishRecording(false));

  // ---------- Updates from the room ----------

  function wipe() {
    messages.clear();
    rows.clear();
    players.clear();
    list.replaceChildren();
    lastDay = '';
    pinnedId = null;
    receipts = {};
    myRead = 0;
    sentReceipt = { delivered: 0, read: 0 };
    drawPinned();
  }

  refreshComposer();

  return {
    clear: wipe,
    /** Called on leaving: stop the microphone and close anything open. */
    reset() {
      finishRecording(false);
      input.value = '';
      cancelCompose();
      closeMenus();
      this.setTyping({ state: null });
    },
    load(room) {
      wipe();
      myId = room.you.id;
      receipts = room.receipts;
      myRead = receipts[myId]?.read || 0;
      sentReceipt = { delivered: receipts[myId]?.delivered || 0, read: myRead };
      room.chat.forEach(append);
      pinnedId = room.pinned;
      drawPinned();
      toBottom();
      refreshUnread();
    },
    add(m) {
      const stick = m.from === myId || atBottom();
      append(m);
      if (m.from !== myId) this.setTyping({ state: null });
      if (stick) toBottom();
      refreshUnread();
    },
    update(id, changes) {
      const m = messages.get(id);
      if (!m) return;
      Object.assign(m, changes);
      if (changes.attachment !== undefined) players.delete(id);
      if (changes.deleted && (replyId === id || editId === id)) cancelCompose();
      const stick = atBottom();
      if (rows.has(id)) draw(m);
      if (stick) toBottom();
      drawPinned();
      refreshUnread();
    },
    setPinned(id) {
      pinnedId = id;
      drawPinned();
    },
    setReceipt({ id, delivered, read }) {
      receipts[id] = { delivered, read };
      // Only the ticks change, so leave the rest of each message alone.
      for (const m of messages.values()) {
        if (m.from === myId) rows.get(m.id)?.querySelector('.ticks')?.replaceWith(ticks(m));
      }
    },
    setTyping({ name, state }) {
      clearTimeout(typingShown);
      $('typing').textContent = state ? `${name} is ${state === 'recording' ? 'recording audio' : 'typing'}…` : '';
      if (state) typingShown = setTimeout(() => ($('typing').textContent = ''), 5000);
    },
    system(text) {
      const stick = atBottom();
      list.append(el('li', 'system', text));
      if (stick) toBottom();
    },
  };
}
