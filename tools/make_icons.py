"""Draws the toolbar icons: a white four-point spark on a blue-to-violet-to-coral tile.
Run: python3 tools/make_icons.py   (needs Pillow). Output: icons/icon16.png, icon48.png, icon128.png."""
from PIL import Image, ImageDraw
import math

S = 1024  # draw large, then downscale for smooth edges

def lerp(a, b, t): return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))

def tile():
    stops = [(0.0, (66, 133, 244)), (0.62, (155, 114, 203)), (1.0, (217, 101, 112))]
    img = Image.new("RGB", (S, S))
    px = img.load()
    for y in range(S):
        for x in range(S):
            t = (x + y) / (2 * (S - 1))
            for (t0, c0), (t1, c1) in zip(stops, stops[1:]):
                if t0 <= t <= t1:
                    px[x, y] = lerp(c0, c1, (t - t0) / (t1 - t0))
                    break
    mask = Image.new("L", (S, S), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, S - 1, S - 1), radius=int(S * 0.22), fill=255)
    out = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    out.paste(img, (0, 0), mask)
    return out

def spark(cx, cy, r, p=0.62, n=720):
    # astroid-like four-point star: |x|^p + |y|^p = 1
    pts = []
    for i in range(n):
        a = 2 * math.pi * i / n
        c, s = math.cos(a), math.sin(a)
        x = math.copysign(abs(c) ** (2 / p), c)
        y = math.copysign(abs(s) ** (2 / p), s)
        pts.append((cx + x * r, cy + y * r))
    return pts

base = tile()
d = ImageDraw.Draw(base)
d.polygon(spark(S / 2, S / 2, S * 0.36), fill=(255, 255, 255, 255))
# a small second spark, top right, like a twinkle
d.polygon(spark(S * 0.76, S * 0.25, S * 0.09), fill=(255, 255, 255, 235))

for size in (16, 48, 128):
    base.resize((size, size), Image.LANCZOS).save(f"icons/icon{size}.png")
    print("wrote icons/icon%d.png" % size)
