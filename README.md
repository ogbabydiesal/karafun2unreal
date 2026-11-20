# KaraFun OSC

Sends an OSC message over UDP whenever something happens in the KaraFun desktop
app: play, pause, Next, a new song, a song ending. The messages go to Max,
which relays them to Unreal Engine.

```
KaraFun  ──►  KaraFun OSC  ──UDP/OSC──►  Max [udpreceive]  ──►  Unreal
```

## Running it

**The exe:** double-click `KaraFunOSC.exe`.

**From source** (needs [Node.js](https://nodejs.org) 22 or newer):

```
node app.js
```

Either way:

- A console window opens. **Keep it open.** Closing it stops the messages.
- A settings window opens. If you close it, run the exe again to reopen it,
  or browse to http://127.0.0.1:47800.
- KaraFun can be started before or after. The status pill turns green
  ("Connected to KaraFun") once it's found. If KaraFun is closed and reopened,
  it reconnects on its own.

## Building the exe

From this folder, run:

```
build.cmd
```

It writes `dist\KaraFunOSC.exe` (~85 MB, since it contains Node.js). The first
build needs internet access to download `postject`, the tool that packs the app
into the exe. Copy the exe anywhere. It saves its settings in
`karafun-osc.config.json` next to itself.

## The settings window

- **Now playing:** the current song and playback state. This stays empty until
  the first song change after connecting.
- **Send to:** IP address and UDP port of the machine running Max. Use
  `127.0.0.1` if Max is on this computer. The port must match the number in
  Max's `[udpreceive]`. The default is `7400`.
- **Messages:** switch each message on or off and change its OSC address.
  Addresses must start with `/`. **Test** sends that message right away with
  sample values, so you can check the Max side without touching KaraFun.
- **Activity:** every message sent (`osc`), test sends (`test`), and
  connection notes (`info`).

Changes save and apply as soon as you make them.

## Messages

Default addresses. All of them can be renamed or turned off in the settings
window.

| Address | Arguments | Sent when |
|---|---|---|
| `/karafun/play` | none | Playback starts or resumes |
| `/karafun/pause` | none | Playback is paused |
| `/karafun/next` | none | **Next** is pressed, in the KaraFun window or on the phone remote |
| `/karafun/track` | `title` `artist` `id` (strings) | A new song becomes current, for any reason |
| `/karafun/finished` | none | A song plays all the way to the end |
| `/karafun/state` | `idle` / `loading` / `ready` / `playing` / `paused` | Any playback state change |

### What a typical session sends

Queue a song and it starts:

```
/karafun/track "Africa" "Weezer" "f4148254-…"
/karafun/state "loading"
/karafun/state "ready"
/karafun/state "playing"
/karafun/play
```

Pause, then resume:

```
/karafun/state "paused"
/karafun/pause
/karafun/state "playing"
/karafun/play
```

Press **Next**:

```
/karafun/next
/karafun/track "Take on Me" "Weezer" "fbb2ad20-…"
/karafun/state "loading" … "playing"
/karafun/play
```

A song ends on its own and the next one starts:

```
/karafun/finished
/karafun/state "idle"
/karafun/track "No Scrubs" "Weezer" "65b6502a-…"
/karafun/state "loading" … "playing"
/karafun/play
```

So `/karafun/next` only means someone *skipped*. `/karafun/track` means "a new
song is on", whether it was skipped to or followed naturally.

## Receiving in Max

```
[udpreceive 7400]
|
[route /karafun/play /karafun/pause /karafun/next /karafun/track /karafun/finished /karafun/state]
 |        |         |        |                 |           |
 bang     bang      bang     [unpack s s s]    bang        [sel playing paused idle …]
                              |   |   |
                          title artist id
```

- Messages with no arguments come out of `[route]` as a `bang`.
- `/karafun/track` comes out as a three-item list. Use `[unpack s s s]` for
  title, artist and id.
- To forward to Unreal, send from Max with `[udpsend <unreal-ip> <port>]`,
  using the address and port Unreal's OSC server listens on.

If you renamed an address in the settings window, use the new name in `[route]`.

## Troubleshooting

| Problem | Fix |
|---|---|
| Status says "KaraFun is not running" | Start KaraFun. It's picked up within a few seconds. |
| Status is green but Max gets nothing | Check IP and port in **Send to**, press **Test**, and make sure Max's `[udpreceive]` uses the same port. |
| Sending to another computer doesn't arrive | Allow `KaraFunOSC.exe` (or `node.exe`) through Windows Firewall, and allow UDP in on the Max machine. |
| "Hook failed (KaraFun may have updated)" | A KaraFun update changed its internals. The hook in `app.js` needs updating. |
| Window says "KaraFun OSC is not running" | The console window was closed. Start the exe again. |

## How it works

KaraFun's only network traffic is one encrypted (TLS) connection to its cloud,
so capturing packets can't show playback. Instead, KaraFun OSC:

1. Turns on the Node.js debugger (the "inspector") inside the running KaraFun.
   KaraFun is an Electron app and allows this. The debugger listens on
   `127.0.0.1:9229`, which other computers can't reach.
2. Wraps KaraFun's internal event bus and its handler for the Next button, so
   playback events are reported back over that connection.
3. Turns those events into OSC messages and sends them over UDP.

Nothing is installed and no KaraFun files are changed. The hook disappears when
KaraFun closes. While KaraFun is running, the debugger port stays open to local
programs on this computer.
