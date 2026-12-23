"""What anyone may share: licences, and nothing private in any file (THIRD_PARTY.md, CONTRIBUTING.md)."""

import fnmatch
import json
import re
import subprocess
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PRIVATE = ROOT / "docs" / "open-source" / "private-files.txt"  # only in the maintainer's own copy
OPEN = {"MIT", "BSD-2-Clause", "BSD-3-Clause", "ISC", "OFL-1.1"}
FOREIGN = (".woff2", ".woff", ".ttf", ".webp", ".png", ".jpg", ".jpeg", ".gif", ".pdf", ".syx", ".wav", ".mp3")
OWN = ("web/img/welcome/",)  # Sweetspot's own pictures: screenshots of itself (THIRD_PARTY.md)
PRIVATE_NET = re.compile(r"(?<![\d.])(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01])|169\.254)\.\d{1,3}\.\d{1,3}(?![\d.])")
HOME = re.compile(r"(?:/home/|/Users/|C:\\Users\\)(?!you\b|user\b|me\b|x\b)[A-Za-z][\w.-]*")
MAIL = re.compile(r"(?<![\w.+-])[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){0,3}\.(?:com|net|org|io|co|dev|me)\b")
SESSION = re.compile("claude" + r"\.ai/code/session")


def files() -> list[str]:
    out = subprocess.run(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], cwd=ROOT,
                         capture_output=True, check=True).stdout.decode()
    private = [p for p in PRIVATE.read_text(encoding="utf-8").splitlines() if p and p[0] != "#"] if PRIVATE.exists() else []
    return sorted(f for f in set(out.split("\0")) - {""}
                  if (ROOT / f).is_file() and not any(fnmatch.fnmatch(f, p) for p in private))


def table() -> list[list[str]]:
    rows = [[c.strip() for c in line.strip("|\n").split("|")]
            for line in (ROOT / "THIRD_PARTY.md").read_text(encoding="utf-8").splitlines() if line.startswith("|")]
    return rows[2:]


def test_licence():
    text = (ROOT / "LICENSE").read_text(encoding="utf-8")
    assert "GNU GENERAL PUBLIC LICENSE" in text and "Version 3, 29 June 2007" in text and len(text) > 35_000
    assert tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))["project"]["license"] == "GPL-3.0-or-later"
    assert json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["license"] == "GPL-3.0-or-later"


def test_everything_from_others_is_listed_with_an_open_licence_and_its_text():
    where = []
    for _what, places, _source, _author, licence, text in table():
        where += re.findall(r"`([^`]+)`", places)
        if "SOURCES.json" in _source:
            continue  # the pictures: test_hx_images.py checks each one's licence
        assert licence in OPEN, licence
        for f in re.findall(r"`([^`]+)`", text):
            assert "Copyright" in (ROOT / f).read_text(encoding="utf-8"), f
    for w in where:
        assert list(ROOT.glob(w.rstrip("/"))), f"{w}: listed, but not here"

    def listed(f: str) -> bool:
        return any(f.startswith(w) if w.endswith("/") else fnmatch.fnmatch(f, w) for w in where)
    assert [f for f in files() if f.lower().endswith(FOREIGN) and not listed(f) and not f.startswith(("tests/", *OWN))] == []
    assert [f for f in files() if f.startswith("third_party/") and not listed(f)] == []


def test_nothing_private():
    """Private network addresses, home folders, e-mail addresses. Only the file and the kind are named, never the match."""
    found = []
    for f in files():
        text = (ROOT / f).read_bytes().decode("utf-8", errors="ignore")
        for kind, pattern in (("private address", PRIVATE_NET), ("home folder", HOME), ("e-mail", MAIL), ("session", SESSION)):
            if pattern.search(f) or pattern.search(text):
                found.append(f"{f}: {kind}")
    assert found == []


def test_links_between_documents_work():
    bad = []
    for f in files():
        if f.endswith(".md"):
            for link in re.findall(r"\]\(([^)#\s]+)(?:#[^)]*)?\)", (ROOT / f).read_text(encoding="utf-8")):
                if "://" not in link and not (ROOT / f).parent.joinpath(link).exists():
                    bad.append(f"{f} -> {link}")
    assert bad == []
