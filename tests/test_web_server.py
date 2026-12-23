"""The local server: Host/Origin checks, static allowlist + headers, one-time launch token (AC1, AC13, AC17)."""

import asyncio
import json
import re
from pathlib import Path

from fake import FakePedal
from websockets.asyncio.client import connect
from websockets.exceptions import ConnectionClosed, InvalidStatus

from sweetspot.web.server import AppServer
from sweetspot.web.worker import PedalWorker

STATIC = Path(__file__).parent.parent / "src" / "sweetspot" / "web" / "static"


def run(tmp_path, body):
    """Start a server + worker on a free port, run body(app), shut down."""
    log = open(tmp_path / "log", "w")  # noqa: SIM115

    async def main():
        pedal = FakePedal()
        worker = PedalWorker(lambda: pedal, tmp_path / "backups", out=log)
        app = AppServer(worker)
        worker._push = app.push
        await app.start()
        worker.start()
        await asyncio.wrap_future(worker.submit("connect"))
        try:
            return await body(app)
        finally:
            await app.close()
            worker.stop()
            worker.join(5)
    return asyncio.run(main())


async def http_get(port, path, host=None, origin=None):
    r, w = await asyncio.open_connection("127.0.0.1", port)
    hdr = f"GET {path} HTTP/1.1\r\nHost: {host or f'127.0.0.1:{port}'}\r\n"
    if origin:
        hdr += f"Origin: {origin}\r\n"
    w.write((hdr + "Connection: close\r\n\r\n").encode())
    data = await r.read()
    w.close()
    head, _, body = data.partition(b"\r\n\r\n")
    status = int(head.split()[1])
    headers = dict(line.split(": ", 1) for line in head.decode().split("\r\n")[1:])
    return status, headers, body


def test_static_files_with_security_headers(tmp_path):
    async def body(app):
        s, h, b = await http_get(app.port, "/")
        assert s == 200 and b"<title>" in b
        assert "frame-ancestors 'none'" in h["Content-Security-Policy"]
        assert "script-src 'self'" in h["Content-Security-Policy"]
        assert h["X-Content-Type-Options"] == "nosniff" and h["Referrer-Policy"] == "no-referrer"
        s, h, _ = await http_get(app.port, "/fonts/inter-latin-400-normal.woff2")
        assert s == 200 and h["Content-Type"] == "font/woff2"
        s, h, _ = await http_get(app.port, "/img/hx/cat-eq.svg")
        assert s == 200 and h["Content-Type"] == "image/svg+xml"
        for bad in ("/img/hx/", "/img/hx/../../app.py", "/../pyproject.toml", "/fonts/inter-LICENSE.txt", "/worker.py", "/ws/../app.js"):
            assert (await http_get(app.port, bad))[0] == 404
    run(tmp_path, body)


def test_foreign_host_and_origin_are_refused(tmp_path):
    async def body(app):
        assert (await http_get(app.port, "/", host="evil.example"))[0] == 403  # DNS rebinding
        assert (await http_get(app.port, "/", host=f"evil.example:{app.port}"))[0] == 403
        assert (await http_get(app.port, "/", origin="http://evil.example"))[0] == 403
        assert (await http_get(app.port, "/", host=f"localhost:{app.port}"))[0] == 200
        try:
            async with connect(f"ws://127.0.0.1:{app.port}/ws", origin="http://evil.example"):
                raise AssertionError("cross-site WebSocket must be refused")
        except InvalidStatus as e:
            assert e.response.status_code == 403
    run(tmp_path, body)


async def raw_status(port, extra_headers):
    r, w = await asyncio.open_connection("127.0.0.1", port)
    w.write(("GET / HTTP/1.1\r\n" + "".join(f"{k}: {v}\r\n" for k, v in extra_headers)
             + "Connection: close\r\n\r\n").encode())
    data = await r.read()
    w.close()
    return int(data.split()[1])


def test_duplicate_host_or_origin_headers_are_refused(tmp_path):
    async def body(app):
        ok = f"127.0.0.1:{app.port}"
        assert await raw_status(app.port, [("Host", ok)]) == 200
        assert await raw_status(app.port, [("Host", ok), ("Host", "evil.example")]) == 403
        assert await raw_status(app.port, [("Host", ok), ("Host", ok)]) == 403
        assert await raw_status(app.port, [("Host", ok), ("Origin", f"http://{ok}"),
                                           ("Origin", "http://evil.example")]) == 403
        assert await raw_status(app.port, [("Host", ok), ("Origin", "null")]) == 403
    run(tmp_path, body)


async def closed_with(ws):
    try:
        await ws.recv()
    except ConnectionClosed as e:
        return e.rcvd.code if e.rcvd else None, e.rcvd.reason if e.rcvd else ""
    raise AssertionError("expected the connection to close")


def test_tokens_are_compared_whatever_their_characters():
    from sweetspot.web.server import _same
    assert _same("abc", "abc") and not _same("abc", "é") and not _same("abc", "\ud800")


def test_websocket_needs_the_token_and_the_launch_token_works_once(tmp_path):
    async def body(app):
        url = f"ws://127.0.0.1:{app.port}/ws"
        origin = f"http://127.0.0.1:{app.port}"
        token = app.launch_token
        async with connect(url, origin=origin) as ws:  # no hello at all
            await ws.send(json.dumps({"id": 1, "op": "state"}))
            assert (await closed_with(ws))[0] == 4401
        async with connect(url, origin=origin) as ws:
            await ws.send(json.dumps({"op": "hello", "token": "wrong"}))
            assert (await closed_with(ws))[0] == 4401
        async with connect(url, origin=origin) as ws:
            await ws.send(json.dumps({"op": "hello", "token": token}))
            hello = json.loads(await ws.recv())
            state = json.loads(await ws.recv())
            assert hello["type"] == "hello" and state["type"] == "state" and state["status"] == "connected"
            await ws.send(json.dumps({"id": 7, "op": "select", "args": {"slot": 4}}))
            while True:
                m = json.loads(await ws.recv())
                if m.get("id") == 7:
                    break
            assert m["ok"] is True
            await ws.send(json.dumps({"id": 8, "op": "hello", "args": {}}))
            while (m := json.loads(await ws.recv())).get("id") != 8:
                pass
            assert m["ok"] is False
        session = hello["session"]
        async with connect(url, origin=origin) as ws:  # the printed link again: refused
            await ws.send(json.dumps({"op": "hello", "token": token}))
            assert await closed_with(ws) == (4401, "link already used")
        async with connect(url, origin=origin) as ws:  # a reload of the same tab: session works
            await ws.send(json.dumps({"op": "hello", "session": session}))
            assert json.loads(await ws.recv())["type"] == "hello"
    run(tmp_path, body)


def test_static_has_no_external_urls():
    for f in list(STATIC.glob("*.html")) + list(STATIC.glob("*.css")) + list(STATIC.glob("*.js")):
        text = f.read_text()
        urls = [u for u in re.findall(r"https?://[^\s\"')]+", text) if u != "http://www.w3.org/2000/svg"]
        assert not urls, f"{f.name} loads {urls}"


def test_static_never_uses_innerhtml_or_inline_styles():
    for f in STATIC.glob("*.js"):
        text = f.read_text()
        assert "innerHTML" not in text and "insertAdjacentHTML" not in text, f.name
        assert "setAttribute(\"style\"" not in text, f.name
    assert "style=" not in (STATIC / "index.html").read_text()


CSS = Path(__file__).resolve().parent.parent / "src/sweetspot/web/static/app.css"
SURFACES = ("bg", "glow", "panel", "card-hi", "card-lo", "amber-bg", "#0F1012", "#111215")  # switch/edit field; drawers
# Literal text colours, paired with the background each one sits on.
LITERAL_PAIRS = {
    "#1A1408": ("#FFB547",),  # primary button
    "#1A0E0C": ("#FF6B5A",),  # danger button
    "#FFB3A8": ("#1C1210", "#1D1F23"),  # failure banner and result; failure toast on --card-hi
    "#A8F0B2": ("#16181B",),  # success result head
    "#D8C8C2": ("#0F0B0A",),  # result code block
}
# Effect-category colours (docs/chain): chips on cards and picker rows, on every surface they can sit on.
_CHIP_SURFACES = ("#1D1F23", "#141619", "#16181B", "#111215", "#2A2113", "#0F1012")
LITERAL_PAIRS |= {c: _CHIP_SURFACES for c in (
    "#E8743B", "#E3C04A", "#9AA4B2", "#4F8CE0", "#3FB58A", "#9F86E8", "#E05A8A", "#2FB9C9", "#D9D3C3", "#C9A27A", "#A8C95A",
    "#B9B3AA")
}
# Opacity below 1 is allowed only on inactive controls and decoration.
# Disabled buttons are inactive controls (WCAG 1.4.3 exempts them); read-only values are not, see below.
FADE_OK = ("button:disabled", '.knob[aria-disabled="true"] svg', '.knob.fader[aria-disabled="true"] .fader-track',
           ".card.off .knob svg", ".card.off .fader-track", "50%")


def _contrast(a: str, b: str) -> float:
    def lum(h: str) -> float:
        cs = [int(h.lstrip("#")[i : i + 2], 16) / 255 for i in (0, 2, 4)]
        cs = [c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4 for c in cs]
        return 0.2126 * cs[0] + 0.7152 * cs[1] + 0.0722 * cs[2]

    hi, lo = sorted((lum(a), lum(b)), reverse=True)
    return (hi + 0.05) / (lo + 0.05)


def test_text_contrast_is_at_least_aa_on_every_surface():
    """AC16: every text colour in app.css meets 4.5:1 on every surface it can sit on."""
    css = CSS.read_text()
    tokens = dict(re.findall(r"--([a-z0-9-]+):\s*(#[0-9A-Fa-f]{6})\b", css))
    used = re.findall(r"(?<![-\w])color:\s*(var\(--[a-z0-9-]+\)|#[0-9A-Fa-f]{6})", css)
    assert used, "no text colours found"
    failures = []
    for value in set(used):
        if value.startswith("var("):
            name = value[6:-1]
            for surface in SURFACES:
                ratio = _contrast(tokens[name], tokens.get(surface, surface))
                if ratio < 4.5:
                    failures.append(f"--{name} on {surface}: {ratio:.2f}")
        else:
            assert value.upper() in LITERAL_PAIRS, f"unchecked literal text colour {value}"
            for bg in LITERAL_PAIRS[value.upper()]:
                ratio = _contrast(value, bg)
                if ratio < 4.5:
                    failures.append(f"{value} on {bg}: {ratio:.2f}")
    assert not failures, failures


def test_text_is_never_faded_below_its_checked_contrast():
    css = CSS.read_text()
    for selector, body in re.findall(r"([^{}]+)\{([^{}]*)\}", css):
        if re.search(r"(?<![-\w])opacity:\s*0?\.\d", body):
            assert selector.strip() in FADE_OK, f"opacity on {selector.strip()!r}"


def test_read_only_values_are_not_faded():
    """AC5 values on unknown effects and view-only models are information, not inactive controls."""
    css = re.sub(r"/\*.*?\*/", "", CSS.read_text(), flags=re.DOTALL)
    rules = {sel.strip(): body for sel, body in re.findall(r"([^{}]+)\{([^{}]*)\}", css)}
    assert re.search(r"opacity:\s*1\b", rules[".switch button:disabled, .onoff:disabled"])
    assert "opacity" not in rules['.knob[aria-disabled="true"]']
