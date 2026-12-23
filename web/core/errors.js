// Python's exception hierarchy, where ported code relies on it: CrcError, DumpFormatError, PatchError,
// OutOfRange, UnsafeMessage and UsageError are all ValueError subclasses in Python, and code such as
// device.py ("except ValueError") and web/worker.py ("except (UsageError, PatchError, ValueError)") catches them that way.
export class ValueError extends Error { constructor(m) { super(m); this.name = "ValueError"; } }
// guard.UnsafeMessage: every message a guard refuses (design ADR-H3). It lives here so other device guards'
// errors can extend it and the transport's refusal hook covers them all; guard.js re-exports it.
export class UnsafeMessage extends ValueError { constructor(m) { super(m); this.name = "UnsafeMessage"; } }
