import pytest
from recorder import _record, _record_hx, pytest_runtest_makereport  # noqa: F401 (--record, --record-hx fixtures and hook)


@pytest.fixture(autouse=True)
def no_real_sleep(monkeypatch):
    """safe_write/restore wait out AUTO SAVE (5.5 s); tests use fake ports, so never really sleep."""
    slept = []
    monkeypatch.setattr("sweetspot.ops.time.sleep", slept.append)
    return slept


@pytest.fixture(autouse=True)
def sim_reconnects(request, monkeypatch):
    """With --sim, each connect opens a new Pedal on the same simulated pedal, like the real factory."""
    if not (request.config.getoption("--sim") or request.config.getoption("--record")):
        return
    import sim

    from sweetspot.web import worker as wmod
    orig = wmod.PedalWorker.__init__

    def init(self, factory, *a, **kw):
        orig(self, sim.fresh_factory(factory), *a, **kw)
    monkeypatch.setattr(wmod.PedalWorker, "__init__", init)


@pytest.fixture(autouse=True)
def origin_key(tmp_path, monkeypatch):
    """Each test gets its own install key (ADR-10), never the user's real one."""
    monkeypatch.setenv("SWEETSPOT_ORIGIN_KEY", str(tmp_path / "origin.key"))


def pytest_addoption(parser):
    parser.addoption("--sim", action="store_true",
                     help="run tests against the byte-level simulator (tests/sim.py) instead of FakePedal")
    parser.addoption("--record", action="store_true",
                     help="with the simulator, record transcripts to tests/transcripts/ (tests/recorder.py)")
    parser.addoption("--record-hx", action="store_true",
                     help="record the HX One tests' transcripts to tests/transcripts/hx/ (tests/recorder.py, design C9)")


def pytest_configure(config):
    """With --sim, every `from fake import FakePedal` gets SimPedal: a real Pedal on the byte simulator
    (docs/browser design ADR-B3), so the existing tests exercise real bytes."""
    if config.getoption("--sim") or config.getoption("--record"):
        import fake
        import sim
        fake.OriginalFakePedal = fake.FakePedal  # tests/test_sim.py compares the two
        fake.FakePedal = sim.SimPedal
