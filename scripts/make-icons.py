# Regenerates icons/icon-{16,32,48,128}.png. Usage: python3 scripts/make-icons.py icons  (needs Pillow)
import sys
from PIL import Image, ImageDraw
out = sys.argv[1]
S = 1024
img = Image.new('RGBA', (S, S), (0, 0, 0, 0))
d = ImageDraw.Draw(img)
# Rounded tile, warm amber
d.rounded_rectangle([0, 0, S - 1, S - 1], radius=230, fill=(180, 83, 10, 255))
# Cookie with a bite: draw cookie, then punch bite circles with tile colour
cx, cy, r = 512, 540, 330
cookie = (255, 236, 210, 255)
d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=cookie)
for bx, by, br in [(800, 300, 125), (705, 215, 95), (860, 430, 85)]:
    d.ellipse([bx - br, by - br, bx + br, by + br], fill=(180, 83, 10, 255))
# Chips
chip = (120, 53, 15, 255)
for x, y, rr in [(400, 430, 52), (580, 600, 58), (380, 680, 46), (560, 400, 36), (690, 720, 34)]:
    d.ellipse([x - rr, y - rr, x + rr, y + rr], fill=chip)
for size in (16, 32, 48, 128):
    img.resize((size, size), Image.LANCZOS).save(f'{out}/icon-{size}.png')
