#!/usr/bin/env python3
# Make a JPEG thumbnail: thumb.py <src> <dest> <max_size>
import os
import sys

from PIL import Image, ImageOps

src, dest, size = sys.argv[1], sys.argv[2], int(sys.argv[3])
size = max(64, min(size, 1024))
os.makedirs(os.path.dirname(dest), exist_ok=True)

with Image.open(src) as im:
    try:
        im = ImageOps.exif_transpose(im)
    except Exception:
        pass
    try:
        im.seek(0)
    except Exception:
        pass
    mode = im.mode
    if mode in ("RGBA", "LA", "P"):
        im = im.convert("RGBA")
        bg = Image.new("RGB", im.size, (24, 26, 32))
        bg.paste(im, mask=im.split()[-1])
        im = bg
    else:
        im = im.convert("RGB")
    im.thumbnail((size, size), Image.LANCZOS)
    tmp = dest + ".tmp"
    im.save(tmp, "JPEG", quality=72, optimize=True)
    os.replace(tmp, dest)
