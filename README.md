# Convo

A private room for two people to watch movies, listen to songs and share their screens.

## Run

```bash
npm install
npm start          # http://localhost:3000
npm test
```

To try it alone, open the invite link in a second tab.

## What it does

| Feature | How |
| --- | --- |
| Private room | 8-character code or invite link, two people at most |
| Accept or decline | The first person is let in; the next one waits until they are accepted |
| Watch together | YouTube links and direct video links, with play, pause and seek kept in step |
| Listen together | YouTube and direct audio links, with a shared queue |
| Local files | One person opens a file and it is sent live to the other. Nothing is uploaded to the server |
| Screen sharing | Sent directly between the two browsers |
| Voice and video | Microphone and camera toggles |
| Chat | Replies, emoji reactions, edit, delete, pin, photos, voice messages, typing and read ticks |
| Reactions | Emoji that float over the movie |

## Limits

- Sending a file works from Chrome, Edge or Firefox, not iPhone or Safari. The sender must keep the page open and in front. Quality depends on their upload speed; if both have the file, **Use my copy** avoids that.
- Browsers cannot decode every format. Dolby audio (common in `.mkv` files) plays silently. Convert it with `ffmpeg -i in.mkv -c:v copy -c:a aac -ac 2 out.mp4`.
- Netflix, Prime Video, Hotstar and similar services are copy protected: sharing them usually shows a black picture.
- Screen sharing needs a computer. Phone browsers can watch a shared screen but not share one.
- Screen **sound** is most reliable in Chrome or Edge when sharing a tab with "Share tab audio" ticked.
- The last 200 messages are kept. Older photos and voice messages are dropped to save memory.
- Rooms live in memory. Restarting the server clears them, and empty rooms expire after 6 hours. Run one server instance only.
- The first person into an empty room needs no approval. A newcomer to an empty room starts fresh, without the earlier chat or queue.
- Someone already accepted can refresh or reconnect without asking again. Pressing **Leave** ends that.

## Put it online

### Vercel (website) and Render (room server)

Vercel serves the static page; Render runs the long-lived WebSocket server.

1. Render: **New > Blueprint**, pick this repository. [render.yaml](render.yaml) sets everything up.
2. Copy the service address, for example `https://convo-xxxx.onrender.com`.
3. Point the website at it and redeploy:

   ```bash
   vercel env add SERVER_URL production   # paste the Render address
   vercel deploy --prod
   ```

If the website's address changes, update `ALLOWED_ORIGINS` on Render to match.
On Render's free plan the server sleeps when idle: the first visit takes about a minute,
and rooms are cleared. The Render address also serves the whole site by itself.

### Your own server

Browsers allow the camera, microphone and screen sharing only on `https://` (or `localhost`).
Run the app behind a reverse proxy that provides TLS and forwards WebSockets. With Caddy:

```
room.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

```bash
docker build -t convo .
docker run -d --restart unless-stopped -p 127.0.0.1:3000:3000 convo
```

### TURN server

Calls and screen sharing connect directly using a public STUN server. On some mobile and office
networks a direct connection is impossible, and you need a TURN relay (for example
[coturn](https://github.com/coturn/coturn)):

| Variable | Example |
| --- | --- |
| `PORT` | `3000` |
| `ALLOWED_ORIGINS` | `https://site.example.com` (only if the page is hosted elsewhere) |
| `STUN_URL` | `stun:stun.l.google.com:19302` |
| `TURN_URL` | `turn:turn.example.com:3478` (comma-separated for several) |
| `TURN_USERNAME` | |
| `TURN_PASSWORD` | |

These credentials are sent to everyone who joins a room, so use ones dedicated to this app.

## Layout

```
server.js           HTTP files and WebSocket
lib/rooms.js        room state and message protocol
lib/chat.js         chat messages
public/js/chat.js   chat window
public/js/app.js    page, connection, chat, devices
public/js/player.js synced playback
public/js/call.js   WebRTC call and screen share
public/js/shared.js code used by browser and server
```
