// An in-memory file tree with the POSIX behaviour the ported code relies on (Python's pathlib/os calls in
// ops.py and web/worker.py): absolute "/"-separated paths, files, directories, symlinks, permission bits,
// modification times, and Python's OSError texts. The engine's backups live in it; B4 persists it in
// IndexedDB (design ADR-B6). Errors carry errno/strerror/filename like Python's, so messages compare.

export class OSError extends Error {
  constructor(errno, strerror, filename = null) {
    super(filename === null ? `[Errno ${errno}] ${strerror}` : `[Errno ${errno}] ${strerror}: ${pyq(filename)}`);
    this.name = "OSError"; this.errno = errno; this.strerror = strerror; this.filename = filename;
  }
}
export class FileNotFoundError extends OSError { constructor(f) { super(2, "No such file or directory", f); this.name = "FileNotFoundError"; } }
export class FileExistsError extends OSError { constructor(f) { super(17, "File exists", f); this.name = "FileExistsError"; } }
export class PermissionError extends OSError { constructor(f) { super(13, "Permission denied", f); this.name = "PermissionError"; } }
export class IsADirectoryError extends OSError { constructor(f) { super(21, "Is a directory", f); this.name = "IsADirectoryError"; } }
export class NotADirectoryError extends OSError { constructor(f) { super(20, "Not a directory", f); this.name = "NotADirectoryError"; } }

// Python's repr of a str, as OSError prints filenames
export const pyq = (s) => (s.includes("'") && !s.includes('"') ? `"${s}"` : `'${s.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`);

// ---- paths (posixpath) ----------------------------------------------------------------------------
export function normpath(p) {
  const out = [];
  for (const part of p.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop(); else out.push(part);
  }
  return "/" + out.join("/");
}
export const join = (...parts) => normpath(parts.join("/"));
export const parent = (p) => { const n = normpath(p); return n === "/" ? "/" : n.slice(0, n.lastIndexOf("/")) || "/"; };
export const basename = (p) => normpath(p).split("/").pop();
// Path.with_suffix: replace the last suffix of the name
export function with_suffix(p, suffix) {
  const name = basename(p), dot = name.lastIndexOf(".");
  return join(parent(p), (dot > 0 ? name.slice(0, dot) : name) + suffix);
}
export function relative_to(p, base) {
  const a = normpath(p), b = normpath(base);
  if (a === b) return ".";
  if (!a.startsWith(b === "/" ? "/" : b + "/")) throw new Error(`${pyq(a)} is not in the subpath of ${pyq(b)}`);
  return a.slice(b === "/" ? 1 : b.length + 1);
}

export class MemFS {
  constructor({ clock = () => 0 } = {}) {
    this.nodes = new Map([["/", { type: "dir", mode: 0o755, mtime: 0 }]]);
    this.clock = clock; this.tick = 0;
  }

  _stamp() { this.tick += 1; return this.clock() + this.tick * 1e-6; }

  // follow symlinks (a link's target is stored as written)
  _resolve(p, depth = 0) {
    let cur = "/";
    for (const part of normpath(p).split("/").filter(Boolean)) {
      cur = join(cur, part);
      const n = this.nodes.get(cur);
      if (n && n.type === "symlink") {
        if (depth > 20) throw new OSError(40, "Too many levels of symbolic links", p);
        cur = this._resolve(n.target.startsWith("/") ? n.target : join(parent(cur), n.target), depth + 1);
      }
    }
    return cur;
  }

  resolve(p) { return this._resolve(p); }
  lnode(p) { return this.nodes.get(normpath(p)) ?? null; }   // without following a final symlink
  node(p) { return this.nodes.get(this._resolve(p)) ?? null; }
  exists(p) { return this.node(p) !== null; }
  is_dir(p) { return this.node(p)?.type === "dir"; }
  is_file(p) { return this.node(p)?.type === "file"; }
  is_symlink(p) { return this.lnode(p)?.type === "symlink"; }

  _searchable(p) {  // every ancestor directory must be searchable (x bit)
    for (let d = parent(this._resolve(p)); ; d = parent(d)) {
      const n = this.nodes.get(d);
      if (n && !(n.mode & 0o100)) throw new PermissionError(p);
      if (d === "/") break;
    }
  }

  stat(p) {
    this._searchable(p);
    const n = this.node(p);
    if (!n) throw new FileNotFoundError(p);
    return { type: n.type, mode: n.mode, mtime: n.mtime, size: n.data?.length ?? 0 };
  }

  access_w(p) {  // os.access(p, W_OK | X_OK) for a directory
    const n = this.node(p);
    return !!n && n.type === "dir" && (n.mode & 0o300) === 0o300;
  }

  mkdir(p, { parents = false, exist_ok = false, mode = 0o755 } = {}) {
    const n = normpath(p);
    const existing = this.node(n);
    if (existing) {
      if (exist_ok && existing.type === "dir") return;
      throw new FileExistsError(n);
    }
    const up = parent(n);
    if (!this.exists(up)) {
      if (!parents) throw new FileNotFoundError(n);
      this.mkdir(up, { parents: true, exist_ok: true });
    }
    const pn = this.node(up);
    if (pn.type !== "dir") throw new NotADirectoryError(n);
    if ((pn.mode & 0o300) !== 0o300) throw new PermissionError(n);
    this.nodes.set(this._resolve(up) === up ? n : join(this._resolve(up), basename(n)), { type: "dir", mode, mtime: this._stamp() });
    pn.mtime = this._stamp();
  }

  write(p, data, { exclusive = false, mode = 0o644 } = {}) {
    const n = this._resolve(p), up = parent(n);
    const pn = this.nodes.get(up);
    if (!pn) throw new FileNotFoundError(p);
    if (pn.type !== "dir") throw new NotADirectoryError(p);
    const existing = this.nodes.get(n);
    if (existing && exclusive) throw new FileExistsError(p);
    if (existing && existing.type === "dir") throw new IsADirectoryError(p);
    if (existing ? !(existing.mode & 0o200) : (pn.mode & 0o300) !== 0o300) throw new PermissionError(p);
    this.nodes.set(n, { type: "file", mode: existing?.mode ?? mode, mtime: this._stamp(), data: Uint8Array.from(data) });
    if (!existing) pn.mtime = this._stamp();
  }

  read(p) {
    this._searchable(p);
    const n = this.node(p);
    if (!n) throw new FileNotFoundError(p);
    if (n.type === "dir") throw new IsADirectoryError(p);
    if (!(n.mode & 0o400)) throw new PermissionError(p);
    return n.data;
  }

  read_text(p) { return new TextDecoder("utf-8", { fatal: true }).decode(this.read(p)); }

  // directory entries (names), sorted; Python's iterdir/scandir order is the file system's, and the ported
  // callers sort or compare as sets where order matters
  list(p) {
    this._searchable(p);
    const n = this.node(p);
    if (!n) throw new FileNotFoundError(p);
    if (n.type !== "dir") throw new NotADirectoryError(p);
    if (!(n.mode & 0o400)) throw new PermissionError(p);
    const d = this._resolve(p), pre = d === "/" ? "/" : d + "/";
    return [...this.nodes.keys()].filter((k) => k.startsWith(pre) && k !== d && !k.slice(pre.length).includes("/"))
      .map((k) => k.slice(pre.length)).sort();
  }

  unlink(p) {
    const n = normpath(p);
    if (!this.nodes.has(n)) throw new FileNotFoundError(p);
    this.nodes.delete(n);
  }

  rmtree(p) {
    const n = normpath(p);
    for (const k of [...this.nodes.keys()]) if (k === n || k.startsWith(n + "/")) this.nodes.delete(k);
  }

  symlink(target, p) { this.nodes.set(normpath(p), { type: "symlink", target, mode: 0o777, mtime: this._stamp() }); }
  chmod(p, mode) { const n = this.node(p); if (!n) throw new FileNotFoundError(p); n.mode = mode; }
}
