#!/usr/bin/env python3
"""Caelix Dashboard - a featherweight status console for the Arduino UNO Q.

Serves the single-page UI sitting next to this file, plus a small JSON API
built from /proc, /sys and an optional serial link to the board's MCU.

Standard library only: no pip install, no build step, ~30 MB RSS and one
idle thread, which leaves the 4 GB of the QRB2210 almost entirely free.
"""

from __future__ import annotations

import argparse
import glob
import json
import os
import re
import signal
import socket
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote

ROOT = Path(__file__).resolve().parent

COLS, ROWS = 13, 8
PIXELS = COLS * ROWS
PAGE_SIZE = os.sysconf("SC_PAGE_SIZE")
CLK_TCK = os.sysconf("SC_CLK_TCK")

TIME_RE = re.compile(r"\b(\d{2}:\d{2}:\d{2})\b")

MIME = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".webmanifest": "application/manifest+json",
    ".txt": "text/plain; charset=utf-8",
    ".md": "text/plain; charset=utf-8",
}

try:
    import termios
except ImportError:  # not a POSIX box
    termios = None


# --------------------------------------------------------------------- utils

def read_text(path, default=""):
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as fh:
            return fh.read()
    except OSError:
        return default


def os_release_name():
    for line in read_text("/etc/os-release").splitlines():
        if line.startswith("PRETTY_NAME="):
            return line.split("=", 1)[1].strip().strip('"')
    return "Linux"


def device_model():
    raw = read_text("/proc/device-tree/model").replace("\x00", "").strip()
    return raw or "Arduino UNO Q"


def local_ips():
    found = []
    sock = None
    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.connect(("1.1.1.1", 80))  # no packet is sent
        found.append(sock.getsockname()[0])
    except OSError:
        pass
    finally:
        if sock is not None:
            sock.close()
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            addr = info[4][0]
            if addr not in found:
                found.append(addr)
    except OSError:
        pass
    return [ip for ip in found if ip and not ip.startswith("127.")][:3]


def meminfo():
    info = {}
    for line in read_text("/proc/meminfo").splitlines():
        if ":" not in line:
            continue
        key, rest = line.split(":", 1)
        token = rest.strip().split(" ")[0]
        if token.isdigit():
            info[key] = int(token) * 1024
    total = info.get("MemTotal", 0)
    available = info.get("MemAvailable", info.get("MemFree", 0))
    swap_total = info.get("SwapTotal", 0)
    swap_used = swap_total - info.get("SwapFree", 0)
    return total, available, swap_total, swap_used


def soc_temp():
    best = None
    for path in glob.glob("/sys/class/thermal/thermal_zone*/temp"):
        token = read_text(path).strip()
        if not token.lstrip("-").isdigit():
            continue
        value = int(token) / 1000.0
        if 0 < value < 150 and (best is None or value > best):
            best = value
    if best is None:
        for path in glob.glob("/sys/class/hwmon/hwmon*/temp1_input"):
            token = read_text(path).strip()
            if not token.lstrip("-").isdigit():
                continue
            value = int(token) / 1000.0
            if 0 < value < 150 and (best is None or value > best):
                best = value
    return None if best is None else round(best, 1)


def disk_usage():
    try:
        st = os.statvfs("/")
    except OSError:
        return 0, 0
    total = st.f_frsize * st.f_blocks
    used = total - st.f_frsize * st.f_bavail
    return total, used


def cpu_model():
    for key in ("model name", "Hardware", "Processor", "cpu model"):
        for line in read_text("/proc/cpuinfo").splitlines():
            if line.lower().startswith(key):
                return line.split(":", 1)[1].strip()
    return ""


def cpu_clock_mhz():
    for path in (
        "/sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq",
        "/sys/devices/system/cpu/cpu0/cpufreq/cpuinfo_max_freq",
    ):
        token = read_text(path).strip()
        if token.isdigit():
            return round(int(token) / 1000.0, 1)
    return None


# ------------------------------------------------------------------ metrics

class Metrics:
    """Samples the kernel once per API call and keeps just enough state for
    the deltas (CPU, network, per-process ticks)."""

    def __init__(self, board_defaults):
        self.board = board_defaults
        self.lock = threading.RLock()
        self._cpu = None
        self._cores = []
        self._at = None
        self._net = None
        self._proc = {}

    # -- raw sources ---------------------------------------------------
    @staticmethod
    def _cpu_times():
        total = None
        cores = []
        for line in read_text("/proc/stat").splitlines():
            if not line.startswith("cpu"):
                continue
            parts = line.split()
            try:
                values = [int(x) for x in parts[1:]]
            except ValueError:
                continue
            if len(values) < 4:
                continue
            idle = values[3] + (values[4] if len(values) > 4 else 0)
            entry = (sum(values), idle)
            if parts[0] == "cpu":
                total = entry
            else:
                cores.append(entry)
        return total or (0, 0), cores

    @staticmethod
    def _usage(prev, cur):
        if prev is None:
            return 0.0
        delta_total = cur[0] - prev[0]
        delta_idle = cur[1] - prev[1]
        if delta_total <= 0:
            return 0.0
        return max(0.0, min(100.0, 100.0 * (1.0 - delta_idle / delta_total)))

    @staticmethod
    def _net_totals():
        rx = tx = 0
        busiest = None
        for line in read_text("/proc/net/dev").splitlines()[2:]:
            if ":" not in line:
                continue
            iface, rest = line.split(":", 1)
            iface = iface.strip()
            if iface == "lo":
                continue
            try:
                nums = [int(x) for x in rest.split()]
            except ValueError:
                continue
            if len(nums) < 9:
                continue
            rx += nums[0]
            tx += nums[8]
            if busiest is None or nums[0] + nums[8] > busiest[1] + busiest[2]:
                busiest = (iface, nums[0], nums[8])
        return rx, tx, (busiest[0] if busiest else "—")

    def _processes(self, dt):
        """Returns [{pid, name, cpu, mem_bytes}] for every readable process."""
        out = []
        previous = self._proc
        current = {}
        for entry in os.listdir("/proc"):
            if not entry.isdigit():
                continue
            pid = int(entry)
            stat = read_text("/proc/%d/stat" % pid)
            if not stat:
                continue
            close = stat.rfind(")")
            if close < 0:
                continue
            name = stat[stat.find("(") + 1:close]
            fields = stat[close + 2:].split()
            if len(fields) < 13:
                continue
            try:
                ticks = int(fields[11]) + int(fields[12])
            except ValueError:
                continue
            current[pid] = ticks
            rss = 0
            statm = read_text("/proc/%d/statm" % pid).split()
            if len(statm) > 1 and statm[1].isdigit():
                rss = int(statm[1]) * PAGE_SIZE
            cpu = 0.0
            if dt > 0 and pid in previous:
                delta = ticks - previous[pid]
                if delta > 0:
                    cpu = 100.0 * delta / (dt * CLK_TCK)
                    cpu = min(cpu, 100.0 * (os.cpu_count() or 1))
            out.append({"pid": pid, "name": name, "cpu": round(cpu, 1), "mem_bytes": rss})
        self._proc = current
        return out

    # -- public --------------------------------------------------------
    def snapshot(self):
        with self.lock:
            now = time.monotonic()
            dt = 0.0 if self._at is None else max(1e-3, now - self._at)

            total_cpu, cores = self._cpu_times()
            cpu_pct = self._usage(self._cpu, total_cpu)
            if self._cores and len(self._cores) == len(cores):
                core_pct = [round(self._usage(p, c), 1) for p, c in zip(self._cores, cores)]
            else:
                core_pct = [0.0] * len(cores)

            net_rx, net_tx, iface = self._net_totals()
            if self._net is None or dt <= 0:
                rx_bps = tx_bps = 0.0
            else:
                rx_bps = max(0.0, (net_rx - self._net[0]) / dt)
                tx_bps = max(0.0, (net_tx - self._net[1]) / dt)

            procs = self._processes(dt)

            self._cpu = total_cpu
            self._cores = cores
            self._net = (net_rx, net_tx, iface)
            self._at = now

        mem_total, mem_available, swap_total, swap_used = meminfo()
        mem_used = max(0, mem_total - mem_available)
        mem_pct = round(100.0 * mem_used / mem_total, 1) if mem_total else 0.0

        disk_total, disk_used = disk_usage()
        disk_pct = round(100.0 * disk_used / disk_total, 1) if disk_total else 0.0

        try:
            load = list(os.getloadavg())
        except OSError:
            load = [0.0, 0.0, 0.0]

        try:
            uptime = float(read_text("/proc/uptime").split()[0])
        except (IndexError, ValueError):
            uptime = 0.0

        procs.sort(key=lambda p: p["cpu"], reverse=True)
        top = [{
            "pid": p["pid"],
            "name": p["name"],
            "cpu": p["cpu"],
            "mem": round(100.0 * p["mem_bytes"] / mem_total, 1) if mem_total else 0.0,
        } for p in procs[:8]]

        return {
            "ok": True,
            "ts": round(time.time(), 3),
            "control": False,
            "board": {
                "model": device_model(),
                "soc": self.board["soc"],
                "mcu": self.board["mcu"],
                "os": os_release_name(),
            },
            "host": {
                "name": socket.gethostname(),
                "kernel": os.uname().release,
                "arch": os.uname().machine,
                "uptime": round(uptime, 1),
                "ip": local_ips(),
                "cpu_model": cpu_model(),
                "procs_total": len(procs),
            },
            "cpu": {
                "usage": round(cpu_pct, 1),
                "cores": core_pct,
                "load": [round(v, 2) for v in load],
                "freq_mhz": cpu_clock_mhz(),
            },
            "mem": {
                "total": mem_total,
                "used": mem_used,
                "available": mem_available,
                "percent": mem_pct,
                "swap_total": swap_total,
                "swap_used": swap_used,
            },
            "temp": {"cpu": soc_temp()},
            "disk": {"total": disk_total, "used": disk_used, "percent": disk_pct},
            "net": {
                "rx_bps": round(rx_bps),
                "tx_bps": round(tx_bps),
                "rx_total": net_rx,
                "tx_total": net_tx,
                "iface": iface,
            },
            "procs": top,
        }


# ---------------------------------------------------------------- mcu bridge

SPEEDS = {9600: "B9600", 19200: "B19200", 38400: "B38400", 57600: "B57600", 115200: "B115200"}


class McuLink:
    """Line protocol to the MCU: `B<0-100>` brightness, `M<104 bits>` frame,
    `P` ping. Frames coming back are either `T,<ms>,<a0>,<a1>,<temp>` or JSON."""

    def __init__(self, device, baud=115200):
        self.device = device or ""
        self.baud = baud
        self.fd = None
        self.connected = False
        self.telemetry = {}
        self.lock = threading.Lock()
        self.wlock = threading.Lock()
        thread = threading.Thread(target=self._worker, name="caelix-mcu", daemon=True)
        thread.start()

    def _open(self):
        if not self.device:
            return None
        try:
            fd = os.open(self.device, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
        except OSError:
            return None
        if termios is not None:
            try:
                attrs = termios.tcgetattr(fd)
                speed = getattr(termios, SPEEDS.get(self.baud, "B115200"))
                attrs[4] = speed
                attrs[5] = speed
                attrs[2] = (attrs[2] & ~(termios.PARENB | termios.CSTOPB)) | termios.CLOCAL | termios.CREAD
                attrs[3] = attrs[3] & ~(termios.ECHO | termios.ICANON | termios.IEXTEN | termios.ISIG)
                attrs[6][termios.VMIN] = 0
                attrs[6][termios.VTIME] = 0
                termios.tcsetattr(fd, termios.TCSANOW, attrs)
            except (termios.error, IndexError, AttributeError):
                pass
        return fd

    def _worker(self):
        while True:
            fd = self._open()
            if fd is None:
                time.sleep(5)
                continue
            self.fd = fd
            self.connected = True
            self._read(fd)
            self.connected = False
            self.fd = None
            try:
                os.close(fd)
            except OSError:
                pass
            time.sleep(2)

    def _read(self, fd):
        buffer = b""
        while True:
            try:
                chunk = os.read(fd, 2048)
            except BlockingIOError:
                chunk = b""
            except OSError:
                return
            if chunk:
                buffer += chunk
                if len(buffer) > 16384:
                    buffer = b""
                    continue
                while b"\n" in buffer:
                    line, buffer = buffer.split(b"\n", 1)
                    self._ingest(line.decode("utf-8", "replace"))
            else:
                time.sleep(0.05)

    def _ingest(self, line):
        line = line.strip()
        if not line:
            return
        with self.lock:
            if line.startswith("{"):
                try:
                    payload = json.loads(line)
                except ValueError:
                    return
                if isinstance(payload, dict):
                    self.telemetry.update({str(k): v for k, v in list(payload.items())[:16]})
            elif line.startswith("T,"):
                parts = line.split(",")
                if len(parts) >= 5:
                    try:
                        self.telemetry = {
                            "a0": int(parts[2]),
                            "a1": int(parts[3]),
                            "temp": round(float(parts[4]), 1),
                            "t": int(parts[1]),
                        }
                    except ValueError:
                        return

    def write_line(self, text):
        with self.wlock:
            fd = self.fd
            if fd is None:
                return False
            try:
                os.write(fd, (text + "\n").encode("utf-8"))
                return True
            except OSError:
                return False

    def push(self, bits, brightness):
        ok = self.write_line("B%d" % int(brightness))
        ok = self.write_line("M" + bits) and ok
        return ok


# -------------------------------------------------------------------- logs

class LogTail:
    def __init__(self, candidates):
        self.candidates = [p for p in candidates if p]
        self.path = next((p for p in self.candidates if os.path.exists(p)), None)

    def read(self, limit=140):
        if not self.path:
            return []
        try:
            with open(self.path, "rb") as fh:
                fh.seek(0, os.SEEK_END)
                size = fh.tell()
                fh.seek(max(0, size - 65536))
                raw = fh.read()
        except OSError:
            return []
        lines = [line for line in raw.decode("utf-8", "replace").splitlines() if line.strip()]
        return [self._parse(line) for line in lines[-limit:]]

    @staticmethod
    def _parse(line):
        lowered = line.lower()
        if any(word in lowered for word in ("error", "failed", "failure", "fatal", "critical", "panic")):
            level = "error"
        elif "warn" in lowered:
            level = "warn"
        elif "debug" in lowered:
            level = "debug"
        else:
            level = "info"
        hit = TIME_RE.search(line)
        message = line.strip()
        if len(message) > 220:
            message = message[:217] + "\u2026"
        return {"t": hit.group(1) if hit else "", "level": level, "msg": message}


# ---------------------------------------------------------------- net probe

class NetProbe:
    """ARP neighbours, radio signal and socket counts, straight out of /proc.

    Cached for five seconds: the Cyber page asks for it every few seconds, and
    there is no reason to walk the tables more often than that.
    """

    def __init__(self):
        self.lock = threading.Lock()
        self.at = 0.0
        self.payload = {}

    def read(self):
        with self.lock:
            if time.monotonic() - self.at < 5 and self.payload:
                return self.payload
            self.payload = self._collect()
            self.at = time.monotonic()
            return self.payload

    @staticmethod
    def _collect():
        devices = []
        for line in read_text("/proc/net/arp").splitlines()[1:]:
            parts = line.split()
            if len(parts) < 6:
                continue
            ip, _hwtype, _flags, mac, _mask, iface = parts[:6]
            if mac == "00:00:00:00:00:00":
                continue
            devices.append({"ip": ip, "mac": mac, "iface": iface})

        wireless = []
        for line in read_text("/proc/net/wireless").splitlines()[2:]:
            if ":" not in line:
                continue
            iface, rest = line.split(":", 1)
            nums = rest.split()
            if len(nums) < 3:
                continue
            try:
                quality = float(nums[1].rstrip("."))
                level = float(nums[2].rstrip("."))
            except ValueError:
                continue
            wireless.append({"iface": iface.strip(), "quality": quality, "level": level})

        listen = established = time_wait = 0
        for path in ("/proc/net/tcp", "/proc/net/tcp6"):
            for line in read_text(path).splitlines()[1:]:
                parts = line.split()
                if len(parts) < 4:
                    continue
                state = parts[3]
                if state == "0A":
                    listen += 1
                elif state == "01":
                    established += 1
                elif state == "06":
                    time_wait += 1

        retrans = out_segs = 0
        snmp = read_text("/proc/net/snmp").splitlines()
        for index, line in enumerate(snmp):
            if line.startswith("Tcp:") and index + 1 < len(snmp) and snmp[index + 1].startswith("Tcp:"):
                keys = line.split()[1:]
                values = snmp[index + 1].split()[1:]
                table = dict(zip(keys, values))
                retrans = int(table.get("RetransSegs", 0) or 0)
                out_segs = int(table.get("OutSegs", 0) or 0)
                break

        return {
            "ok": True,
            "devices": devices[:24],
            "wireless": wireless,
            "sockets": {"listen": listen, "established": established, "time_wait": time_wait},
            "tcp": {"retrans": retrans, "out": out_segs},
        }


# ------------------------------------------------------------------ server

class CaelixServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, address, handler, metrics, mcu, logs, verbose=False):
        super().__init__(address, handler)
        self.metrics = metrics
        self.mcu = mcu
        self.logs = logs
        self.verbose = verbose
        self.net = NetProbe()
        self.control_enabled = False
        self.state = {"matrix": [0] * PIXELS, "brightness": 60}


class Handler(BaseHTTPRequestHandler):
    server_version = "Caelix/1.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        if getattr(self.server, "verbose", False):
            sys.stderr.write("caelix: %s - %s\n" % (self.address_string(), fmt % args))

    # -- plumbing ------------------------------------------------------
    def _send(self, code, body, ctype="application/json; charset=utf-8"):
        if isinstance(body, (dict, list)):
            payload = json.dumps(body, separators=(",", ":")).encode("utf-8")
        elif isinstance(body, str):
            payload = body.encode("utf-8")
        else:
            payload = body
        try:
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(payload)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(payload)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _json_body(self):
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0:
            return {}
        if length > 32768:
            return None
        try:
            data = json.loads(self.rfile.read(length).decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            return None
        return data if isinstance(data, dict) else None

    def _static(self, path):
        rel = path.split("?", 1)[0].lstrip("/") or "index.html"
        target = (ROOT / rel).resolve()
        try:
            target.relative_to(ROOT)
        except ValueError:
            return self._send(403, {"ok": False, "error": "forbidden"})
        if target.is_dir():
            target = target / "index.html"
        if not target.is_file():
            return self._send(404, {"ok": False, "error": "not found"})
        try:
            data = target.read_bytes()
        except OSError:
            return self._send(500, {"ok": False, "error": "read failed"})
        ctype = MIME.get(target.suffix.lower(), "application/octet-stream")
        return self._send(200, data, ctype)

    # -- routes --------------------------------------------------------
    def do_GET(self):
        if self.path.startswith("/api/system"):
            payload = self.server.metrics.snapshot()
            payload["control"] = self.server.control_enabled
            payload["mcu"] = {
                "connected": self.server.mcu.connected,
                "matrix": "".join(str(b) for b in self.server.state["matrix"]),
                "brightness": self.server.state["brightness"],
                "telemetry": dict(self.server.mcu.telemetry),
            }
            return self._send(200, payload)

        if self.path.startswith("/api/logs"):
            limit = 140
            if "limit=" in self.path:
                token = self.path.split("limit=", 1)[1].split("&", 1)[0]
                if token.isdigit():
                    limit = max(1, min(400, int(token)))
            return self._send(200, {
                "ok": True,
                "source": self.server.logs.path,
                "lines": self.server.logs.read(limit),
            })

        if self.path.startswith("/api/ping"):
            return self._send(200, {"ok": True, "ts": round(time.time(), 3)})

        if self.path.startswith("/api/net"):
            return self._send(200, self.server.net.read())

        if self.path.startswith("/api/dns"):
            name = ""
            if "name=" in self.path:
                name = unquote(self.path.split("name=", 1)[1].split("&", 1)[0])[:200].strip()
            if not name:
                return self._send(400, {"ok": False, "error": "name required"})
            started = time.monotonic()
            try:
                info = socket.getaddrinfo(name, None)
            except OSError as exc:
                return self._send(200, {"ok": False, "name": name, "error": str(exc)})
            records = []
            for item in info:
                addr = item[4][0]
                family = "v6" if item[0] == socket.AF_INET6 else "v4"
                if not any(r["addr"] == addr for r in records):
                    records.append({"addr": addr, "family": family})
            return self._send(200, {
                "ok": True,
                "name": name,
                "ms": round((time.monotonic() - started) * 1000, 1),
                "records": records[:12],
            })

        return self._static(self.path)

    def do_HEAD(self):
        return self._static(self.path)

    def do_POST(self):
        data = self._json_body()
        if data is None:
            return self._send(400, {"ok": False, "error": "bad request body"})

        if self.path.startswith("/api/mcu"):
            bits = data.get("matrix")
            if isinstance(bits, str):
                frame = ("".join("1" if c == "1" else "0" for c in bits) + "0" * PIXELS)[:PIXELS]
                self.server.state["matrix"] = [1 if c == "1" else 0 for c in frame]
            level = data.get("brightness")
            if isinstance(level, (int, float)):
                self.server.state["brightness"] = max(0, min(100, int(level)))
            sent = self.server.mcu.push(
                "".join(str(b) for b in self.server.state["matrix"]),
                self.server.state["brightness"],
            )
            return self._send(200, {"ok": True, "sent": bool(sent)})

        if self.path.startswith("/api/control"):
            if not self.server.control_enabled:
                return self._send(403, {"ok": False, "error": "control disabled (start with --allow-control)"})
            action = data.get("action")
            if action == "kill":
                pid = data.get("pid")
                if not isinstance(pid, int) or pid <= 1 or pid == os.getpid():
                    return self._send(400, {"ok": False, "error": "refusing that pid"})
                try:
                    os.kill(pid, signal.SIGTERM)
                except OSError as exc:
                    return self._send(500, {"ok": False, "error": str(exc)})
                return self._send(200, {"ok": True})
            if action in ("reboot", "shutdown"):
                try:
                    subprocess.Popen(["systemctl", action])
                except OSError as exc:
                    return self._send(500, {"ok": False, "error": str(exc)})
                return self._send(200, {"ok": True})
            return self._send(400, {"ok": False, "error": "unknown action"})

        return self._send(404, {"ok": False, "error": "not found"})


# -------------------------------------------------------------------- main

def main(argv=None):
    parser = argparse.ArgumentParser(description="Caelix Dashboard server")
    parser.add_argument("--host", default="0.0.0.0", help="address to bind (default 0.0.0.0)")
    parser.add_argument("--port", type=int, default=8080, help="port (default 8080)")
    parser.add_argument("--mcu", default="", help="serial device of the MCU, e.g. /dev/ttyACM0")
    parser.add_argument("--baud", type=int, default=115200, help="MCU serial baud rate")
    parser.add_argument("--log-file", default="", help="file to tail for the Log panel")
    parser.add_argument("--soc", default="Qualcomm QRB2210", help="SoC name shown in the UI")
    parser.add_argument("--mcu-name", default="STM32U585", help="MCU name shown in the UI")
    parser.add_argument("--allow-control", action="store_true",
                        help="allow reboot, poweroff and process kill over HTTP")
    parser.add_argument("--verbose", action="store_true", help="log every request")
    args = parser.parse_args(argv)

    metrics = Metrics({"soc": args.soc, "mcu": args.mcu_name})
    metrics.snapshot()  # prime the deltas so the first request has real numbers

    mcu = McuLink(args.mcu, args.baud)
    logs = LogTail([
        args.log_file,
        "/var/log/syslog",
        "/var/log/messages",
        "/var/log/daemon.log",
    ])

    httpd = CaelixServer((args.host, args.port), Handler, metrics, mcu, logs, args.verbose)
    httpd.control_enabled = bool(args.allow_control)

    addrs = local_ips()
    shown = addrs[0] if addrs else "localhost"
    sys.stdout.write("Caelix Dashboard on http://%s:%d/  (mcu: %s, control: %s)\n" % (
        shown, args.port, args.mcu or "none", "on" if httpd.control_enabled else "off"))
    sys.stdout.write("Ctrl-C to stop.\n")
    sys.stdout.flush()

    try:
        httpd.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        sys.stdout.write("\ncaelix: stopped\n")
    finally:
        httpd.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
