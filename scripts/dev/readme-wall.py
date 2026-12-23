"""Arrange screenshots of the four apps into the README picture of chats that work together.

The screenshots are taken by hand from example chats and stay outside Git. Cut them to the chat itself:
no sidebar, account name, other chat titles or credential paths. Needs Pillow and the Segoe UI font.
    python scripts/dev/readme-wall.py <folder with claude, codex, antigravity and deepseek .png> <output.webp>
"""
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageFont

WIDTH, EDGE, GAP, LABEL, RADIUS = 2400, 70, 56, 62, 24
COLUMNS = [[("claude", "Claude"), ("antigravity", "Antigravity")], [("codex", "Codex"), ("deepseek", "DeepSeek Harness")]]
CORNERS = [(205, 216, 246), (228, 213, 240), (214, 232, 240), (246, 222, 210)]


def main(folder, output):
    font = ImageFont.truetype("C:/Windows/Fonts/segoeuib.ttf", 34)
    columns = [[(label, Image.open(Path(folder) / (name + ".png")).convert("RGB")) for name, label in column] for column in COLUMNS]
    # Column widths that make both columns equally high without cutting or stretching a screenshot.
    ratios = [sum(image.height / image.width for _, image in column) for column in columns]
    room = WIDTH - 2 * EDGE - GAP
    widths = [round(room * ratios[1] / sum(ratios))]
    widths.append(room - widths[0])
    height = 2 * EDGE + GAP + 2 * LABEL + round(widths[0] * ratios[0])
    corners = Image.new("RGB", (2, 2))
    corners.putdata(CORNERS)
    wall = corners.resize((WIDTH, height), Image.BICUBIC)
    x = EDGE
    for column, width in zip(columns, widths):
        y = EDGE
        for label, image in column:
            image = image.resize((width, round(image.height * width / image.width)), Image.LANCZOS)
            ImageDraw.Draw(wall).text((x + 6, y + 4), label, font=font, fill=(45, 45, 60))
            y += LABEL
            shape = Image.new("L", image.size, 0)
            ImageDraw.Draw(shape).rounded_rectangle((0, 0, image.width - 1, image.height - 1), RADIUS, fill=255)
            shadow = Image.new("L", wall.size, 0)
            shadow.paste(shape.point(lambda value: value * 90 // 255), (x, y + 14))
            wall.paste((40, 40, 70), (0, 0), shadow.filter(ImageFilter.GaussianBlur(22)))
            wall.paste(image, (x, y), shape)
            y += image.height + GAP
        x += width + GAP
    wall.save(output, quality=88, method=6)
    print(output, wall.size, Path(output).stat().st_size)


if __name__ == "__main__":
    main(*sys.argv[1:3])
