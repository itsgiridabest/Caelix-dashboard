# Caelix Mission Control

A featherweight mission console for the **Arduino UNO Q** (Qualcomm QRB2210 + STM32U585):
seven pages of live telemetry, a local assistant that can act on the board, an automation
engine, network inventory, and the outside world next to it. No frameworks, no build step,
one Python file on the board.

## Pages

| Page | What lives there |
| --- | --- |
| **Overview** | Vitals gauges, trend chart, system card, world clocks, companion, activity feed, weather, news wire, markets |
| **Assistant** | Chat with the local agent, routines, generated insights, achievements |
| **Telemetry** | Six-hour history chart, threshold alerts, per-core bars, network throughput, the LED matrix, CSV export |
| **Cyber** | ARP device inventory, radio signal, latency, TCP retransmits, DNS resolver, socket counts, security timeline |
| **Terminal** | Dashboard command line, system log tail, process table, WebAudio soundboard |
| **Integrations** | NASA APOD, live ISS ground track, GitHub activity, radio streams, an almanac |
| **Settings** | Themes, accent, units, widget visibility, weather location, time zones, GitHub user, refresh rate, storage |

## Layout, including a vertical monitor

Everything sits on one fluid column system: each panel asks for one to four columns, and
the page decides how many columns exist right now.

| Window width | Columns |
| --- | --- |
| under 520 px | 1 |
| 520 - 880 px | 2 |
| 880 - 1360 px | 3 |
| 1360 px and up | 4 |

A 1080x1920 vertical monitor lands on **three** columns; a phone lands on one; a wide
laptop on four. It recomputes on resize and rotation, no reload.

Manual control, in **Settings -> Layout**:

- **auto / portrait / compact / wide** - pin the column count instead of following the
  window (portrait = 3, compact = 2, wide = 4).
- **tight / normal / roomy** - density: gap, panel padding and page edge together.
- **Per widget width** - the box in the widget list cycles `auto, 1x, 2x, 3x, 4x`; the
  switch hides the widget. Values are clamped to the current column count, so a layout
  built for portrait still works when you rotate.
- **Reorder** - drag a panel by its title (desktop); order is stored per page.

Layout, widget sizes, order, theme and toggles all persist in `localStorage`.

## The assistant is local

There is no cloud model, no API key and no token bill. The assistant is a deterministic
rules engine over the history buffer this browser already keeps, which is why it can answer
"analyse the last hour and tell me if anything unusual happened" with real numbers:

- **Analysis** - three-sigma outlier scan on CPU, temperature swing detection, memory trend
  comparison between half-hours.
- **Daily summary** - averages, peaks, uptime, event and achievement counts, and a verdict.
- **Diagnostics** - reads temperature, memory, swap and storage and explains what is wrong.
- **Actions** - matrix frames, theme changes, alert toggles, DNS lookups, CSV export, and
  reboot / power-off through `api/control` when the server allows it.
- **Voice** - uses the browser's own `SpeechRecognition` when it exists; the mic button
  hides itself when it does not.
- **Routines** - "temp above 75 -> chime", "every 15 min -> matrix wave". They run in the
  browser on each sample, with a one-minute cooldown per rule.

## Efficiency, since it runs on 4 GB

- **Zero dependencies.** Vanilla JS + CSS, no npm, no pip, no build step. About 210 KB of
  unminified HTML/CSS/JS in total, and nothing is fetched until you open a page.
- The server is **~30 MB RSS**, one thread, and samples `/proc` only when a request arrives.
- The systemd unit caps it at **25 % of one core and 128 MB**.
- Everything client-side is **bounded**: 2 160 history points (six hours at ten seconds),
  220 activity rows, 60 chat messages, 300 terminal lines, one 140 ms timer for the matrix
  backdrop, and history is only written to `localStorage` every twelve seconds.
- Charts redraw only for the page you are looking at.

## Themes

Default is **Cream** - warm paper ground, near-black ink, one clay accent, taken from
Figma's own palette pages (Vanilla Bean `#EDE8D0` / `#C9C5B1` / `#787569`, ink `#2B2B2B`,
accent `#BB6C43`). Four alternates: Graphite `#000000`, Sage `#E6E6E6`, Walnut `#EBEFEE`,
Olive `#3A423B`. Plus five accent overrides and a matrix-backdrop mode.

## Outside data (no keys)

| Source | Used for |
| --- | --- |
| Open-Meteo | Weather, geocoding |
| HN Algolia / GitHub API | News wire, Arduino commits |
| CoinGecko | BTC / ETH / SOL |
| NASA `DEMO_KEY` | Astronomy picture of the day |
| wheretheiss.at | ISS ground position |
| SomaFM | Radio streams |
| `/proc` on the board | Everything in Cyber |

Every payload is cached, so a reload paints instantly and an offline board still shows the
last known values. Weather refreshes every 10 minutes, the wire every 5, quotes every 2,
the ISS every 30 seconds - and only while the tab is visible.

Caveats: geolocation only exists on HTTPS or localhost (use the city field on the board
over `http://192.168.x.x`); CoinGecko rate-limits; NASA's demo key is rate-limited by
design. Each panel says so rather than inventing numbers.

## Run it

```bash
python3 server.py --port 8080      # anywhere with Python 3.9+
```

On the board:

```bash
git clone <your-repo> ~/caelix && cd ~/caelix
python3 server.py --host 0.0.0.0 --port 8080 --mcu /dev/ttyACM0
```

Then browse to `http://<board-ip>:8080/`. As a service:

```bash
sudo cp deploy/caelix.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now caelix
```

### Flags

| Flag | Default | Meaning |
| --- | --- | --- |
| `--host` | `0.0.0.0` | Bind address |
| `--port` | `8080` | Port |
| `--mcu` | none | Serial device for the MCU link |
| `--baud` | `115200` | MCU baud rate |
| `--log-file` | auto | File for the Log panel |
| `--allow-control` | off | Enables reboot, power off and process kill |
| `--verbose` | off | Log each request |

**Leave `--allow-control` off** unless the network is trusted: with it on, anyone who can
reach the port can reboot the board or kill processes.

### API

| Route | Returns |
| --- | --- |
| `GET /api/system` | CPU, memory, temperature, disk, network, top processes, MCU state |
| `GET /api/logs?limit=` | Tail of the log file, classified |
| `GET /api/net` | ARP table, radio signal, socket counts, TCP retransmits (cached 5 s) |
| `GET /api/dns?name=` | Resolved addresses with timing |
| `GET /api/ping` | Round-trip probe for the latency readout |
| `POST /api/mcu` | `{matrix, brightness}` |
| `POST /api/control` | `{action, pid}` - needs `--allow-control` |

## MCU link

`firmware/caelix_mcu/caelix_mcu.ino` runs on the STM32U585 side:

```
host -> mcu   B<0-100>        brightness
              M<104 chars>    frame, row major, 13 x 8, '1' lit
              P               ping
mcu -> host   T,<ms>,<a0>,<a1>,<tempC>    telemetry, 500 ms
              A,<frames>                  frame ack
```

Only `setPixel()`, `showFrame()` and `applyBrightness()` are board specific - fill those in
with your core's matrix API and the rest works as is.

## Files

```
index.html              pages and panels
assets/app.css          themes, layout, components
assets/app.js           board polling, charts, matrix, process table, log
assets/extras.js        weather, wire, markets, settings persistence
assets/shell.js         routing, activity bus, history, clocks, widgets, achievements, pet
assets/ai.js            assistant, terminal, routines
assets/world.js         cyber, APOD, ISS, GitHub, radio, almanac, soundboard
server.py               stdlib HTTP server, metrics, net probe, serial bridge
firmware/caelix_mcu/    MCU sketch
deploy/caelix.service   systemd unit
```

## Notes

- Keyboard: `F` fullscreen, `T` next theme, `Esc` closes things, `1`-`7` switch pages.
- Without `server.py` the page runs its own simulation, marked `demo`; weather, wire,
  markets, ISS and GitHub keep working because they need no server at all.
- `--allow-control` actions run `systemctl`, so the service needs polkit rights for reboot
  and power-off. Process kill only needs ownership of the target process.
