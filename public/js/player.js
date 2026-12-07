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
  const streamVideo = $('stream-video'); // the file as sent by the other person
  let remote = null; // their incoming tracks
  let capture = null; // our outgoing copy of the playing file
  let silentChecked = null;
  let reportedAt = -Infinity;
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
  const isAudioItem = (item) => item.kind === 'audio' || item.media === 'audio';
  /** True when the current item is a file that only the other person has. */
  const needsStream = () => {
    const item = current();
    return item?.kind === 'file' && !files.has(fileKey(item.src, item.fileSize));
  };
  const durationNow = () => adapter?.duration() || current()?.duration || 0;

  function showStream() {
    let tracks = [];
    if (needsStream()) {
      // A song must not wait for pictures that will never arrive.
      const wanted = isAudioItem(current()) ? [remote?.movieAudio] : [remote?.movie, remote?.movieAudio];
      tracks = wanted.filter(Boolean);
    }
    streamVideo.srcObject = tracks.length ? new MediaStream(tracks) : null;
    streamVideo.volume = Number($('volume').value);
  }

  /** While watching their file: show it once it arrives, and explain until then. */
  function followStream() {
    if (!needsStream()) return;
    const picture = streamVideo.videoWidth > 0;
    const sound = streamVideo.currentTime > 0;
    const soundOnly = isAudioItem(current());
    const arriving = soundOnly ? sound : picture;
    $('file-prompt').hidden = arriving;
    $('own-copy').hidden = !arriving;
    streamVideo.hidden = !arriving || soundOnly;
    $('audio-art').hidden = !arriving || !soundOnly;
    if (streamVideo.srcObject && streamVideo.paused) {
      streamVideo.play().catch((error) => {
        if (error.name === 'NotAllowedError') $('unblock').hidden = false;
      });
    }
  }

  /** The other person has no copy to measure, so tell them how long the file is. */
  function reportDuration() {
    const item = current();
    if (item?.kind !== 'file' || item.id !== loadedId || item.duration) return;
    if (video.readyState < 1 || !Number.isFinite(video.duration)) return;
    if (performance.now() - reportedAt < 3000) return;
    reportedAt = performance.now();
    // Some "video" files turn out to hold only sound; only this side can tell.
    send({ type: 'duration', itemId: item.id, duration: video.duration, soundOnly: video.videoWidth === 0 });
  }

  function trackName(track, i) {
    let language = '';
    try {
      if (track.language && track.language !== 'und') {
        language = new Intl.DisplayNames(['en'], { type: 'language' }).of(track.language);
      }
    } catch {
      language = track.language;
    }
    // "SoundHandler" is a placeholder that many MP4 files carry.
    const label = /handler/i.test(track.label) ? '' : track.label;
    return [language, label].filter(Boolean).join(' · ') || `Audio ${i + 1}`;
  }

  /**
   * Choosing the audio language of a file or link. Safari offers this; Chrome and
   * Edge only with an experimental setting, so otherwise explain how.
   */
  function refreshAudioChoice() {
    const item = current();
    const ours = Boolean(item) && item.kind !== 'youtube' && item.id === loadedId && video.readyState >= 1;
    const tracks = ours ? video.audioTracks : undefined;
    const select = $('audio-track');
    select.hidden = !(tracks?.length > 1);
    $('audio-help').hidden = !(ours && !tracks && item.kind === 'file');
    if (select.hidden) return select.replaceChildren();
    const labels = Array.from(tracks, trackName);
    if (labels.join() !== Array.from(select.options, (o) => o.text).join()) {
      select.replaceChildren(...labels.map((label, i) => new Option(label, i)));
    }
    const enabled = Array.from(tracks).findIndex((t) => t.enabled);
    if (enabled >= 0 && document.activeElement !== select) select.value = String(enabled);
  }

  $('audio-track').addEventListener('change', (event) => {
    const chosen = Number(event.target.value);
    Array.from(video.audioTracks || []).forEach((track, i) => (track.enabled = i === chosen));
    event.target.blur();
  });
  $('audio-help').addEventListener('click', () => {
    alert(
      'This browser does not let websites switch audio tracks.\n\n' +
        'Chrome or Edge on a computer: open chrome://flags/#enable-experimental-web-platform-features, ' +
        'set it to Enabled, relaunch, then open the file again.\n\n' +
        'Or open the file in Safari.',
    );
  });

  /** Browsers cannot decode some soundtracks (Dolby in .mkv files, for example). */
  function checkSound() {
    const item = current();
    if (item?.kind !== 'file' || item.id !== loadedId || silentChecked === item.id) return;
    if (video.currentTime < 1 || video.paused || video.webkitAudioDecodedByteCount === undefined) return;
    if (adapter && performance.now() < settleUntil) return;
    silentChecked = item.id;
    if (video.webkitAudioDecodedByteCount === 0) {
      $('sound-warning').hidden = false;
    }
  }

  function showError(message) {
    $('player-error').textContent = message;
    $('player-error').hidden = false;
    $('unblock').hidden = true;
    $('shield').hidden = true;
  }

  function reportEnded(itemId) {
    if (endedSent === itemId || current()?.id !== itemId || !state.playing) return;
    // A stale "ended" right after a seek backwards must not skip the item.
    const duration = durationNow();
    if (duration && expectedPosition(state, serverNow()) < duration - 3) return;
    endedSent = itemId;
    send({ type: 'ended', itemId, position: duration });
  }

  function unload() {
    generation += 1;
    adapter?.destroy();
    adapter = null;
    loadedId = null;
    reportedAt = -Infinity;
    capture?.getTracks().forEach((track) => track.stop());
    capture = null;
    streamVideo.srcObject = null;
    streamVideo.hidden = true;
    for (const id of ['shield', 'audio-art', 'file-prompt', 'own-copy', 'sound-warning', 'player-error', 'unblock']) {
      $(id).hidden = true;
    }
  }

  async function load(item) {
    unload();
    const mine = generation;
    const isAudio = isAudioItem(item);
    if (needsStream()) {
      $('file-title').textContent = `Waiting for ${item.addedBy}’s ${isAudio ? 'song' : 'video'}…`;
      $('file-wanted').textContent = `${item.src} (${(item.fileSize / 1048576).toFixed(1)} MB)`;
      $('file-prompt').hidden = false;
      $('audio-title').textContent = item.title;
      showStream();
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
    const duration = durationNow();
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
    const duration = durationNow();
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
  $('volume').addEventListener('input', (e) => {
    adapter?.volume(Number(e.target.value));
    streamVideo.volume = Number(e.target.value);
  });
  streamVideo.addEventListener('click', togglePlay);
  $('unblock').addEventListener('click', () => {
    $('unblock').hidden = true;
    blockedSince = 0;
    adapter?.play()?.catch(() => ($('unblock').hidden = false));
    if (streamVideo.srcObject) streamVideo.play().catch(() => ($('unblock').hidden = false));
  });
  video.addEventListener('ended', () => reportEnded(loadedId));
  video.addEventListener('loadedmetadata', () => {
    const item = current();
    reportDuration();
    sync(true);
  });
  video.addEventListener('error', () => {
    if (video.getAttribute('src')) {
      showError('This link or file cannot be played. Use a direct video or audio file (MP4, WebM, MP3).');
    }
  });

  setInterval(() => {
    sync();
    followStream();
    refreshAudioChoice();
    reportDuration();
    checkSound();
    render();
  }, 500);

  return {
    needsStream,
    /** Explains what the wait for the other person's file depends on. */
    setHint(text) {
      if ($('file-hint').textContent !== text) $('file-hint').textContent = text;
    },
    setRemote(tracks) {
      remote = tracks;
      if (needsStream()) showStream();
    },
    /** The playing file as live tracks, for sending to the other person. */
    movieTracks() {
      const item = current();
      if (item?.kind !== 'file' || item.id !== loadedId || video.readyState < 1) return null;
      const start = video.captureStream || video.mozCaptureStream;
      if (!start) return { unsupported: true };
      capture ??= start.call(video);
      const live = (list) => list.find((track) => track.readyState === 'live') || null;
      const movie = live(capture.getVideoTracks());
      if (movie) movie.contentHint = 'motion';
      return { movie, movieAudio: live(capture.getAudioTracks()) };
    },
    apply(next) {
      const changedItem = next.current?.id !== state?.current?.id;
      const foundSoundOnly = !changedItem && next.current?.media === 'audio' && state.current?.media !== 'audio';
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
        if (foundSoundOnly) {
          if (needsStream()) showStream();
          else if (item.id === loadedId) $('audio-art').hidden = false;
        }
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
