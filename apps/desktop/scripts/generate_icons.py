"""Генерирует валидные PNG/ICO иконки Tauri v2 по фирменной геометрии Callega."""

import os
import random
from pathlib import Path
from PIL import Image, ImageDraw


def generate() -> None:
    root = Path(__file__).resolve().parent.parent
    out_dir = root / 'src-tauri' / 'icons'
    out_dir.mkdir(parents=True, exist_ok=True)

    size = 1024
    img = Image.new('RGBA', (size, size), (0, 0, 0, 0))

    # Графитовый градиентный squircle (#1B1C20 -> #0E0F12) + subtle film grain
    grad = Image.new('RGBA', (size, size), (0, 0, 0, 0))
    px = grad.load()
    assert px is not None
    rng = random.Random(42)
    for y in range(size):
        for x in range(size):
            t = (x + y) / (2.0 * (size - 1))
            r = int(27 * (1.0 - t) + 14 * t)
            g = int(28 * (1.0 - t) + 15 * t)
            b = int(32 * (1.0 - t) + 18 * t)
            n = rng.randint(-4, 4)
            px[x, y] = (
                max(0, min(255, r + n)),
                max(0, min(255, g + n)),
                max(0, min(255, b + n)),
                255,
            )

    mask = Image.new('L', (size, size), 0)
    ImageDraw.Draw(mask).rounded_rectangle(
        [32, 32, size - 32, size - 32], radius=224, fill=255
    )
    img.paste(grad, (0, 0), mask)

    border = Image.new('RGBA', (size, size), (0, 0, 0, 0))
    ImageDraw.Draw(border).rounded_rectangle(
        [34, 34, size - 34, size - 34],
        radius=222,
        outline=(255, 255, 255, 34),
        width=4,
    )
    img = Image.alpha_composite(img, border)

    # 7-узловой знак Callega (5x3 сетка, центральная симметрия 180°, пропорция 432x254)
    ldraw = ImageDraw.Draw(img)

    def tx(v: float) -> float:
        return 166.4 + v * 1.6

    def ty(v: float) -> float:
        return 308.8 + v * 1.6

    nodes = [
        (38, 127),
        (127, 38),
        (127, 216),
        (216, 127),
        (305, 38),
        (305, 216),
        (394, 127),
    ]
    bridges = [
        ((38, 127), (127, 38)),
        ((38, 127), (127, 216)),
        ((127, 38), (216, 127)),
        ((127, 216), (216, 127)),
        ((216, 127), (305, 38)),
        ((216, 127), (305, 216)),
        ((305, 38), (394, 127)),
        ((305, 216), (394, 127)),
    ]
    for (x1, y1), (x2, y2) in bridges:
        ldraw.line(
            [tx(x1), ty(y1), tx(x2), ty(y2)],
            fill=(255, 255, 255, 255),
            width=int(46 * 1.6),
        )

    rad = 38 * 1.6
    for cx, cy in nodes:
        ldraw.rounded_rectangle(
            [tx(cx) - rad, ty(cy) - rad, tx(cx) + rad, ty(cy) + rad],
            radius=int(26 * 1.6),
            fill=(255, 255, 255, 255),
        )

    hrad = 31 * 1.6
    for hx, hy in [(127, 127), (305, 127)]:
        ldraw.rounded_rectangle(
            [tx(hx) - hrad, ty(hy) - hrad, tx(hx) + hrad, ty(hy) + hrad],
            radius=int(20 * 1.6),
            fill=(20, 21, 25, 255),
        )

    img512 = img.resize((512, 512), Image.Resampling.LANCZOS)
    img256 = img.resize((256, 256), Image.Resampling.LANCZOS)
    img128 = img.resize((128, 128), Image.Resampling.LANCZOS)
    img32 = img.resize((32, 32), Image.Resampling.LANCZOS)

    img512.save(out_dir / 'icon.png')
    img256.save(out_dir / '128x128@2x.png')
    img128.save(out_dir / '128x128.png')
    img32.save(out_dir / '32x32.png')
    img512.save(
        out_dir / 'icon.ico',
        format='ICO',
        sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)],
    )
    print('Generated icons:', sorted(os.listdir(out_dir)))


if __name__ == '__main__':
    generate()
