"""Draw the home-screen icons (book on a coloured square, same as the favicon) into icons/.

Usage (from the app folder):  <python with Pillow> tools/make_icons.py BG FG
e.g. Daily Reading: 1f3b2d d4b35c   ·   Juzi Reading: f07a2e fff6ec
"""
import math
import pathlib
import sys
from PIL import Image, ImageDraw

bg, fg = ("#" + sys.argv[1], "#" + sys.argv[2]) if len(sys.argv) > 2 else ("#1f3b2d", "#d4b35c")


def arc(cx, cy, f, n=12):
    return [f(cx, cy, math.radians(90 * i / n)) for i in range(n + 1)]


# The favicon's book, on a 32-unit grid.
BOOK = ([(8, 9)] + arc(15, 11, lambda x, y, t: (x + 2 * math.sin(t), y - 2 * math.cos(t)))
        + arc(15, 24, lambda x, y, t: (x + 2 * math.cos(t), y - 2 * math.sin(t))) + [(8, 22)])
RIGHT = ([(24, 9)] + arc(19, 11, lambda x, y, t: (x - 2 * math.sin(t), y - 2 * math.cos(t)))
         + arc(19, 24, lambda x, y, t: (x - 2 * math.cos(t), y - 2 * math.sin(t))) + [(24, 22)])


def icon(size, scale, radius):
    big = size * 4
    im = Image.new("RGBA", (big, big), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    d.rounded_rectangle([0, 0, big - 1, big - 1], radius=int(radius * big), fill=bg)
    k = big / 32 * scale
    for shape in (BOOK, RIGHT):
        d.polygon([(big / 2 + (x - 16) * k, big / 2 + (y - 16.5) * k) for x, y in shape], fill=fg)
    sx = big / 2 + (17 - 16) * k  # the spine: a thin gap between the two pages
    d.line([(sx, big / 2 + (10.6 - 16.5) * k), (sx, big / 2 + (24.6 - 16.5) * k)], fill=bg, width=max(2, int(k * 0.55)))
    return im.resize((size, size), Image.LANCZOS)


out = pathlib.Path("icons")
out.mkdir(exist_ok=True)
icon(180, 1.3, 0).convert("RGB").save(out / "apple-touch-icon.png")  # iOS rounds the corners itself
icon(192, 1.3, 0.16).save(out / "icon-192.png")
icon(512, 1.3, 0.16).save(out / "icon-512.png")
icon(512, 1.0, 0).convert("RGB").save(out / "icon-maskable-512.png")  # Android crops it to its own shape
print("icons/ written:", ", ".join(sorted(p.name for p in out.iterdir())))
