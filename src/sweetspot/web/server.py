"""Local HTTP + WebSocket server for the browser app (design: "Server").

Binds 127.0.0.1 only. Every request must carry an allowed Host and (if present) Origin; a
WebSocket must authenticate with the one-time launch token or a session token in its first
message. Static files come from a fixed allowlist. Commands go to the PedalWorker.
"""

from __future__ import annotations

import asyncio
import contextlib
import hmac
import json
import secrets
from importlib.resources import files
from typing import Any

from websockets.asyncio.server import Server, ServerConnection, serve
from websockets.datastructures import Headers
from websockets.exceptions import ConnectionClosed
from websockets.http11 import Request, Response

from .worker import CommandError, PedalWorker

HELLO_TIMEOUT_S = 5.0
MAX_MESSAGE = 65536
TYPES = {".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
         ".js": "text/javascript; charset=utf-8", ".woff2": "font/woff2", ".svg": "image/svg+xml"}


def _static_files() -> dict[str, tuple[bytes, str]]:
    """The allowlist: '/' and each file under static/ (and the fonts and effect-kind glyphs), read once."""
    root = files("sweetspot.web").joinpath("static")
    out: dict[str, tuple[bytes, str]] = {}
    for entry in root.iterdir():
        if entry.is_file() and entry.name.rsplit(".", 1)[-1] in ("html", "css", "js"):
            out["/" + entry.name] = (entry.read_bytes(), TYPES["." + entry.name.rsplit(".", 1)[-1]])
    fonts = root.joinpath("fonts")
    if fonts.is_dir():
        for entry in fonts.iterdir():
            if entry.name.endswith(".woff2"):
                out["/fonts/" + entry.name] = (entry.read_bytes(), TYPES[".woff2"])
    glyphs = root.joinpath("img", "hx")
    if glyphs.is_dir():
        for entry in glyphs.iterdir():
            if entry.name.endswith(".svg"):
                out["/img/hx/" + entry.name] = (entry.read_bytes(), TYPES[".svg"])
    if "/index.html" in out:
        out["/"] = out["/index.html"]
    return out


def _same(a: str, b: str) -> bool:
    """Constant-time equality; compare_digest takes non-ASCII text only as bytes (JSON may hold any code point)."""
    return hmac.compare_digest(a.encode(), b.encode("utf-8", "surrogatepass"))


class AppServer:
    def __init__(self, worker: PedalWorker, *, port: int = 0):
        self.worker = worker
        self.requested_port = port
        self.port = 0
        self.launch_token: str | None = secrets.token_urlsafe(32)
        self._sessions: set[str] = set()
        self._clients: set[ServerConnection] = set()
        self._static = _static_files()
        self._conn_seq = 0
        self._conn_ids: dict[Any, int] = {}
        self._server: Server | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._tasks: set[asyncio.Future] = set()  # keep running tasks referenced until done

    # ---- lifecycle --------------------------------------------------------------------------
    async def start(self) -> None:
        self._loop = asyncio.get_running_loop()
        self._server = await serve(self._handler, "127.0.0.1", self.requested_port, process_request=self._check,
                                   max_size=MAX_MESSAGE, server_header=None, compression=None)
        self.port = next(iter(self._server.sockets)).getsockname()[1]

    def url(self) -> str:
        return f"http://127.0.0.1:{self.port}/#t={self.launch_token}"

    async def close(self) -> None:
        if self._server is not None:
            self._server.close()
            await self._server.wait_closed()

    # ---- pushes from the worker thread -------------------------------------------------------
    def push(self, msg: dict[str, Any]) -> None:
        loop = self._loop
        if loop is None:
            return
        with contextlib.suppress(RuntimeError):  # loop closed during shutdown
            loop.call_soon_threadsafe(self._broadcast, json.dumps(msg))

    def _spawn(self, coro) -> None:
        task = asyncio.ensure_future(coro)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    def _broadcast(self, text: str) -> None:
        for c in list(self._clients):
            self._spawn(self._send(c, text))

    @staticmethod
    async def _send(c: ServerConnection, text: str) -> None:
        with contextlib.suppress(ConnectionClosed):
            await c.send(text)

    # ---- HTTP: every request passes here ------------------------------------------------------
    def _allowed_hosts(self) -> set[str]:
        return {f"127.0.0.1:{self.port}", f"localhost:{self.port}"}

    def _plain(self, status: int, reason: str, text: str) -> Response:
        body = text.encode()
        return Response(status, reason, Headers([("Content-Type", "text/plain; charset=utf-8"),
                                                 ("Content-Length", str(len(body))),
                                                 ("Connection", "close")]), body)

    def _check(self, connection: ServerConnection, request: Request) -> Response | None:
        hosts = request.headers.get_all("Host")
        if len(hosts) != 1 or hosts[0] not in self._allowed_hosts():
            return self._plain(403, "Forbidden", "Forbidden host.")
        origins = request.headers.get_all("Origin")
        if len(origins) > 1 or (origins and origins[0] not in {f"http://{h}" for h in self._allowed_hosts()}):
            return self._plain(403, "Forbidden", "Forbidden origin.")
        path = request.path.split("?", 1)[0]
        if path == "/ws":
            return None  # continue with the WebSocket handshake; auth is the first message
        if request.headers.get("Upgrade"):
            return self._plain(404, "Not Found", "Not found.")
        item = self._static.get(path)
        if item is None:
            return self._plain(404, "Not Found", "Not found.")
        body, ctype = item
        csp = ("default-src 'self'; connect-src 'self' " + " ".join(f"ws://{h}" for h in self._allowed_hosts())
               + "; img-src 'self' data:; style-src 'self'; script-src 'self'; font-src 'self'; "
               "frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
        return Response(200, "OK", Headers([
            ("Content-Type", ctype), ("Content-Length", str(len(body))), ("Cache-Control", "no-store"),
            ("Content-Security-Policy", csp), ("X-Content-Type-Options", "nosniff"),
            ("Referrer-Policy", "no-referrer"), ("Connection", "close")]), body)

    # ---- WebSocket ----------------------------------------------------------------------------
    def _auth(self, msg: Any) -> str | None:
        """Return a session token for a valid hello, else None. The launch token works once."""
        if not isinstance(msg, dict) or msg.get("op") != "hello":
            return None
        session = msg.get("session")
        if isinstance(session, str):
            for s in self._sessions:
                if _same(s, session):
                    return s
            return None
        token = msg.get("token")
        if isinstance(token, str) and self.launch_token is not None \
                and _same(self.launch_token, token):
            self.launch_token = None  # used: the URL that passed through a command line is now worthless
            s = secrets.token_urlsafe(32)
            self._sessions.add(s)
            return s
        return None

    async def _handler(self, conn: ServerConnection) -> None:
        try:
            first = await asyncio.wait_for(conn.recv(), HELLO_TIMEOUT_S)
            msg = json.loads(first)
        except (TimeoutError, ValueError, ConnectionClosed):
            await conn.close(4401, "authentication required")
            return
        session = self._auth(msg)
        if session is None:
            used = isinstance(msg, dict) and isinstance(msg.get("token"), str) and self.launch_token is None
            await conn.close(4401, "link already used" if used else "authentication failed")
            return
        await conn.send(json.dumps({"type": "hello", "session": session}))
        self._clients.add(conn)
        self._conn_seq += 1
        cid = self._conn_seq  # a fresh id per connection (id() of a closed object can be reused)
        self._conn_ids[conn] = cid
        try:
            await conn.send(json.dumps(await self._call("state", {})))
            async for raw in conn:
                self._spawn(self._serve_one(conn, raw))
        except (ConnectionClosed, CommandError):  # CommandError: shutting down
            pass
        finally:
            self._clients.discard(conn)
            self._conn_ids.pop(conn, None)
            self.worker.drop_connection(cid)

    async def _call(self, op: str, args: dict[str, Any], conn: Any = None) -> Any:
        return await asyncio.wrap_future(self.worker.submit(op, args, conn))

    async def _serve_one(self, conn: ServerConnection, raw: str | bytes) -> None:
        mid: Any = None
        try:
            msg = json.loads(raw)
            if not isinstance(msg, dict) or not isinstance(msg.get("op"), str):
                raise CommandError("usage", "Bad message.")
            mid = msg.get("id")
            args = msg.get("args") or {}
            if not isinstance(args, dict) or msg["op"] == "hello":
                raise CommandError("usage", "Bad message.")
            reply: dict[str, Any] = {"id": mid, "ok": True, "result": await self._call(msg["op"], args, self._conn_ids.get(conn))}
        except CommandError as e:
            reply = {"id": mid, "ok": False, "kind": e.kind, "error": str(e)}
        except ValueError:
            reply = {"id": mid, "ok": False, "kind": "usage", "error": "Bad message."}
        await self._send(conn, json.dumps(reply))


async def run_app(worker: PedalWorker, *, port: int, on_ready) -> None:
    """Serve until cancelled (Ctrl-C). on_ready(server) is called once the port is known."""
    app = AppServer(worker, port=port)
    worker._push = app.push
    await app.start()
    worker.start()
    worker.submit("connect")
    on_ready(app)
    try:
        await asyncio.Future()  # run forever
    finally:
        await app.close()
