#!/usr/bin/env python3
"""Make the WebP copies of the site photos: images/webp/NAME-WIDTH.webp.

For each images/*.jpg (except og-share.jpg, which only link previews use) this
writes copies 400, 640 and 800 px wide (when smaller than the photo) and one at
full width, quality 72 (looks the same as 80 on these photos, about 20% smaller). Existing copies are kept; pass --force to remake them.

Usage (from the repo root; needs Pillow):  python3 scripts/make-webp.py
"""
import glob
import os
import sys

from PIL import Image

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "fresh_for_less_website_v11_complete", "images")
force = "--force" in sys.argv

for jpg in sorted(glob.glob(os.path.join(ROOT, "*.jpg"))):
    name = os.path.basename(jpg)[:-4]
    if name == "og-share":
        continue
    im = Image.open(jpg)
    im.load()
    w0, h0 = im.size
    widths = [w for w in (400, 640, 800) if w < w0 - 60] + [w0]
    for w in widths:
        out = os.path.join(ROOT, "webp", f"{name}-{w}.webp")
        if os.path.exists(out) and not force:
            continue
        os.makedirs(os.path.dirname(out), exist_ok=True)
        copy = im if w == w0 else im.resize((w, round(h0 * w / w0)), Image.LANCZOS)
        copy.save(out, "WEBP", quality=72, method=6)
        print("wrote", os.path.relpath(out))
