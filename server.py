from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import math
import os
import random
import signal
import socket
import string
import struct
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, List, Optional, Set, Tuple
from urllib.parse import urlsplit

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------
BASE_DIR = Path(__file__).resolve().parent
PUBLIC_DIR = BASE_DIR / "public"

PORT = int(os.environ.get("PORT", "8000"))
HOST = os.environ.get("HOST", "0.0.0.0")

WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
MAX_HEADER_BYTES = 16 * 1024
MAX_WS_FRAME_BYTES = 4096
MAX_CONNECTIONS = 200
MAX_ROOMS = 50
MAX_PLAYERS_PER_ROOM = 8
MAX_SEND_BUFFER_BYTES = 64 * 1024
HEARTBEAT_INTERVAL = 20.0
CLIENT_TIMEOUT = 55.0

SIM_HZ = 40.0
SIM_DT = 1.0 / SIM_HZ
BROADCAST_INTERVAL = 0.05  # 20 Hz snapshots

# Game constants
ARENA_RADIUS = 520.0
PLAYER_RADIUS = 22.0
MOVE_SPEED = 250.0
ACCEL = 15.0
DASH_SPEED = 680.0
DASH_DURATION = 0.22
DASH_LINGER = 0.08
DASH_COOLDOWN = 1.35
STUN_DURATION = 0.38
INVULN_DURATION = 1.25
SHIELD_DURATION = 6.5
MAGNET_DURATION = 6.5
MAGNET_RANGE = 155.0
MAGNET_PULL = 420.0
ROUND_DURATION = 60.0
INTERMISSION_DURATION = 7.0
FEVER_TIME = 10.0

STAR_RADIUS = 11.0
MEGA_RADIUS = 16.0
DROP_RADIUS = 10.0
POWERUP_RADIUS = 16.0
DROP_TTL = 12.0

STATIC_FILES: Dict[str, Tuple[Path, str]] = {
    "/": (PUBLIC_DIR / "index.html", "text/html; charset=utf-8"),
    "/index.html": (PUBLIC_DIR / "index.html", "text/html; charset=utf-8"),
    "/style.css": (PUBLIC_DIR / "style.css", "text/css; charset=utf-8"),
    "/game.js": (PUBLIC_DIR / "game.js", "application/javascript; charset=utf-8"),
    "/favicon.svg": (PUBLIC_DIR / "favicon.svg", "image/svg+xml"),
}

PALETTE = [
    "#ff6b6b",  # coral
    "#38bdf8",  # sky
    "#34d399",  # mint
    "#fbbf24",  # amber
    "#a78bfa",  # lavender
    "#f472b6",  # magenta
    "#a3e635",  # lime
    "#22d3ee",  # cyan
]

BOT_NAMES = ["Pip", "Momo", "Zed", "Kiro", "Nori", "Boba", "Vex", "Luna"]
ROOM_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"


def sanitize_name(raw: object, fallback: str = "Player") -> str:
    if not isinstance(raw, str):
        return fallback
    cleaned = "".join(" " if ch in "\r\n\t" else ch for ch in raw if ch.isprintable() or ch in "\r\n\t")
    cleaned = " ".join(cleaned.split()).strip()[:16]
    return cleaned if cleaned else fallback


def sanitize_color(raw: object, fallback_idx: int = 0) -> str:
    if isinstance(raw, str) and raw.lower() in PALETTE:
        return raw.lower()
    return PALETTE[fallback_idx % len(PALETTE)]


def sanitize_room_code(raw: object) -> str:
    if not isinstance(raw, str):
        return ""
    code = "".join(ch for ch in raw.upper() if ch in (string.ascii_uppercase + string.digits))
    return code[:6]


def r1(v: float) -> float:
    return round(v, 1)


def clamp(v: float, lo: float, hi: float) -> float:
    return lo if v < lo else (hi if v > hi else v)


def norm(dx: float, dy: float) -> Tuple[float, float, float]:
    dist = math.hypot(dx, dy)
    if dist < 1e-6:
        return 0.0, 0.0, 0.0
    return dx / dist, dy / dist, dist


# ---------------------------------------------------------------------------
# WebSocket framing (RFC 6455)
# ---------------------------------------------------------------------------
class WSClosedError(Exception):
    pass


def encode_ws_frame(opcode: int, payload: bytes) -> bytes:
    n = len(payload)
    header = bytearray([0x80 | (opcode & 0x0F)])
    if n < 126:
        header.append(n)
    elif n < 65536:
        header.append(126)
        header.extend(struct.pack("!H", n))
    else:
        header.append(127)
        header.extend(struct.pack("!Q", n))
    return bytes(header) + payload


def unmask_payload(data: bytes, mask: bytes) -> bytes:
    n = len(data)
    if n == 0:
        return b""
    out = bytearray(n)
    m0, m1, m2, m3 = mask[0], mask[1], mask[2], mask[3]
    for i in range(n):
        rem = i & 3
        m = m0 if rem == 0 else (m1 if rem == 1 else (m2 if rem == 2 else m3))
        out[i] = data[i] ^ m
    return bytes(out)


class WSConnection:
    def __init__(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter, conn_id: str) -> None:
        self.reader = reader
        self.writer = writer
        self.id = conn_id
        self.closed = False
        self.last_seen = time.monotonic()
        self.room_code: Optional[str] = None
        self.msg_window_start = time.monotonic()
        self.msg_count = 0

    def send_json(self, obj: dict, droppable: bool = False) -> bool:
        if self.closed:
            return False
        transport = self.writer.transport
        if transport is None or transport.is_closing():
            self.closed = True
            return False
        if droppable and transport.get_write_buffer_size() > MAX_SEND_BUFFER_BYTES:
            return False
        payload = json.dumps(obj, separators=(",", ":")).encode("utf-8")
        try:
            self.writer.write(encode_ws_frame(0x1, payload))
            return True
        except Exception:
            self.closed = True
            return False

    def send_control(self, opcode: int, payload: bytes = b"") -> None:
        if self.closed:
            return
        transport = self.writer.transport
        if transport is None or transport.is_closing():
            self.closed = True
            return
        try:
            self.writer.write(encode_ws_frame(opcode, payload[:125]))
        except Exception:
            self.closed = True

    async def close(self, code: int = 1000) -> None:
        if self.closed:
            return
        self.closed = True
        try:
            payload = struct.pack("!H", code)
            self.writer.write(encode_ws_frame(0x8, payload))
            await asyncio.wait_for(self.writer.drain(), timeout=1.0)
        except Exception:
            pass
        try:
            self.writer.close()
        except Exception:
            pass

    async def read_text_message(self) -> Optional[str]:
        fragments: List[bytes] = []
        frag_total = 0
        frag_opcode: Optional[int] = None

        while not self.closed:
            try:
                head = await self.reader.readexactly(2)
            except (asyncio.IncompleteReadError, ConnectionError, OSError):
                return None

            b0, b1 = head[0], head[1]
            fin = bool(b0 & 0x80)
            rsv = b0 & 0x70
            opcode = b0 & 0x0F
            masked = bool(b1 & 0x80)
            length = b1 & 0x7F

            if rsv != 0 or not masked:
                await self.close(1002)
                return None

            if length == 126:
                try:
                    length = struct.unpack("!H", await self.reader.readexactly(2))[0]
                except (asyncio.IncompleteReadError, ConnectionError, OSError):
                    return None
            elif length == 127:
                try:
                    length = struct.unpack("!Q", await self.reader.readexactly(8))[0]
                except (asyncio.IncompleteReadError, ConnectionError, OSError):
                    return None

            is_control = opcode >= 0x8
            if is_control and (not fin or length > 125):
                await self.close(1002)
                return None
            if length > MAX_WS_FRAME_BYTES:
                await self.close(1009)
                return None

            try:
                mask = await self.reader.readexactly(4)
                raw = await self.reader.readexactly(length) if length else b""
            except (asyncio.IncompleteReadError, ConnectionError, OSError):
                return None

            payload = unmask_payload(raw, mask)
            self.last_seen = time.monotonic()

            if opcode == 0x8:  # Close
                if not self.closed:
                    self.send_control(0x8, payload[:2] if len(payload) >= 2 else struct.pack("!H", 1000))
                    self.closed = True
                    try:
                        self.writer.close()
                    except Exception:
                        pass
                return None
            if opcode == 0x9:  # Ping
                self.send_control(0xA, payload)
                continue
            if opcode == 0xA:  # Pong
                continue

            if opcode in (0x1, 0x2):
                if frag_opcode is not None:
                    await self.close(1002)
                    return None
                frag_opcode = opcode
                frag_total = len(payload)
                fragments = [payload]
            elif opcode == 0x0:
                if frag_opcode is None:
                    await self.close(1002)
                    return None
                frag_total += len(payload)
                if frag_total > MAX_WS_FRAME_BYTES:
                    await self.close(1009)
                    return None
                fragments.append(payload)
            else:
                await self.close(1003)
                return None

            if fin:
                full = b"".join(fragments)
                op = frag_opcode
                fragments = []
                frag_total = 0
                frag_opcode = None
                if op == 0x1:
                    try:
                        return full.decode("utf-8")
                    except UnicodeDecodeError:
                        await self.close(1007)
                        return None
                # Ignore binary messages gracefully.
        return None


# ---------------------------------------------------------------------------
# Game entities & Room logic
# ---------------------------------------------------------------------------
@dataclass
class Player:
    id: str
    name: str
    color: str
    is_bot: bool = False
    conn: Optional[WSConnection] = None

    x: float = 0.0
    y: float = 0.0
    vx: float = 0.0
    vy: float = 0.0
    fx: float = 1.0  # facing x
    fy: float = 0.0  # facing y

    ix: float = 0.0  # desired input x
    iy: float = 0.0  # desired input y
    dash_requested: bool = False

    score: int = 0
    bonks: int = 0
    dash_until: float = 0.0
    dash_linger_until: float = 0.0
    dash_ready_at: float = 0.0
    stun_until: float = 0.0
    invuln_until: float = 0.0
    shield_until: float = 0.0
    magnet_until: float = 0.0

    # AI helpers
    bot_retarget_at: float = 0.0
    bot_wander_angle: float = 0.0
    bot_hit_flash_until: float = 0.0


@dataclass
class Star:
    id: int
    x: float
    y: float
    kind: int  # 0=normal (+1), 1=mega (+5), 2=dropped (+1)
    vx: float = 0.0
    vy: float = 0.0
    lock_player: Optional[str] = None
    lock_until: float = 0.0
    expires_at: float = 0.0


@dataclass
class PowerUp:
    id: int
    x: float
    y: float
    kind: str  # "shield" or "magnet"
    expires_at: float = 0.0


class GameRoom:
    def __init__(self, code: str, is_public: bool = False) -> None:
        self.code = code
        self.is_public = is_public
        self.players: Dict[str, Player] = {}
        self.stars: List[Star] = []
        self.powerups: List[PowerUp] = []
        self.events: List[dict] = []
        self.next_item_id = 1
        self.bot_seq = 0

        now = time.monotonic()
        self.phase = "playing"  # "playing" or "ended"
        self.round_num = 1
        self.round_end_at = now + ROUND_DURATION
        self.next_round_at = 0.0
        self.next_powerup_at = now + 5.5
        self.podium: List[dict] = []
        self.last_human_at = now
        self.created_at = now

        self._seed_stars(now)

    def human_count(self) -> int:
        return sum(1 for p in self.players.values() if not p.is_bot)

    def bot_count(self) -> int:
        return sum(1 for p in self.players.values() if p.is_bot)

    def _random_spot(self, max_r: float = ARENA_RADIUS - 58.0, min_dist_players: float = 60.0) -> Tuple[float, float]:
        for _ in range(18):
            ang = random.uniform(0.0, math.tau)
            rad = math.sqrt(random.random()) * max_r
            x = math.cos(ang) * rad
            y = math.sin(ang) * rad
            if all(math.hypot(x - p.x, y - p.y) >= min_dist_players for p in self.players.values()):
                return x, y
        ang = random.uniform(0.0, math.tau)
        rad = math.sqrt(random.random()) * max_r
        return math.cos(ang) * rad, math.sin(ang) * rad

    def _spawn_star(self, kind: int, now: float, x: Optional[float] = None, y: Optional[float] = None,
                    vx: float = 0.0, vy: float = 0.0, lock_player: Optional[str] = None) -> None:
        if x is None or y is None:
            x, y = self._random_spot(ARENA_RADIUS - 52.0, 55.0)
        st = Star(
            id=self.next_item_id,
            x=x,
            y=y,
            kind=kind,
            vx=vx,
            vy=vy,
            lock_player=lock_player,
            lock_until=(now + 0.48) if lock_player else 0.0,
            expires_at=(now + DROP_TTL) if kind == 2 else 0.0,
        )
        self.next_item_id += 1
        self.stars.append(st)

    def _seed_stars(self, now: float) -> None:
        self.stars.clear()
        self.powerups.clear()
        for _ in range(18):
            self._spawn_star(0, now)
        self._spawn_star(1, now)

    def _queue_event(self, ev: dict) -> None:
        self.events.append(ev)
        if len(self.events) > 24:
            self.events = self.events[-24:]

    def add_human(self, conn: WSConnection, name: str, color: str) -> Player:
        now = time.monotonic()
        self.last_human_at = now

        # In the public room, auto-add friendly bots for solo players;
        # when more humans join, keep room balanced up to 8 players.
        if self.is_public and len(self.players) >= MAX_PLAYERS_PER_ROOM:
            self.remove_one_bot()

        x, y = self._random_spot(ARENA_RADIUS - 110.0, 95.0)
        p = Player(
            id=conn.id,
            name=name,
            color=color,
            is_bot=False,
            conn=conn,
            x=x,
            y=y,
            invuln_until=now + 1.5,
        )
        self.players[p.id] = p
        conn.room_code = self.code

        if self.is_public and self.human_count() == 1 and self.bot_count() == 0:
            self.fill_bots(3)

        self._queue_event({"k": "join", "name": p.name, "color": p.color})
        return p

    def remove_player(self, pid: str) -> Optional[Player]:
        p = self.players.pop(pid, None)
        if p and not p.is_bot:
            if p.conn:
                p.conn.room_code = None
            self.last_human_at = time.monotonic()
            self._queue_event({"k": "leave", "name": p.name})
        return p

    def add_bot(self) -> Optional[Player]:
        if len(self.players) >= MAX_PLAYERS_PER_ROOM:
            return None
        now = time.monotonic()
        used_names = {p.name for p in self.players.values()}
        used_colors = {p.color for p in self.players.values()}
        name = next((n for n in BOT_NAMES if n not in used_names), f"Bot{self.bot_seq + 1}")
        color = next((c for c in PALETTE if c not in used_colors), PALETTE[self.bot_seq % len(PALETTE)])
        self.bot_seq += 1
        bid = f"bot_{self.bot_seq}"
        x, y = self._random_spot(ARENA_RADIUS - 110.0, 90.0)
        b = Player(
            id=bid,
            name=name,
            color=color,
            is_bot=True,
            x=x,
            y=y,
            invuln_until=now + 1.0,
            bot_wander_angle=random.uniform(0.0, math.tau),
        )
        self.players[bid] = b
        return b

    def remove_one_bot(self) -> bool:
        for pid, p in list(self.players.items()):
            if p.is_bot:
                self.players.pop(pid, None)
                return True
        return False

    def fill_bots(self, target_bots: int) -> None:
        while self.bot_count() < target_bots and len(self.players) < MAX_PLAYERS_PER_ROOM:
            if not self.add_bot():
                break

    def toggle_bots(self, enable: Optional[bool] = None) -> None:
        has_bots = self.bot_count() > 0
        want = (not has_bots) if enable is None else enable
        if want:
            desired = min(3, MAX_PLAYERS_PER_ROOM - self.human_count())
            self.fill_bots(max(0, desired))
        else:
            for pid, p in list(self.players.items()):
                if p.is_bot:
                    self.players.pop(pid, None)

    def start_new_round(self, now: float) -> None:
        self.round_num += 1
        self.phase = "playing"
        self.round_end_at = now + ROUND_DURATION
        self.next_powerup_at = now + 5.0
        self.podium = []
        self._seed_stars(now)

        total = max(1, len(self.players))
        for i, p in enumerate(self.players.values()):
            ang = (i / total) * math.tau + random.uniform(-0.15, 0.15)
            rad = 220.0 if total > 1 else 0.0
            p.x = math.cos(ang) * rad
            p.y = math.sin(ang) * rad
            p.vx = 0.0
            p.vy = 0.0
            p.fx = -math.cos(ang) if rad > 0 else 1.0
            p.fy = -math.sin(ang) if rad > 0 else 0.0
            p.score = 0
            p.bonks = 0
            p.dash_until = 0.0
            p.dash_linger_until = 0.0
            p.dash_ready_at = now + 0.35
            p.stun_until = 0.0
            p.invuln_until = now + 1.0
            p.shield_until = 0.0
            p.magnet_until = 0.0
            p.dash_requested = False

        self._queue_event({"k": "round_start", "round": self.round_num})

    def _update_bot_ai(self, b: Player, now: float) -> None:
        if now < b.stun_until:
            b.ix = 0.0
            b.iy = 0.0
            return

        # Evade incoming dashing rival if close and no shield
        threat: Optional[Player] = None
        threat_d = 140.0
        for other in self.players.values():
            if other.id == b.id:
                continue
            if now < other.dash_until + 0.06:
                d = math.hypot(other.x - b.x, other.y - b.y)
                if d < threat_d:
                    threat_d = d
                    threat = other

        if threat and now >= b.shield_until:
            nx, ny, _ = norm(b.x - threat.x, b.y - threat.y)
            b.ix, b.iy = nx, ny
            if now >= b.dash_ready_at and threat_d < 92.0 and random.random() < 0.25:
                b.dash_requested = True
            return

        # Opportunistic bonk on nearby high-score rival
        prey: Optional[Player] = None
        prey_score = 0
        for other in self.players.values():
            if other.id == b.id or now < other.invuln_until or other.score < 2:
                continue
            d = math.hypot(other.x - b.x, other.y - b.y)
            if d < 165.0 and other.score > prey_score:
                prey_score = other.score
                prey = other

        if prey and now >= b.dash_ready_at and random.random() < 0.14:
            nx, ny, d = norm(prey.x - b.x, prey.y - b.y)
            b.ix, b.iy = nx, ny
            if d < 150.0:
                b.dash_requested = True
            return

        # Seek best star or power-up
        best_val = -1e9
        tx, ty = 0.0, 0.0
        found = False

        for pu in self.powerups:
            d = math.hypot(pu.x - b.x, pu.y - b.y)
            val = 360.0 - d * 1.1
            if val > best_val:
                best_val = val
                tx, ty = pu.x, pu.y
                found = True

        for st in self.stars:
            if st.lock_player == b.id and now < st.lock_until:
                continue
            d = math.hypot(st.x - b.x, st.y - b.y)
            weight = 340.0 if st.kind == 1 else (165.0 if st.kind == 2 else 130.0)
            val = weight - d * 0.8
            if val > best_val:
                best_val = val
                tx, ty = st.x, st.y
                found = True

        if found:
            nx, ny, d = norm(tx - b.x, ty - b.y)
            b.ix, b.iy = nx, ny
            if now >= b.dash_ready_at and d > 170.0 and d < 320.0 and random.random() < 0.025:
                b.dash_requested = True
        else:
            if now >= b.bot_retarget_at:
                b.bot_retarget_at = now + random.uniform(0.9, 1.8)
                b.bot_wander_angle = random.uniform(0.0, math.tau)
            b.ix = math.cos(b.bot_wander_angle)
            b.iy = math.sin(b.bot_wander_angle)

        # Stay slightly away from the outer rim
        r = math.hypot(b.x, b.y)
        if r > ARENA_RADIUS - 70.0:
            nx, ny, _ = norm(-b.x, -b.y)
            b.ix = b.ix * 0.4 + nx * 0.6
            b.iy = b.iy * 0.4 + ny * 0.6

    def step(self, dt: float, now: float) -> None:
        if self.phase == "ended":
            if now >= self.next_round_at:
                self.start_new_round(now)
            return

        remaining = self.round_end_at - now
        if remaining <= 0.0:
            self.phase = "ended"
            self.next_round_at = now + INTERMISSION_DURATION
            ranked = sorted(self.players.values(), key=lambda p: (-p.score, -p.bonks, p.name.lower()))
            self.podium = [
                {"id": p.id, "name": p.name, "color": p.color, "score": p.score, "bonks": p.bonks, "bot": p.is_bot}
                for p in ranked[:3]
            ]
            self._queue_event({
                "k": "round_end",
                "winner": ranked[0].name if ranked else "Nobody",
                "color": ranked[0].color if ranked else "#fbbf24",
                "score": ranked[0].score if ranked else 0,
            })
            return

        fever = remaining <= FEVER_TIME

        # Maintain stars
        normal_target = min(28, 16 + len(self.players) * 2)
        mega_target = 3 if fever else 1
        normal_count = sum(1 for s in self.stars if s.kind == 0)
        mega_count = sum(1 for s in self.stars if s.kind == 1)
        while normal_count < normal_target:
            self._spawn_star(0, now)
            normal_count += 1
        while mega_count < mega_target:
            self._spawn_star(1, now)
            mega_count += 1

        # Power-up spawning
        if now >= self.next_powerup_at and len(self.powerups) < 2:
            px, py = self._random_spot(ARENA_RADIUS - 120.0, 90.0)
            kind = random.choice(["shield", "magnet"])
            self.powerups.append(PowerUp(id=self.next_item_id, x=px, y=py, kind=kind, expires_at=now + 14.0))
            self.next_item_id += 1
            self.next_powerup_at = now + random.uniform(7.5, 11.0)
        self.powerups = [pu for pu in self.powerups if pu.expires_at > now]

        # Move players
        plist = list(self.players.values())
        for p in plist:
            if p.is_bot:
                self._update_bot_ai(p, now)

            mag = math.hypot(p.ix, p.iy)
            if mag > 1e-4:
                ix = p.ix / max(1.0, mag)
                iy = p.iy / max(1.0, mag)
            else:
                ix, iy = 0.0, 0.0

            stunned = now < p.stun_until
            if not stunned and mag > 0.1 and now >= p.dash_until:
                fmag = math.hypot(ix, iy)
                if fmag > 1e-4:
                    p.fx, p.fy = ix / fmag, iy / fmag

            if p.dash_requested:
                p.dash_requested = False
                if not stunned and now >= p.dash_ready_at:
                    dx, dy = (ix, iy) if mag > 0.1 else (p.fx, p.fy)
                    dnx, dny, _ = norm(dx, dy)
                    if dnx == 0.0 and dny == 0.0:
                        dnx, dny = 1.0, 0.0
                    p.fx, p.fy = dnx, dny
                    p.vx = dnx * DASH_SPEED
                    p.vy = dny * DASH_SPEED
                    p.dash_until = now + DASH_DURATION
                    p.dash_linger_until = now + DASH_DURATION + DASH_LINGER
                    p.dash_ready_at = now + DASH_COOLDOWN
                    self._queue_event({"k": "dash", "id": p.id, "x": r1(p.x), "y": r1(p.y), "c": p.color})

            if now < p.dash_until:
                # Tiny steering during dash for snappy feel
                p.vx *= 0.96
                p.vy *= 0.96
            elif stunned:
                p.vx *= math.pow(0.06, dt)
                p.vy *= math.pow(0.06, dt)
            else:
                tvx = ix * MOVE_SPEED
                tvy = iy * MOVE_SPEED
                blend = 1.0 - math.exp(-ACCEL * dt)
                p.vx += (tvx - p.vx) * blend
                p.vy += (tvy - p.vy) * blend

            p.x += p.vx * dt
            p.y += p.vy * dt

            # Arena circular wall bounce
            max_r = ARENA_RADIUS - PLAYER_RADIUS
            dist = math.hypot(p.x, p.y)
            if dist > max_r:
                nx, ny = p.x / dist, p.y / dist
                p.x = nx * max_r
                p.y = ny * max_r
                dot = p.vx * nx + p.vy * ny
                if dot > 0:
                    p.vx -= 1.45 * dot * nx
                    p.vy -= 1.45 * dot * ny

        # Player-to-player collisions & BONKs
        n = len(plist)
        for i in range(n):
            a = plist[i]
            for j in range(i + 1, n):
                b = plist[j]
                dx = b.x - a.x
                dy = b.y - a.y
                dist = math.hypot(dx, dy)
                min_d = PLAYER_RADIUS * 2.0
                if dist >= min_d or dist < 1e-5:
                    continue

                nx, ny = dx / dist, dy / dist
                overlap = (min_d - dist) * 0.5
                a.x -= nx * overlap
                a.y -= ny * overlap
                b.x += nx * overlap
                b.y += ny * overlap

                a_dashing = now < a.dash_linger_until
                b_dashing = now < b.dash_linger_until

                if a_dashing and b_dashing:
                    a.vx = -nx * 440.0
                    a.vy = -ny * 440.0
                    b.vx = nx * 440.0
                    b.vy = ny * 440.0
                    a.dash_until = 0.0
                    b.dash_until = 0.0
                    a.dash_linger_until = 0.0
                    b.dash_linger_until = 0.0
                    self._queue_event({"k": "clash", "x": r1((a.x + b.x) * 0.5), "y": r1((a.y + b.y) * 0.5)})
                elif a_dashing and now >= b.invuln_until:
                    self._resolve_bonk(a, b, nx, ny, now)
                elif b_dashing and now >= a.invuln_until:
                    self._resolve_bonk(b, a, -nx, -ny, now)
                else:
                    # Gentle elastic bump
                    push = 110.0
                    a.vx -= nx * push * 0.5
                    a.vy -= ny * push * 0.5
                    b.vx += nx * push * 0.5
                    b.vy += ny * push * 0.5

        # Move stars (dropped scatter + magnet pull) & collect
        kept_stars: List[Star] = []
        for st in self.stars:
            if st.expires_at and now >= st.expires_at:
                continue

            if st.vx != 0.0 or st.vy != 0.0:
                st.x += st.vx * dt
                st.y += st.vy * dt
                st.vx *= math.pow(0.04, dt)
                st.vy *= math.pow(0.04, dt)
                if abs(st.vx) < 2.0 and abs(st.vy) < 2.0:
                    st.vx = 0.0
                    st.vy = 0.0
                d_center = math.hypot(st.x, st.y)
                max_sr = ARENA_RADIUS - 26.0
                if d_center > max_sr:
                    st.x = (st.x / d_center) * max_sr
                    st.y = (st.y / d_center) * max_sr
                    st.vx *= -0.5
                    st.vy *= -0.5

            # Magnet attraction
            for p in plist:
                if now < p.magnet_until and not (st.lock_player == p.id and now < st.lock_until):
                    nx, ny, d = norm(p.x - st.x, p.y - st.y)
                    if 0.0 < d < MAGNET_RANGE:
                        strength = MAGNET_PULL * (1.15 - d / MAGNET_RANGE)
                        st.x += nx * strength * dt
                        st.y += ny * strength * dt

            sr = MEGA_RADIUS if st.kind == 1 else (DROP_RADIUS if st.kind == 2 else STAR_RADIUS)
            picked = False
            for p in plist:
                if st.lock_player == p.id and now < st.lock_until:
                    continue
                if math.hypot(p.x - st.x, p.y - st.y) <= PLAYER_RADIUS + sr:
                    pts = 5 if st.kind == 1 else 1
                    p.score += pts
                    self._queue_event({
                        "k": "pick",
                        "id": p.id,
                        "pts": pts,
                        "mega": st.kind == 1,
                        "x": r1(st.x),
                        "y": r1(st.y),
                        "c": p.color,
                    })
                    picked = True
                    break
            if not picked:
                kept_stars.append(st)
        self.stars = kept_stars

        # Collect power-ups
        kept_pu: List[PowerUp] = []
        for pu in self.powerups:
            picked = False
            for p in plist:
                if math.hypot(p.x - pu.x, p.y - pu.y) <= PLAYER_RADIUS + POWERUP_RADIUS:
                    if pu.kind == "shield":
                        p.shield_until = now + SHIELD_DURATION
                    else:
                        p.magnet_until = now + MAGNET_DURATION
                    self._queue_event({
                        "k": "powerup",
                        "id": p.id,
                        "kind": pu.kind,
                        "x": r1(pu.x),
                        "y": r1(pu.y),
                    })
                    picked = True
                    break
            if not picked:
                kept_pu.append(pu)
        self.powerups = kept_pu

    def _resolve_bonk(self, attacker: Player, victim: Player, nx: float, ny: float, now: float) -> None:
        attacker.dash_until = 0.0
        attacker.dash_linger_until = 0.0

        if now < victim.shield_until:
            victim.shield_until = 0.0
            victim.invuln_until = now + 0.55
            attacker.vx = -nx * 360.0
            attacker.vy = -ny * 360.0
            victim.vx = nx * 160.0
            victim.vy = ny * 160.0
            self._queue_event({
                "k": "shield_break",
                "x": r1(victim.x),
                "y": r1(victim.y),
                "by": attacker.name,
                "victim": victim.name,
            })
            return

        attacker.bonks += 1
        victim.stun_until = now + STUN_DURATION
        victim.invuln_until = now + INVULN_DURATION
        victim.dash_requested = False
        victim.bot_hit_flash_until = now + 0.35
        victim.vx = nx * 520.0
        victim.vy = ny * 520.0
        attacker.vx = -nx * 190.0
        attacker.vy = -ny * 190.0

        dropped = min(3, victim.score)
        victim.score -= dropped
        spawn_count = dropped if dropped > 0 else 1
        base_ang = math.atan2(ny, nx)
        for idx in range(spawn_count):
            spread = (idx - (spawn_count - 1) * 0.5) * 0.72 + random.uniform(-0.2, 0.2)
            ang = base_ang + spread
            spd = random.uniform(260.0, 390.0)
            self._spawn_star(
                2,
                now,
                x=victim.x + math.cos(ang) * 20.0,
                y=victim.y + math.sin(ang) * 20.0,
                vx=math.cos(ang) * spd,
                vy=math.sin(ang) * spd,
                lock_player=victim.id,
            )

        self._queue_event({
            "k": "bonk",
            "x": r1(victim.x),
            "y": r1(victim.y),
            "by": attacker.name,
            "by_id": attacker.id,
            "victim": victim.name,
            "v_id": victim.id,
            "dropped": spawn_count,
        })

    def snapshot(self, now: float) -> dict:
        if self.phase == "playing":
            tl = max(0.0, self.round_end_at - now)
        else:
            tl = max(0.0, self.next_round_at - now)

        players_out = [
            {
                "id": p.id,
                "n": p.name,
                "c": p.color,
                "b": 1 if p.is_bot else 0,
                "x": r1(p.x),
                "y": r1(p.y),
                "fx": round(p.fx, 2),
                "fy": round(p.fy, 2),
                "s": p.score,
                "k": p.bonks,
                "d": 1 if now < p.dash_until else 0,
                "cd": round(max(0.0, p.dash_ready_at - now), 2),
                "st": 1 if now < p.stun_until else 0,
                "iv": 1 if now < p.invuln_until else 0,
                "sh": round(max(0.0, p.shield_until - now), 1),
                "mg": round(max(0.0, p.magnet_until - now), 1),
            }
            for p in self.players.values()
        ]
        stars_out = [[r1(s.x), r1(s.y), s.kind, s.id] for s in self.stars]
        pu_out = [[r1(pu.x), r1(pu.y), pu.kind, pu.id] for pu in self.powerups]
        events = self.events
        self.events = []

        return {
            "t": "state",
            "room": self.code,
            "pub": 1 if self.is_public else 0,
            "ph": self.phase,
            "rd": self.round_num,
            "tl": round(tl, 1),
            "fv": 1 if (self.phase == "playing" and tl <= FEVER_TIME) else 0,
            "bots": self.bot_count(),
            "p": players_out,
            "st": stars_out,
            "pu": pu_out,
            "ev": events,
            "pod": self.podium if self.phase == "ended" else [],
        }


# ---------------------------------------------------------------------------
# Server manager
# ---------------------------------------------------------------------------
class GameServer:
    def __init__(self) -> None:
        self.connections: Set[WSConnection] = set()
        self.rooms: Dict[str, GameRoom] = {}
        self.conn_seq = 0
        self.running = True

    def next_conn_id(self) -> str:
        self.conn_seq += 1
        return f"p{self.conn_seq}"

    def _find_or_create_public_room(self) -> GameRoom:
        for room in self.rooms.values():
            if room.is_public and room.human_count() < MAX_PLAYERS_PER_ROOM:
                return room
        if "OPEN" not in self.rooms:
            self.rooms["OPEN"] = GameRoom("OPEN", is_public=True)
            return self.rooms["OPEN"]
        idx = 2
        while f"OPEN{idx}" in self.rooms:
            idx += 1
        code = f"OPEN{idx}"
        self.rooms[code] = GameRoom(code, is_public=True)
        return self.rooms[code]

    def _create_private_room(self) -> Optional[GameRoom]:
        if len(self.rooms) >= MAX_ROOMS:
            self._cleanup_rooms(time.monotonic())
            if len(self.rooms) >= MAX_ROOMS:
                return None
        for _ in range(40):
            code = "".join(random.choice(ROOM_CHARS) for _ in range(4))
            if code not in self.rooms:
                room = GameRoom(code, is_public=False)
                self.rooms[code] = room
                return room
        return None

    def _cleanup_rooms(self, now: float) -> None:
        for code, room in list(self.rooms.items()):
            if room.human_count() == 0 and (now - room.last_human_at) > 30.0:
                self.rooms.pop(code, None)

    def leave_room(self, conn: WSConnection) -> None:
        code = conn.room_code
        if not code:
            return
        conn.room_code = None
        room = self.rooms.get(code)
        if room:
            room.remove_player(conn.id)
            if room.human_count() == 0:
                self.rooms.pop(code, None)

    def handle_message(self, conn: WSConnection, raw: str) -> None:
        now = time.monotonic()
        # Simple rate limit: 80 messages/sec per client
        if now - conn.msg_window_start >= 1.0:
            conn.msg_window_start = now
            conn.msg_count = 0
        conn.msg_count += 1
        if conn.msg_count > 80:
            return

        try:
            msg = json.loads(raw)
        except json.JSONDecodeError:
            return
        if not isinstance(msg, dict):
            return

        mtype = msg.get("t")

        if mtype == "join":
            self.leave_room(conn)
            mode = msg.get("mode", "public")
            name = sanitize_name(msg.get("name"), f"Star{random.randint(10, 99)}")
            color = sanitize_color(msg.get("color"), self.conn_seq)

            if mode == "create":
                room = self._create_private_room()
                if room is None:
                    conn.send_json({"t": "err", "msg": "Server busy, try again."})
                    return
            elif mode == "code":
                code = sanitize_room_code(msg.get("room"))
                room = self.rooms.get(code)
                if room is None:
                    conn.send_json({"t": "err", "msg": f"Room '{code or '????'}' not found."})
                    return
                if room.human_count() >= MAX_PLAYERS_PER_ROOM:
                    conn.send_json({"t": "err", "msg": "Room is full (max 8 players)."})
                    return
            else:
                room = self._find_or_create_public_room()

            room.add_human(conn, name, color)
            conn.send_json({
                "t": "joined",
                "id": conn.id,
                "room": room.code,
                "pub": 1 if room.is_public else 0,
                "arena": ARENA_RADIUS,
                "pr": PLAYER_RADIUS,
                "dashCd": DASH_COOLDOWN,
                "roundDur": ROUND_DURATION,
            })
            return

        if mtype == "in" and conn.room_code:
            room = self.rooms.get(conn.room_code)
            if not room:
                return
            p = room.players.get(conn.id)
            if not p:
                return
            try:
                ix = float(msg.get("x", 0.0))
                iy = float(msg.get("y", 0.0))
            except (TypeError, ValueError):
                return
            if not (math.isfinite(ix) and math.isfinite(iy)):
                return
            p.ix = clamp(ix, -1.0, 1.0)
            p.iy = clamp(iy, -1.0, 1.0)
            if msg.get("d"):
                p.dash_requested = True
            return

        if mtype == "bots" and conn.room_code:
            room = self.rooms.get(conn.room_code)
            if room:
                enable = msg.get("on")
                room.toggle_bots(bool(enable) if isinstance(enable, bool) else None)
            return

        if mtype == "rematch" and conn.room_code:
            room = self.rooms.get(conn.room_code)
            if room and room.phase == "ended":
                room.start_new_round(now)
            return

        if mtype == "leave":
            self.leave_room(conn)
            conn.send_json({"t": "left"})
            return

        if mtype == "ping":
            conn.send_json({"t": "pong", "ts": msg.get("ts")})

    async def game_loop(self) -> None:
        last = time.monotonic()
        acc = 0.0
        next_broadcast = last
        next_cleanup = last + 10.0

        while self.running:
            now = time.monotonic()
            frame_dt = min(0.1, max(0.0, now - last))
            last = now
            acc += frame_dt

            while acc >= SIM_DT:
                for room in list(self.rooms.values()):
                    if room.human_count() > 0:
                        room.step(SIM_DT, now)
                acc -= SIM_DT

            if now >= next_broadcast:
                next_broadcast = now + BROADCAST_INTERVAL
                for room in list(self.rooms.values()):
                    if room.human_count() == 0:
                        continue
                    snap = room.snapshot(now)
                    for p in list(room.players.values()):
                        if not p.is_bot and p.conn and not p.conn.closed:
                            p.conn.send_json(snap, droppable=True)

            if now >= next_cleanup:
                next_cleanup = now + 10.0
                self._cleanup_rooms(now)

            await asyncio.sleep(0.012)

    async def heartbeat_loop(self) -> None:
        while self.running:
            await asyncio.sleep(HEARTBEAT_INTERVAL)
            now = time.monotonic()
            for conn in list(self.connections):
                if conn.closed or (now - conn.last_seen) > CLIENT_TIMEOUT:
                    await conn.close(1001)
                else:
                    conn.send_control(0x9, b"hb")

    async def handle_client(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        sock = writer.get_extra_info("socket")
        if sock is not None:
            try:
                sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            except Exception:
                pass

        try:
            header_data = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=10.0)
        except Exception:
            writer.close()
            return

        if len(header_data) > MAX_HEADER_BYTES:
            await self._send_http(writer, 431, "text/plain; charset=utf-8", b"Header too large")
            return

        lines = header_data.decode("latin-1", errors="replace").split("\r\n")
        if not lines:
            writer.close()
            return

        parts = lines[0].split(" ")
        if len(parts) < 2:
            await self._send_http(writer, 400, "text/plain; charset=utf-8", b"Bad request")
            return

        method = parts[0].upper()
        path = urlsplit(parts[1]).path

        headers: Dict[str, str] = {}
        for line in lines[1:]:
            if ":" in line:
                k, v = line.split(":", 1)
                key = k.strip().lower()
                val = v.strip()
                headers[key] = f"{headers[key]}, {val}" if key in headers else val

        # WebSocket upgrade on /ws
        upgrade_hdr = headers.get("upgrade", "").lower()
        conn_hdr = headers.get("connection", "").lower()
        if path == "/ws" and "websocket" in upgrade_hdr and "upgrade" in conn_hdr:
            await self._handle_ws_upgrade(reader, writer, headers)
            return

        if method not in ("GET", "HEAD"):
            await self._send_http(writer, 405, "text/plain; charset=utf-8", b"Method not allowed")
            return

        if path == "/health":
            body = json.dumps({
                "ok": True,
                "rooms": len(self.rooms),
                "players": sum(r.human_count() for r in self.rooms.values()),
            }).encode("utf-8")
            await self._send_http(writer, 200, "application/json; charset=utf-8", body, head_only=(method == "HEAD"))
            return

        entry = STATIC_FILES.get(path)
        if entry is None:
            await self._send_http(writer, 404, "text/plain; charset=utf-8", b"Not found", head_only=(method == "HEAD"))
            return

        file_path, ctype = entry
        try:
            body = file_path.read_bytes()
        except OSError:
            await self._send_http(writer, 500, "text/plain; charset=utf-8", b"Read error")
            return

        await self._send_http(writer, 200, ctype, body, head_only=(method == "HEAD"))

    async def _send_http(
        self,
        writer: asyncio.StreamWriter,
        status: int,
        content_type: str,
        body: bytes,
        head_only: bool = False,
    ) -> None:
        reasons = {
            200: "OK",
            400: "Bad Request",
            404: "Not Found",
            405: "Method Not Allowed",
            429: "Too Many Requests",
            431: "Request Header Fields Too Large",
            500: "Internal Server Error",
        }
        reason = reasons.get(status, "OK")
        headers = (
            f"HTTP/1.1 {status} {reason}\r\n"
            f"Content-Type: {content_type}\r\n"
            f"Content-Length: {len(body)}\r\n"
            f"X-Content-Type-Options: nosniff\r\n"
            f"Cache-Control: no-cache\r\n"
            f"Connection: close\r\n\r\n"
        ).encode("ascii")
        try:
            writer.write(headers)
            if not head_only:
                writer.write(body)
            await asyncio.wait_for(writer.drain(), timeout=5.0)
        except Exception:
            pass
        finally:
            try:
                writer.close()
            except Exception:
                pass

    async def _handle_ws_upgrade(
        self,
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
        headers: Dict[str, str],
    ) -> None:
        if len(self.connections) >= MAX_CONNECTIONS:
            await self._send_http(writer, 429, "text/plain; charset=utf-8", b"Server full")
            return

        key = headers.get("sec-websocket-key", "").strip()
        if not key:
            await self._send_http(writer, 400, "text/plain; charset=utf-8", b"Missing Sec-WebSocket-Key")
            return

        accept = base64.b64encode(hashlib.sha1((key + WS_GUID).encode("ascii")).digest()).decode("ascii")
        resp = (
            "HTTP/1.1 101 Switching Protocols\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Accept: {accept}\r\n\r\n"
        ).encode("ascii")
        try:
            writer.write(resp)
            await asyncio.wait_for(writer.drain(), timeout=5.0)
        except Exception:
            writer.close()
            return

        conn = WSConnection(reader, writer, self.next_conn_id())
        self.connections.add(conn)
        try:
            while not conn.closed and self.running:
                msg = await conn.read_text_message()
                if msg is None:
                    break
                self.handle_message(conn, msg)
        finally:
            self.leave_room(conn)
            self.connections.discard(conn)
            await conn.close(1000)


async def main() -> None:
    game = GameServer()
    server = await asyncio.start_server(game.handle_client, HOST, PORT, limit=MAX_HEADER_BYTES * 2)
    print(f"StarBump server running at http://{HOST}:{PORT}  (local: http://localhost:{PORT})", flush=True)

    loop = asyncio.get_running_loop()
    stop_event = asyncio.Event()

    def _stop() -> None:
        game.running = False
        stop_event.set()

    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, _stop)
        except NotImplementedError:
            pass

    loop_task = asyncio.create_task(game.game_loop())
    hb_task = asyncio.create_task(game.heartbeat_loop())

    try:
        await stop_event.wait()
    except (KeyboardInterrupt, asyncio.CancelledError):
        pass
    finally:
        game.running = False
        loop_task.cancel()
        hb_task.cancel()
        server.close()
        await server.wait_closed()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
