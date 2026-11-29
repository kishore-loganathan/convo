// Plays the room's current item and keeps it in step with the server clock.
// The server state is the only source of truth: buttons send requests, and the
// local player follows whatever state comes back. That way there are no echo loops.

import { expectedPosition, formatTime } from './shared.js';

const $ = (id) => document.getElementById(id);

let youtubeApi;
function loadYouTubeApi() {
  youtubeApi ??= new Promise((resolve, reject) => {
    window.onYouTubeIframeAPIReady = () => resolve(window.YT);
    const script = document.createElement('script');
    script.src = 'https://www.youtube.com/iframe_api';
    script.onerror = () => {
      youtubeApi = undefined;
      script.remove();
      reject(new Error('YouTube could not be loaded.'));
    };
    document.head.append(script);
  });
  return youtubeApi;
}

/** Wraps <video> and the YouTube player behind one small interface. */
function html5Adapter(video, src) {
  video.src = src;
  video.hidden = false;
  return {
    ready: () => video.readyState >= 1,
    time: () => video.currentTime,
    duration: () => (Number.isFinite(video.duration) ? video.duration : 0),
    seek: (t) => (video.currentTime = t),
    play: () => video.play(),
    pause: () => video.pause(),
    paused: () => video.paused,
    busy: () => video.seeking || video.readyState < 3,
    rate: (r) => (video.playbackRate = r),
    volume: (v) => (video.volume = v),
    destroy() {
      video.pause();
      video.removeAttribute('src');
      video.load();
      video.playbackRate = 1;
      video.hidden = true;
    },
  };
}

async function youtubeAdapter(videoId, { onEnded, onTitle, onError }) {
  const YT = await loadYouTubeApi();
  const wrap = $('youtube-wrap');
  const target = document.createElement('div');
  wrap.replaceChildren(target);
  wrap.hidden = false;
  let ready = false;
  const player = await new Promise((resolve) => {
    const p = new YT.Player(target, {
      videoId,
      width: '100%',
      height: '100%',
      playerVars: { controls: 0, disablekb: 1, playsinline: 1, rel: 0, fs: 0 },
      events: {
        onReady: () => {
          ready = true;
          resolve(p);
        },
        onStateChange: ({ data }) => {
          const title = p.getVideoData?.().title;
          if (title) onTitle(title);
          if (data === YT.PlayerState.ENDED) onEnded();
        },
        onError: () => {
          onError('YouTube will not play this video here. Its owner may have turned off embedding.');
          resolve(p);
        },
      },
    });
  });
  const state = () => (ready ? player.getPlayerState() : -1);
  return {
    ready: () => ready,
    time: () => player.getCurrentTime?.() || 0,
    duration: () => player.getDuration?.() || 0,
    seek: (t) => player.seekTo(t, true),
    // YouTube returns no promise, unlike <video>.play().
    play: () => void player.playVideo(),
    pause: () => player.pauseVideo(),
    paused: () => state() !== YT.PlayerState.PLAYING && state() !== YT.PlayerState.BUFFERING,
    busy: () => state() === YT.PlayerState.BUFFERING,
    rate: () => {},
    volume: (v) => player.setVolume(v * 100),
    destroy() {
      player.destroy();
      wrap.replaceChildren();
      wrap.hidden = true;
    },
  };
}

export function createPlayer({ send, serverNow }) {
  const video = $('video');
  const seekBar = $('seek');
  let state = null;
  let adapter = null;
  let loadedId = null;
  let generation = 0;
  let scrubbing = false;
  let endedSent = null;
  let settleUntil = 0; // give the player a moment after a seek before judging drift
  let blockedSince = 0;
  const files = new Map(); // "name|size" -> object URL of a file chosen on this device

  const fileKey = (name, size) => `${name}|${size}`;
  const current = () => state?.current;

  function showError(message) {
    $('player-error').textContent = message;
    $('player-error').hidden = false;
    $('unblock').hidden = true;
    $('shield').hidden = true;
  }

  function reportEnded(itemId) {
    if (endedSent === itemId || current()?.id !== itemId || !state.playing) return;
    // A stale "ended" right after a seek backwards must not skip the item.
    const duration = adapter?.duration() || 0;
    if (duration && expectedPosition(state, serverNow()) < duration - 3) return;
    endedSent = itemId;
    send({ type: 'ended', itemId, position: duration });
  }

  function unload() {
    generation += 1;
    adapter?.destroy();
    adapter = null;
    loadedId = null;
    for (const id of ['shield', 'audio-art', 'file-prompt', 'player-error', 'unblock']) {
      $(id).hidden = true;
    }
  }

  async function load(item) {
    unload();
    const mine = generation;
    const isAudio = item.kind === 'audio' || item.media === 'audio';
    if (item.kind === 'file' && !files.has(fileKey(item.src, item.fileSize))) {
      $('file-wanted').textContent =
        `${item.src} (${(item.fileSize / 1048576).toFixed(1)} MB). The file stays on your device.`;
      $('file-prompt').hidden = false;
      return;
    }
    loadedId = item.id;
    if (isAudio) {
      $('audio-title').textContent = item.title;
      $('audio-art').hidden = false;
    }
    try {
      let next;
      if (item.kind === 'youtube') {
        next = await youtubeAdapter(item.src, {
          onEnded: () => mine === generation && reportEnded(item.id),
          onTitle: (title) => {
            if (mine === generation && current().title !== title) {
              send({ type: 'title', itemId: item.id, title });
            }
          },
          onError: (message) => mine === generation && showError(message),
        });
        if (mine !== generation) return next.destroy(); // replaced while loading
        $('shield').hidden = false;
      } else {
        const src = item.kind === 'file' ? files.get(fileKey(item.src, item.fileSize)) : item.src;
        next = html5Adapter(video, src);
      }
      adapter = next;
      adapter.volume(Number($('volume').value));
      settleUntil = 0;
      blockedSince = 0;
    } catch (error) {
      if (mine === generation) showError(error.message);
    }
  }

  function sync(force = false) {
    const item = current();
    if (!item || !adapter || item.id !== loadedId || !adapter.ready()) return;
    const duration = adapter.duration();
    let target = expectedPosition(state, serverNow());
    if (duration && target >= duration - 0.25) {
      if (state.playing) return reportEnded(item.id);
      target = duration;
    }
    const now = performance.now();
    const drift = adapter.time() - target;

    if (force || (!adapter.busy() && now > settleUntil)) {
      const limit = force ? 0.3 : state.playing ? 1.5 : 0.5;
      if (Math.abs(drift) > limit) {
        adapter.seek(target);
        settleUntil = now + 2000;
        adapter.rate(1);
      } else {
        // Small drift: nudge the speed instead of jumping.
        const nudge = state.playing && Math.abs(drift) > 0.15;
        adapter.rate(nudge ? 1 - Math.sign(drift) * 0.05 : 1);
      }
    }

    if (state.playing && adapter.paused()) {
      blockedSince ||= now;
      adapter.play()?.catch((error) => {
        if (error.name === 'NotAllowedError') $('unblock').hidden = false;
      });
      // YouTube gives no rejection when autoplay is blocked, so time it out.
      if (item.kind === 'youtube' && now - blockedSince > 3000 && $('player-error').hidden) {
        $('unblock').hidden = false;
        $('shield').hidden = true;
      }
    } else {
      blockedSince = 0;
      if (!adapter.paused() && !$('unblock').hidden) {
        $('unblock').hidden = true;
        $('shield').hidden = item.kind !== 'youtube';
      }
      if (!state.playing && !adapter.paused()) adapter.pause();
    }
  }

  function render() {
    const item = current();
    const duration = adapter?.duration() || 0;
    const position = item ? Math.min(expectedPosition(state, serverNow()), duration || Infinity) : 0;
    $('play').disabled = !item;
    $('play').textContent = state?.playing ? '⏸' : '▶';
    $('play').setAttribute('aria-label', state?.playing ? 'Pause' : 'Play');
    $('next').disabled = !item || !state.queue.length;
    seekBar.disabled = !duration;
    seekBar.max = duration;
    if (!scrubbing) seekBar.value = position;
    $('time').textContent = formatTime(scrubbing ? Number(seekBar.value) : position);
    $('duration').textContent = formatTime(duration);
    $('disc').classList.toggle('spinning', Boolean(state?.playing));
  }

  function togglePlay() {
    const item = current();
    if (!item) return;
    const duration = adapter?.duration() || 0;
    let position = expectedPosition(state, serverNow());
    if (duration && position >= duration - 0.5) position = state.playing ? duration : 0;
    endedSent = null;
    send({ type: state.playing ? 'pause' : 'play', itemId: item.id, position });
  }

  $('play').addEventListener('click', togglePlay);
  $('shield').addEventListener('click', togglePlay);
  video.addEventListener('click', togglePlay);
  $('next').addEventListener('click', () => send({ type: 'next', itemId: current()?.id }));
  seekBar.addEventListener('input', () => (scrubbing = true));
  seekBar.addEventListener('change', () => {
    scrubbing = false;
    endedSent = null;
    if (current()) send({ type: 'seek', itemId: current().id, position: Number(seekBar.value) });
  });
  $('volume').addEventListener('input', (e) => adapter?.volume(Number(e.target.value)));
  $('unblock').addEventListener('click', () => {
    $('unblock').hidden = true;
    blockedSince = 0;
    adapter?.play()?.catch(() => ($('unblock').hidden = false));
  });
  video.addEventListener('ended', () => reportEnded(loadedId));
  video.addEventListener('loadedmetadata', () => sync(true));
  video.addEventListener('error', () => {
    if (video.getAttribute('src')) {
      showError('This link or file cannot be played. Use a direct video or audio file (MP4, WebM, MP3).');
    }
  });

  setInterval(() => {
    sync();
    render();
  }, 500);

  return {
    apply(next) {
      const changedItem = next.current?.id !== state?.current?.id;
      state = next;
      const item = current();
      $('empty').hidden = Boolean(item);
      $('now-playing').textContent = item ? `${item.title} · added by ${item.addedBy}` : '';
      if (changedItem) {
        endedSent = null;
        if (item) load(item);
        else unload();
      } else {
        if (item) $('audio-title').textContent = item.title;
        sync(true);
      }
      render();
    },
    /** Remembers a file chosen on this device and returns its description. */
    addFile(file) {
      const key = fileKey(file.name.slice(0, 200).trim(), file.size);
      if (!files.has(key)) files.set(key, URL.createObjectURL(file));
      return {
        kind: 'file',
        src: file.name.slice(0, 200).trim(),
        fileSize: file.size,
        media: file.type.startsWith('audio/') ? 'audio' : 'video',
      };
    },
    /** Called when this person picks their copy of the file their partner opened. */
    matchFile(file) {
      const item = current();
      if (item?.kind !== 'file') return false;
      if (file.size !== item.fileSize) return false;
      files.set(fileKey(item.src, item.fileSize), URL.createObjectURL(file));
      load(item);
      return true;
    },
    stop() {
      state = null;
      unload();
    },
  };
}
