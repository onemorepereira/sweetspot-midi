"""The website's stylesheets (docs/ux AC24, AC25): text contrast, no faded text, glyphs, reduced motion. base.css is shared by both
pedals' pages, app.css adds the MS-50G+'s and hx.css the HX One's; hx-paints.css holds the kinds' paints. The local app's own
stylesheet is checked in tests/test_web_server.py."""

import re
from pathlib import Path

WEB = Path(__file__).resolve().parent.parent / "web"

# ---- each kind's paint (docs/hxone-ui design R23, R24) -------------------------------------------------
PAINTS = WEB / "hx-paints.css"


def _lum(h):
    c = [int(h[i : i + 2], 16) / 255 for i in (1, 3, 5)]
    c = [x / 12.92 if x <= 0.03928 else ((x + 0.055) / 1.055) ** 2.4 for x in c]
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]


def _ratio(a, b):
    x, y = _lum(a), _lum(b)
    return (max(x, y) + 0.05) / (min(x, y) + 0.05)


def _over(base, rgba):
    """An #RRGGBBAA colour composited over an opaque one."""
    t = int(rgba[7:9], 16) / 255
    return "#" + "".join(
        f"{round(int(base[i : i + 2], 16) * (1 - t) + int(rgba[i : i + 2], 16) * t):02X}" for i in (1, 3, 5)
    )


def test_hx_category_paints_keep_text_contrast():
    """R24: on each category's plate, the ink is >= 4.5:1 on the paint, both ends of its gradient, and every
    translucent well composited over them; its symbol is >= 3:1 on its tints."""
    rules = re.findall(r"\.cat-([a-z]+)\{([^}]*)\}", PAINTS.read_text(encoding="utf-8"))
    assert len(rules) == 12
    own = re.findall(r"\.cat-(amp|sfx) \{([^}]*)\}", (WEB / "app.css").read_text(encoding="utf-8"))
    assert len(own) == 2  # the MS-50G+'s own kinds
    rules += [(k, re.sub(r"\s", "", body)) for k, body in own]
    for key, body in rules:
        v = dict(re.findall(r"--([a-z0-9-]+):(#[0-9A-Fa-f]{6,8})", body))
        surfaces = [v["paint"], v["plate-hi"], v["plate-lo"]]
        surfaces += [
            _over(s, v[w]) for s in (v["plate-hi"], v["paint"], v["plate-lo"]) for w in ("well", "well-2")
        ]
        # a big model's pages: a well inside a group's own well; the FLUX ramps: the other way round
        surfaces += [
            _over(_over(s, v[a]), v[b])
            for s in (v["plate-hi"], v["paint"], v["plate-lo"])
            for a, b in (("well-2", "well"), ("well", "well-2"))
        ]
        worst = min(_ratio(v["ink"], s) for s in surfaces)
        assert worst >= 4.5, f"{key}: ink {v['ink']} {worst:.2f}:1"
        # the kind's symbol where there is no photo: a graphic, 3:1 (WCAG 1.4.11), on its tints
        assert all(_ratio(v["paint-text"], v[s]) >= 3 for s in ("tint", "tint-2") if s in v), key


# ---- text on everything else -----------------------------------------------------------------------------------
SHEETS = {f: re.sub(r"/\*.*?\*/", "", (WEB / f).read_text(encoding="utf-8"), flags=re.DOTALL) for f in ("base.css", "app.css", "hx.css")}
TOKENS = dict(re.findall(r"--([a-z0-9-]+):\s*(#[0-9A-Fa-f]{6})\b", SHEETS["base.css"]))
SURFACES = ("bg", "panel", "card-hi", "field", "#1C1A18", "#000000")  # the page, bars, dialogs, fields, the stage view
HOVER = ("raised",)  # a pressed or hovered row or button
LCD = ("lcd",)  # readouts, segmented controls, steppers and toggles, on any paint
RED = ("#241311", "card-hi", "panel")
# text colours that sit only on these surfaces (every other token is checked on every surface)
PAIRS = {
    "#17130E": ("amber", "amber-hi", "danger", "#FF8A7C", "text", "#FFFFFF"),  # filled buttons and picked choices
    "#FFFFFF": LCD,
    "#F1ECE3": LCD,
    "#8A8378": (),  # a stepper's arrow at the end of its list: an inactive control (WCAG 1.4.3 exempts it)
    "#A8F0B2": ("#141D16", "card-hi", "panel"),
    "#FFB3A8": RED,
    "var(--lcd-text)": LCD,
    "var(--lcd-soft)": LCD,
}
# a kind's own colours: test_hx_category_paints_keep_text_contrast checks them on that kind's surfaces
PAINT_VARS = ("ink", "paint-text")


def test_text_contrast_is_at_least_aa_on_every_surface():
    used = {v for css in SHEETS.values() for v in re.findall(r"(?<![-\w])color:\s*(var\(--[a-z0-9-]+\)|#[0-9A-Fa-f]{3,8}|[a-z]+)", css)}
    assert len(used) > 12
    failures = []
    for value in used:
        name = re.match(r"var\(--([a-z0-9-]+)", value)
        if name and name[1] in PAINT_VARS or value == "inherit":
            continue
        colour = TOKENS[name[1]] if name else value
        surfaces = PAIRS.get(value, SURFACES + HOVER if name else None)
        assert surfaces is not None, f"unchecked literal text colour {value}"
        failures += [f"{value} on {s}: {r:.2f}" for s in surfaces if (r := _ratio(colour, TOKENS.get(s, s))) < 4.5]
    assert not failures, failures


def test_no_sheet_redefines_a_shared_colour():
    for f in ("app.css", "hx.css"):
        own = set(re.findall(r"(?:^|[{;\s])--([a-z0-9-]+):", SHEETS[f])) & TOKENS.keys()
        assert not own, (f, own)


def test_text_is_never_faded_below_its_checked_contrast():
    fade_ok = ('.btn:is(:disabled, [aria-disabled="true"])', ".fader-zero")  # an inactive control (WCAG 1.4.3 exempts it), and a line without text
    for f, css in SHEETS.items():
        for selector, body in re.findall(r"([^{}]+)\{([^{}]*)\}", css):
            if re.search(r"(?<![-\w])opacity:\s*0?\.\d", body):
                assert selector.strip() in fade_ok, f"{f}: opacity on {selector.strip()!r}"


def test_every_category_has_its_glyph_and_reduced_motion_is_respected():
    css = SHEETS["base.css"]
    for key in re.findall(r"\.cat-([a-z]+)\{", PAINTS.read_text(encoding="utf-8")):
        assert css.count(f'url("img/hx/cat-{key}.svg")') == 2, key
        assert (WEB / "img" / "hx" / f"cat-{key}.svg").is_file(), key
    assert re.search(r"prefers-reduced-motion: reduce\)\s*\{[^}]*animation: none !important; transition: none !important", css)
    for f, sheet in SHEETS.items():  # anything that moves on its own is stopped by the rule above
        assert "!important" not in re.sub(r"display: none !important|(animation|transition): none !important", "", sheet), f
