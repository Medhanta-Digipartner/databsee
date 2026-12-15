#!/usr/bin/env python3
"""D-223 display-only check: is a product's new image its old image plus changed web files only?

Usage: deploy/image-diff.py <old.tar> <new.tar> <out dir>     (each tar from "docker export" of a created container)
Compares every file by content (sha256), mode and link target. When every changed, added or removed file lies in one
web folder (the nearest folder above them that holds an index.html in the new image; never "/" and never under
node_modules) it writes <out dir>/static/ (the changed and added files, relative to that folder) and
<out dir>/static.json ({"webroot", "files", "removed"}) and exits 0. Otherwise it prints why and exits 3: the release
then ships the whole image (lane "app"). The image settings (command, environment, user ...) are compared by
deploy/bundle.sh.
"""
import hashlib, json, os, posixpath, sys, tarfile

# Written by "docker create" in every container: never part of the image.
IGNORED = {'.dockerenv', 'etc/hostname', 'etc/hosts', 'etc/resolv.conf', 'etc/mtab'}
SERVER_CODE = ('.cjs', '.mjs', '.ts', '.cts', '.mts', '.sql', '.py', '.sh', '.node', '.so')


def index(path):
    """path -> (kind, digest or link, mode) for every file and link of an exported container."""
    out = {}
    with tarfile.open(path) as t:
        for m in t:
            name = m.name.lstrip('./').rstrip('/')
            if not name or name in IGNORED or m.isdir():
                continue
            if m.isfile():
                h = hashlib.sha256()
                f = t.extractfile(m)
                for chunk in iter(lambda: f.read(1 << 20), b''):
                    h.update(chunk)
                out[name] = ('f', h.hexdigest(), m.mode)
            elif m.issym() or m.islnk():
                out[name] = ('l', m.linkname, m.mode)
            else:
                out[name] = ('o', '', m.mode)
    return out


def main(old_tar, new_tar, out):
    old, new = index(old_tar), index(new_tar)
    changed = sorted(p for p in new if old.get(p) != new[p])
    removed = sorted(p for p in old if p not in new)
    paths = changed + removed
    if not paths:
        return refuse('the images hold the same files: nothing to ship as static')
    root = posixpath.dirname(posixpath.commonpath(paths)) if len(paths) == 1 else posixpath.commonpath(paths)
    while root and f'{root}/index.html' not in new:
        root = posixpath.dirname(root)
    if not root:
        return refuse(f'changed files are not all in one web folder (e.g. {paths[0]}, {paths[-1]})')
    if 'node_modules' in root.split('/'):
        return refuse(f'{root} is inside node_modules')
    for p in paths:
        if p.endswith(SERVER_CODE):
            return refuse(f'{p} is not a web file')
        if p in new and new[p][0] != 'f':
            return refuse(f'{p} is a link or special file')
    files = [p for p in changed]
    with tarfile.open(new_tar) as t:
        for m in t:
            name = m.name.lstrip('./').rstrip('/')
            if name in files:
                dest = os.path.join(out, 'static', posixpath.relpath(name, root))
                os.makedirs(os.path.dirname(dest), exist_ok=True)
                with t.extractfile(m) as src, open(dest, 'wb') as dst:
                    dst.write(src.read())
                os.chmod(dest, m.mode & 0o755 | 0o444)
    rel = lambda ps: [posixpath.relpath(p, root) for p in ps]
    with open(os.path.join(out, 'static.json'), 'w') as f:
        json.dump({'webroot': '/' + root, 'files': rel(files), 'removed': rel(removed)}, f)
    print(f'static: {len(files)} changed, {len(removed)} removed in /{root}')
    return 0


def refuse(why):
    print(f'not static: {why}')
    return 3


if __name__ == '__main__':
    if len(sys.argv) != 4:
        sys.exit(__doc__)
    sys.exit(main(*sys.argv[1:]))
