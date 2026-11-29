// Voice, camera and screen sharing, sent directly between the two browsers.
//
// The connection always carries a fixed set of slots. Turning something on or off
// only swaps the track in its slot, so the two sides never need to renegotiate
// (and can never collide while doing so).

// `movie` carries a file opened by one person to the other.
const SLOTS = ['mic', 'cam', 'screen', 'screenAudio', 'movie', 'movieAudio'];
const KINDS = {
  mic: 'audio', cam: 'video', screen: 'video', screenAudio: 'audio', movie: 'video', movieAudio: 'audio',
};
// Films and music need far more than the defaults meant for calls.
const MAX_BITRATE = { movie: 4_000_000, movieAudio: 160_000 };

export function createCall({ sendSignal, onRemote, onState }) {
  const local = Object.fromEntries(SLOTS.map((slot) => [slot, null]));
  let iceServers = [];
  let pc = null;
  let senders = {};
  let pendingCandidates = [];
  let initiator = false;
  let chain = Promise.resolve(); // handle signalling messages strictly in order

  function close() {
    pc?.close();
    pc = null;
    senders = {};
    pendingCandidates = [];
    onRemote(null);
  }

  function create() {
    close();
    const connection = new RTCPeerConnection({ iceServers });
    pc = connection;
    connection.onicecandidate = ({ candidate }) => candidate && sendSignal({ candidate });
    connection.onconnectionstatechange = () => {
      if (pc !== connection) return;
      onState(connection.connectionState);
      if (connection.connectionState === 'connected') raiseBitrates();
      if (connection.connectionState === 'failed' && initiator) {
        enqueue(async () => {
          await connection.setLocalDescription(await connection.createOffer({ iceRestart: true }));
          sendSignal({ description: connection.localDescription });
        });
      }
    };
    return connection;
  }

  /** Binds our tracks to the transceivers and exposes the partner's. */
  async function attach() {
    const transceivers = pc.getTransceivers();
    const remote = {};
    await Promise.all(
      SLOTS.map(async (slot, i) => {
        const transceiver = transceivers[i];
        if (!transceiver) return; // the other side is running an older page
        senders[slot] = transceiver.sender;
        remote[slot] = transceiver.receiver.track;
        await transceiver.sender.replaceTrack(local[slot]);
      }),
    );
    onRemote(remote);
  }

  /** Only possible once the two sides have agreed on the connection. */
  async function raiseBitrates() {
    for (const [slot, maxBitrate] of Object.entries(MAX_BITRATE)) {
      const parameters = senders[slot]?.getParameters();
      if (!parameters?.encodings?.length) continue;
      parameters.encodings[0].maxBitrate = maxBitrate;
      await senders[slot].setParameters(parameters).catch(() => {});
    }
  }

  function enqueue(task) {
    chain = chain.then(task).catch((error) => console.warn('Call setup failed:', error));
  }

  async function flushCandidates() {
    for (const candidate of pendingCandidates.splice(0)) {
      await pc.addIceCandidate(candidate).catch(() => {});
    }
  }

  return {
    local,
    configure(servers) {
      iceServers = servers;
    },
    /** The person already in the room starts the connection when the other arrives. */
    start() {
      initiator = true;
      enqueue(async () => {
        create();
        for (const slot of SLOTS) pc.addTransceiver(KINDS[slot], { direction: 'sendrecv' });
        await attach();
        await pc.setLocalDescription(await pc.createOffer());
        sendSignal({ description: pc.localDescription });
      });
    },
    /** The person who just arrived waits for that offer. */
    wait() {
      initiator = false;
      enqueue(async () => close());
    },
    stop() {
      enqueue(async () => close());
    },
    signal({ description, candidate }) {
      enqueue(async () => {
        if (description?.type === 'offer') {
          // A repeat offer on a live connection is an ICE restart.
          const fresh = !pc || pc.signalingState !== 'stable' || !pc.remoteDescription;
          const early = pc ? [] : pendingCandidates.splice(0);
          if (fresh) create();
          pendingCandidates.push(...early);
          await pc.setRemoteDescription(description);
          for (const transceiver of pc.getTransceivers()) transceiver.direction = 'sendrecv';
          await attach();
          await pc.setLocalDescription(await pc.createAnswer());
          sendSignal({ description: pc.localDescription });
          await flushCandidates();
        } else if (description?.type === 'answer' && pc) {
          await pc.setRemoteDescription(description);
          await flushCandidates();
        } else if (candidate) {
          if (pc?.remoteDescription) await pc.addIceCandidate(candidate).catch(() => {});
          else pendingCandidates.push(candidate);
        }
      });
    },
    async setTrack(slot, track) {
      local[slot] = track;
      await senders[slot]?.replaceTrack(track).catch(() => {});
    },
  };
}
