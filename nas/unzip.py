#!/usr/bin/env python3
# Extract a zip into <outdir>, rejecting path traversal entries.
import os
import shutil
import sys
import zipfile


def fixed_name(info):
    name = info.filename.replace('\\', '/')
    if not (info.flag_bits & 0x800):
        try:
            name = name.encode('cp437').decode('gbk')
        except Exception:
            pass
    return name


def main():
    zpath, out = sys.argv[1], os.path.abspath(sys.argv[2])
    os.makedirs(out, exist_ok=True)
    with zipfile.ZipFile(zpath) as z:
        for info in z.infolist():
            name = fixed_name(info)
            mode = info.external_attr >> 16
            if mode and (mode & 0o170000) == 0o120000:
                continue  # skip symlinks
            target = os.path.abspath(os.path.join(out, name))
            if not (target == out or target.startswith(out + os.sep)):
                print('unsafe path: ' + name, file=sys.stderr)
                return 2
            if name.endswith('/') or info.is_dir():
                os.makedirs(target, exist_ok=True)
                continue
            os.makedirs(os.path.dirname(target), exist_ok=True)
            with z.open(info) as src, open(target, 'wb') as dst:
                shutil.copyfileobj(src, dst)
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
