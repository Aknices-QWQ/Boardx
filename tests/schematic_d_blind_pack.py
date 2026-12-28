# Copyright (C) 2026 Boardx contributors
# SPDX-License-Identifier: AGPL-3.0-only
# Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

"""Package visually verified native PNG exports without disclosing their origin."""

import argparse
import csv
import hashlib
import io
import json
from pathlib import Path
import secrets
from zipfile import ZIP_DEFLATED, ZipFile

from PIL import Image


RUBRIC = """# 原理图匿名评阅

请以相同缩放查看所有 PNG，先独立评分，再写下每张图最影响阅读的一点。不要打开或询问来源映射。
每项填 0、1 或 2：0 = 无法辨认或容易误读；1 = 能辨认但需要放大或反复追踪；2 = 一眼能读懂。无法判断留空并注明原因。

| 列 | 评阅内容 |
| --- | --- |
| flow | 能否从接口辨认输入、输出和主信号方向 |
| return | 返回线是否与主信号线清楚区分，能否顺利追踪 |
| junction | 能否明确判断三支路共用接点并追到各端 |
| labels | 位号、阻值、引脚编号和说明文字是否可读 |
| spacing | 说明、器件和导线是否无明显重叠，留白是否便于阅读 |

在 `scores.csv` 中给每张图填写一行。`notes` 用来记录模糊、遮挡、误读或看不到的具体位置；若两张图难以区分，也请如实记录。此表只评图面，电气验收另有记录。
"""


def digest(data):
    return hashlib.sha256(data).hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--method', required=True, help='Use one visually verified export method throughout')
    parser.add_argument('--crop', nargs=4, type=int, metavar=('LEFT', 'TOP', 'RIGHT', 'BOTTOM'),
                        help='An optional identical pixel crop for all images')
    parser.add_argument('output', type=Path, help='New output directory; keep the private key outside the ZIP')
    parser.add_argument('audits', nargs='+', type=Path, help='Read-only render evidence directories')
    args = parser.parse_args()
    if len(args.audits) < 2:
        parser.error('at least two render evidence directories are required')

    samples = []
    dimensions = None
    version = None
    for directory in args.audits:
        directory = directory.resolve(strict=True)
        evidence = json.loads((directory / 'render-audit.json').read_text(encoding='utf-8'))
        assert evidence['unchanged'], f'{directory}: edited or unverified design'
        version = version or evidence['version']
        assert evidence['version'] == version, 'Different renderer version'
        [entry] = [item for item in evidence['exports'] if item['method'] == args.method and item['format'] == 'png']
        file = Path(entry['file'])
        assert file.name == str(file), f'{directory}: expected a local PNG filename'
        native = (directory / file).read_bytes()
        assert digest(native) == entry['sha256'], f'{directory}: PNG differs from audited export'
        with Image.open(io.BytesIO(native)) as source:
            assert source.format == 'PNG'
            dimensions = dimensions or source.size
            assert source.size == dimensions, 'The render dimensions differ'
            rgba = source.convert('RGBA')
            if args.crop:
                left, top, right, bottom = args.crop
                assert 0 <= left < right <= rgba.width and 0 <= top < bottom <= rgba.height, 'Crop is out of bounds'
                cropped = rgba.crop(args.crop)
                rgba.close()
                rgba = cropped
            # Use a newly created image so source PNG metadata is not copied.
            with Image.frombytes('RGBA', rgba.size, rgba.tobytes()) as clean:
                buffer = io.BytesIO()
                clean.save(buffer, format='PNG')
            rgba.close()
        samples.append((secrets.token_hex(4).upper(), buffer.getvalue(), directory, entry))

    secrets.SystemRandom().shuffle(samples)
    assert len({item[0] for item in samples}) == len(samples)
    args.output.mkdir()
    score_sheet = io.StringIO(newline='')
    table = csv.writer(score_sheet)
    table.writerow(['image', 'flow', 'return', 'junction', 'labels', 'spacing', 'notes'])
    private_key = []
    packet = args.output / 'schematic-blind-review.zip'
    with ZipFile(packet, 'x', compression=ZIP_DEFLATED) as archive:
        for token, png, directory, entry in samples:
            image = f'{token}.png'
            archive.writestr(image, png)
            table.writerow([image, '', '', '', '', '', ''])
            private_key.append(dict(image=image, audit=str(directory), export=entry['file'],
                                    nativeSha256=entry['sha256'], reviewSha256=digest(png)))
        archive.writestr('REVIEW.md', RUBRIC)
        archive.writestr('scores.csv', score_sheet.getvalue())
    (args.output / 'private-key.json').write_text(json.dumps(dict(method=args.method, rendererVersion=version,
        nativeDimensions=dimensions, crop=args.crop, samples=private_key), indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
    print(f'{packet}: {len(samples)} anonymous images, review rubric and empty score sheet')


if __name__ == '__main__':
    main()
