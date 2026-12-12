#!/usr/bin/env python3
"""RallyFlare のアイコン一式を生成する(要 Pillow + Google Chrome)。

    python tools/make-icons.py

正本はこのスクリプトが組み立てる SVG。SVG を Chrome のヘッドレスで大きくラスタ化し、
Pillow で各サイズへ縮小する(cairosvg 等の追加パッケージは不要)。
Chrome の場所は環境変数 CHROME で上書きできる。

図案: 濃紺の地に、左下から右上へ打ち上がる信号弾(フレア)の軌跡と、先端の閃光(四芒星)。
サイズごとに描き分ける(小さいほど細部を捨て、線を太く、星を大きくする):

    full  … 180px 以上。地はグラデーション、尾は 青→橙→琥珀、閃光は 8 光条+芯+光暈
    small … 32/48px と SVG ファビコン。地は単色、尾は 橙→琥珀 の太線、閃光は四芒星+芯
    tiny  … 16px。small をさらに太らせ、閃光は単色の四芒星だけ

出力(public/ 配下):

    favicon.ico                   16(tiny)/32/48(small) の 3 層。角丸タイル・角は透過
    icons/icon.svg                SVG ファビコン(small)。ダークモードでは地を明るめにする
    icons/apple-touch-icon.png    180。不透過・全面塗り・角丸なし(iOS が自分で丸める)
    icons/icon-192.png / -512.png マニフェスト purpose=any。角丸タイル・角は透過・余白なし
    icons/icon-maskable-512.png   マニフェスト purpose=maskable。不透過・全面塗り。
                                  図案は中央の半径 40% の円(セーフゾーン)内に収める
"""
import io
import math
import os
import shutil
import subprocess
import sys
import tempfile

from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
PUBLIC = os.path.normpath(os.path.join(HERE, '..', 'public'))
ICONS = os.path.join(PUBLIC, 'icons')

V = 512        # SVG の viewBox の一辺
RENDER = 1024  # Chrome でラスタ化する一辺(ここから縮小する)

NAVY = '#0e1a2e'         # manifest の background_color と同じ
NAVY_DARK_UI = '#1d3a6b'  # ダークモードのタブ上で地が沈まないよう、少し明るい紺
NAVY_TOP, NAVY_BOTTOM = '#17305a', '#09101e'
TAIL_BLUE = '#3f8ae0'    # テーマ色 #1c5cab を、濃紺の地で沈まない明るさにしたもの
ORANGE = '#eb6834'
AMBER = '#fab219'
CREAM = '#fff7e0'

# 図案のパラメータ(512 単位)。small / tiny の星の中心 (320,192) は 16px・32px の
# どちらの格子でも画素の境界に乗るので、縦横の光条が左右対称にくっきり出る。
DETAIL = {
    'full': dict(c=(318, 194), r_long=138, r_short=66, r_in=34,
                 tail=(100, 424), ctrl=(150, 236), w_tail=10, w_head=30),
    'small': dict(c=(320, 192), r_long=152, r_in=46,
                  tail=(96, 432), ctrl=(160, 262), w_tail=22, w_head=36),
    'tiny': dict(c=(320, 192), r_long=160, r_in=56,
                 tail=(96, 432), ctrl=(168, 272), w_tail=32, w_head=44),
}


def f(x):
    return ('%.1f' % x).rstrip('0').rstrip('.')


def star_path(cx, cy, r_long, r_in, r_short=None):
    """上下左右に長い光条を持つ星。r_short を渡すと斜めの短い光条を足して 8 光条にする。"""
    pts = []
    if r_short is None:
        for i in range(8):
            r = r_long if i % 2 == 0 else r_in
            a = i * math.pi / 4
            pts.append((cx + r * math.cos(a), cy - r * math.sin(a)))
    else:
        for i in range(16):
            r = r_in if i % 2 else (r_long if i % 4 == 0 else r_short)
            a = i * math.pi / 8
            pts.append((cx + r * math.cos(a), cy - r * math.sin(a)))
    return 'M' + 'L'.join('%s,%s' % (f(x), f(y)) for x, y in pts) + 'Z'


def trail_path(p0, p1, p2, w0, w1, n=48):
    """2 次ベジェに沿った、尾(p0, 半幅 w0)から先端(p2, 半幅 w1)へ太くなる帯。尾は丸める。"""
    left, right = [], []
    for i in range(n + 1):
        t = i / n
        u = 1 - t
        x = u * u * p0[0] + 2 * u * t * p1[0] + t * t * p2[0]
        y = u * u * p0[1] + 2 * u * t * p1[1] + t * t * p2[1]
        dx = 2 * u * (p1[0] - p0[0]) + 2 * t * (p2[0] - p1[0])
        dy = 2 * u * (p1[1] - p0[1]) + 2 * t * (p2[1] - p1[1])
        d = math.hypot(dx, dy)
        nx, ny = -dy / d, dx / d
        w = w0 + (w1 - w0) * t ** 1.3
        left.append((x + nx * w, y + ny * w))
        right.append((x - nx * w, y - ny * w))
    d = 'M%s,%s' % (f(left[0][0]), f(left[0][1]))
    d += ''.join('L%s,%s' % (f(x), f(y)) for x, y in left[1:])
    d += ''.join('L%s,%s' % (f(x), f(y)) for x, y in reversed(right))
    d += 'A%s,%s 0 0 0 %s,%s' % (f(w0), f(w0), f(left[0][0]), f(left[0][1]))
    return d + 'Z'


def build_svg(detail, shape, scale=1.0, px=None, dark_aware=False):
    """SVG 文字列を返す。

    detail: 'full' | 'small' | 'tiny'
    shape:  'square'(全面塗り・不透過) | 'rounded'(角丸タイル・角は透過)
    scale:  図案(地以外)を中心まわりに拡縮する。maskable のセーフゾーン合わせ用
    px:     ラスタ化用に width/height を固定する(配信する SVG では None)
    """
    p = DETAIL[detail]
    cx, cy = p['c']
    full = detail == 'full'
    out = ['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 %d %d"%s>'
           % (V, V, ' width="%d" height="%d"' % (px, px) if px else '')]
    out.append('<title>RallyFlare</title>')

    defs = []
    if full:
        defs.append('<linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">'
                    '<stop offset="0" stop-color="%s"/><stop offset="1" stop-color="%s"/>'
                    '</linearGradient>' % (NAVY_TOP, NAVY_BOTTOM))
        defs.append('<radialGradient id="glow" gradientUnits="userSpaceOnUse" cx="%d" cy="%d" r="190">'
                    '<stop offset="0" stop-color="%s" stop-opacity=".6"/>'
                    '<stop offset="1" stop-color="%s" stop-opacity="0"/>'
                    '</radialGradient>' % (cx, cy, ORANGE, ORANGE))
        stops = ((0, TAIL_BLUE), (.45, ORANGE), (1, AMBER))
    else:
        stops = ((0, ORANGE), (1, AMBER))
    defs.append('<linearGradient id="trail" gradientUnits="userSpaceOnUse" x1="%d" y1="%d" x2="%d" y2="%d">%s'
                '</linearGradient>' % (p['tail'] + p['c'] + (''.join(
                    '<stop offset="%s" stop-color="%s"/>' % (o, c) for o, c in stops),)))
    out.append('<defs>%s</defs>' % ''.join(defs))

    if dark_aware:
        out.append('<style>.bg{fill:%s}@media (prefers-color-scheme:dark){.bg{fill:%s}}</style>'
                   % (NAVY, NAVY_DARK_UI))
        fill = 'class="bg"'
    else:
        fill = 'fill="%s"' % ('url(#bg)' if full else NAVY)
    rx = ' rx="%d"' % (104 if full else 96) if shape == 'rounded' else ''
    out.append('<rect width="%d" height="%d"%s %s/>' % (V, V, rx, fill))

    if scale != 1.0:
        k = V / 2 * (1 - scale)
        out.append('<g transform="translate(%s %s) scale(%s)">' % (f(k), f(k), scale))
    if full:
        out.append('<circle cx="%d" cy="%d" r="190" fill="url(#glow)"/>' % (cx, cy))
    out.append('<path fill="url(#trail)" d="%s"/>'
               % trail_path(p['tail'], p['ctrl'], p['c'], p['w_tail'], p['w_head']))
    out.append('<path fill="%s" d="%s"/>' % (AMBER, star_path(cx, cy, p['r_long'], p['r_in'], p.get('r_short'))))
    if full:
        out.append('<path fill="%s" d="%s"/>' % (CREAM, star_path(cx, cy, 84, 19, 40)))
        out.append('<circle cx="%d" cy="%d" r="22" fill="#fff"/>' % (cx, cy))
    elif detail == 'small':
        out.append('<path fill="%s" d="%s"/>' % (CREAM, star_path(cx, cy, 80, 24)))
    if scale != 1.0:
        out.append('</g>')
    out.append('</svg>')
    return '\n'.join(out) + '\n'


def find_chrome():
    cands = [os.environ.get('CHROME'),
             r'C:\Program Files\Google\Chrome\Application\chrome.exe',
             r'C:\Program Files (x86)\Google\Chrome\Application\chrome.exe',
             '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
             shutil.which('google-chrome'), shutil.which('chromium'), shutil.which('chrome')]
    for c in cands:
        if c and os.path.exists(c):
            return c
    sys.exit('Chrome が見つかりません。環境変数 CHROME に実行ファイルのパスを指定してください。')


def rasterize(chrome, svg, work, name):
    """SVG 文字列を RENDER×RENDER の RGBA 画像にする(背景は透過)。"""
    src = os.path.join(work, name + '.svg')
    png = os.path.join(work, name + '.png')
    with open(src, 'w', encoding='utf-8', newline='\n') as fh:
        fh.write(svg)
    subprocess.run([chrome, '--headless=new', '--disable-gpu', '--hide-scrollbars',
                    '--force-device-scale-factor=1', '--default-background-color=00000000',
                    '--user-data-dir=' + os.path.join(work, 'profile'),
                    '--window-size=%d,%d' % (RENDER, RENDER),
                    '--screenshot=' + png, 'file:///' + src.replace('\\', '/')],
                   check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=120)
    img = Image.open(png).convert('RGBA')
    if img.size != (RENDER, RENDER):
        sys.exit('ラスタ化結果の大きさが想定外です: %r' % (img.size,))
    return img


def main():
    chrome = find_chrome()
    os.makedirs(ICONS, exist_ok=True)
    work = tempfile.mkdtemp(prefix='rallyflare-icons-')
    try:
        def shot(name, *a, **kw):
            return rasterize(chrome, build_svg(*a, px=RENDER, **kw), work, name)

        def down(img, size):
            return img.resize((size, size), Image.LANCZOS)

        full_square = shot('full-square', 'full', 'square')
        full_rounded = shot('full-rounded', 'full', 'rounded')
        # 図案の最遠点(尾の端)が中心から約 240/512。0.84 倍で半径 40%(205)のセーフゾーンに収まる
        full_maskable = shot('full-maskable', 'full', 'square', scale=0.84)
        small_rounded = shot('small-rounded', 'small', 'rounded')
        tiny_rounded = shot('tiny-rounded', 'tiny', 'rounded')

        def save_png(img, name):
            img.save(os.path.join(ICONS, name), optimize=True)
            print('wrote icons/' + name)

        save_png(down(full_square, 180).convert('RGB'), 'apple-touch-icon.png')
        save_png(down(full_rounded, 192), 'icon-192.png')
        save_png(down(full_rounded, 512), 'icon-512.png')
        save_png(down(full_maskable, 512).convert('RGB'), 'icon-maskable-512.png')

        with open(os.path.join(ICONS, 'icon.svg'), 'w', encoding='utf-8', newline='\n') as fh:
            fh.write(build_svg('small', 'rounded', dark_aware=True))
        print('wrote icons/icon.svg')

        layers = [down(tiny_rounded, 16), down(small_rounded, 32), down(small_rounded, 48)]
        buf = io.BytesIO()
        layers[-1].save(buf, format='ICO', sizes=[(16, 16), (32, 32), (48, 48)],
                        append_images=layers[:-1])
        with open(os.path.join(PUBLIC, 'favicon.ico'), 'wb') as fh:
            fh.write(buf.getvalue())
        print('wrote favicon.ico')
    finally:
        shutil.rmtree(work, ignore_errors=True)


if __name__ == '__main__':
    main()
