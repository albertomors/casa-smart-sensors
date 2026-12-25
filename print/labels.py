#!/usr/bin/env python3
"""The three sensor labels, from print/labels-art.jpeg (generated with Gemini).

Writes print/label-<name>.png, each at its cut size, and print/labels.pdf: one of each on A4,
with cut marks, to print at 100%. A label is 33 mm tall and about 22.8 mm wide: it fits on the
lid between the two screws (26.3 mm free) and clear of the grille."""
import pathlib
from PIL import Image, ImageDraw, ImageFont

HERE = pathlib.Path(__file__).resolve().parent
TALL, DPI = 33, 1200
MM = DPI / 25.4
art = Image.open(HERE / "labels-art.jpeg").convert("L")
w, h = art.size


def runs(hits):
    """Consecutive positions grouped together, as (first, last)."""
    out = []
    for p in hits:
        if out and p - out[-1][1] <= 2: out[-1][1] = p
        else: out.append([p, p])
    return out


# The frames are the only lines that are dark over most of a card's height or width.
px = art.load()
rows = range(int(h * .25), int(h * .75), 5)
sides = runs([x for x in range(w) if sum(px[x, y] < 120 for y in rows) > .9 * len(rows)])
assert len(sides) == 6, sides
cards = [(sides[i][0], sides[i + 1][1]) for i in (0, 2, 4)]
cols = range(cards[0][0] + 10, cards[0][1] - 10, 5)
ends = runs([y for y in range(h) if sum(px[x, y] < 120 for x in cols) > .9 * len(cols)])
assert len(ends) == 2, ends
top, bottom = ends[0][0], ends[1][1]
rim = round((bottom - top) * .036)              # paper around the frame, as in the picture

sheet = Image.new("L", (round(210 * MM), round(297 * MM)), 255)
draw = ImageDraw.Draw(sheet)
thin = round(.15 * MM)
for k, (name, (left, right)) in enumerate(zip(("cavallo", "pedone", "torre"), cards)):
    card = art.crop((left - rim, top - rim, right + rim + 1, bottom + rim + 1))
    wide = TALL * card.width / card.height
    card = card.resize((round(wide * MM), round(TALL * MM)), Image.LANCZOS)
    card = card.point(lambda v: max(0, min(255, round((v - 90) * 255 / (175 - 90)))))   # paper to white, ink to black
    card.save(HERE / f"label-{name}.png", dpi=(DPI, DPI))
    x, y = round((50 + k * 38) * MM), round(45 * MM)
    sheet.paste(card, (x, y))
    for a in (x, x + card.width):
        for b, d in ((y, -1), (y + card.height, 1)): draw.line((a, b + d * .8 * MM, a, b + d * 4 * MM), 0, thin)
    for b in (y, y + card.height):
        for a, d in ((x, -1), (x + card.width, 1)): draw.line((a + d * .8 * MM, b, a + d * 4 * MM, b), 0, thin)
    print(name, f"{wide:.1f} x {TALL} mm")
x, y = 50 * MM, 100 * MM
draw.line((x, y, x + 100 * MM, y), 0, thin * 2)
for i in (0, 5, 10): draw.line((x + i * 10 * MM, y, x + i * 10 * MM, y + 3 * MM), 0, thin * 2)
font = ImageFont.truetype("DejaVuSans.ttf", round(3 * MM))
draw.text((x, y + 5 * MM), "Stampa al 100%: questa riga deve misurare 100 mm.", 0, font)
sheet.save(HERE / "labels.pdf", resolution=DPI)
