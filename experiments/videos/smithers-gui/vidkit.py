"""Small drawing and timing kit shared by the three videos.

A Video is a list of scenes. A scene is a list of caption strings plus a draw
function; caption length sets the timing, and draw functions hang their motion
on caption start times, so picture and captions cannot drift apart.
"""
import functools, pathlib, subprocess
from PIL import Image, ImageDraw, ImageFont

W, H, FPS = 1280, 720, 24
MARGIN = 56
BAND_TOP = 626          # captions live below this line, scenes above it
BG, PANEL, GRID = (21, 23, 28), (31, 34, 41), (56, 60, 70)
INK, MUTED = (237, 232, 222), (165, 161, 152)
AMBER, TEAL, CORAL = (242, 165, 65), (91, 192, 190), (235, 110, 98)

FONT_DIR = pathlib.Path("/usr/share/fonts/truetype")
FACES = {
    "sans": FONT_DIR / "dejavu/DejaVuSans.ttf",
    "bold": FONT_DIR / "dejavu/DejaVuSans-Bold.ttf",
    "mono": FONT_DIR / "dejavu/DejaVuSansMono.ttf",
    "monob": FONT_DIR / "dejavu/DejaVuSansMono-Bold.ttf",
}


@functools.lru_cache(None)
def font(face, size):
    return ImageFont.truetype(str(FACES[face]), size)


def mix(a, b, k):
    return tuple(round(x + (y - x) * k) for x, y in zip(a, b))


def ease(t, start=0.0, dur=0.5):
    """0 before start, 1 after start + dur, smooth between."""
    k = min(1.0, max(0.0, (t - start) / dur))
    return k * k * (3 - 2 * k)


class Canvas:
    """Draws on one frame and remembers every text box for the layout checks."""

    def __init__(self):
        self.img = Image.new("RGB", (W, H), BG)
        self.d = ImageDraw.Draw(self.img)
        self.texts = []

    def text(self, xy, s, size=24, color=INK, face="sans", k=1.0, anchor="la", on=BG, zone="scene"):
        if k <= 0.01 or not s:
            return xy[0]
        f = font(face, size)
        self.d.text(xy, s, font=f, fill=mix(on, color, k), anchor=anchor)
        box = self.d.textbbox(xy, s, font=f, anchor=anchor)
        self.texts.append((box, s, zone))
        return box[2]

    def panel(self, box, k=1.0, fill=PANEL, edge=None, r=10, width=2):
        if k > 0.01:
            self.d.rounded_rectangle(box, r, fill=mix(BG, fill, k),
                                     outline=mix(BG, edge, k) if edge else None, width=width)

    def rect(self, box, color, k=1.0, on=BG):
        if k > 0.01 and box[2] >= box[0] and box[3] >= box[1]:
            self.d.rectangle(box, fill=mix(on, color, k))

    def line(self, pts, color, width=3, k=1.0, on=BG):
        if k > 0.01:
            self.d.line(pts, fill=mix(on, color, k), width=width, joint="curve")

    def arrow(self, a, b, color, grow=1.0, width=3):
        """Axis-aligned arrow from a to b, drawn up to the fraction grow."""
        if grow <= 0.01:
            return
        x, y = a[0] + (b[0] - a[0]) * grow, a[1] + (b[1] - a[1]) * grow
        self.d.line([a, (x, y)], fill=color, width=width)
        sx = (b[0] > a[0]) - (b[0] < a[0])
        sy = (b[1] > a[1]) - (b[1] < a[1])
        n = 9
        self.d.polygon([(x + sx * 2, y + sy * 2),
                        (x - sx * n - sy * 6, y - sy * n - sx * 6),
                        (x - sx * n + sy * 6, y - sy * n + sx * 6)], fill=color)

    def dot(self, x, y, r, color):
        self.d.ellipse((x - r, y - r, x + r, y + r), fill=color)

    def title(self, s, k=1.0):
        self.text((MARGIN, 72), s, 34, INK, "bold", k)

    def source(self, s, k=1.0):
        self.text((MARGIN, 594), s, 15, MUTED, "sans", k)

    def code(self, x, y, lines, first, size=19, k=1.0, lit=(), leading=29, on=PANEL):
        """Numbered source lines; `lit` line numbers are drawn at full strength."""
        for i, s in enumerate(lines):
            n = first + i
            strong = not lit or n in lit
            self.text((x + 44, y + i * leading), str(n), size - 3, MUTED, "mono", k * 0.8, "ra", on)
            self.text((x + 60, y + i * leading), s, size, INK if strong else MUTED, "mono", k, on=on)


def wrap(s, f, width):
    rows, row = [], ""
    for word in s.split():
        trial = f"{row} {word}".strip()
        if f.getlength(trial) > width and row:
            rows.append(row)
            row = word
        else:
            row = trial
    return rows + [row]


class Scene:
    def __init__(self, name, captions, draw, hold=0.6):
        self.name, self.draw, self.captions = name, draw, []
        t = 0.3
        for s in captions:
            dur = max(2.6, len(s) / 15.5 + 0.5)
            self.captions.append((t, t + dur, s))
            t += dur + 0.08
        self.duration = t + hold

    def at(self, i):
        return self.captions[i][0]


class Video:
    def __init__(self, slug, label, scenes):
        self.slug, self.label, self.scenes, t = slug, label, scenes, 0.0
        self.starts = []
        for s in scenes:
            self.starts.append(t)
            t += s.duration
        self.duration = t
        self.frames = round(t * FPS)

    def cues(self):
        return [(o + a, o + b, s) for o, sc in zip(self.starts, self.scenes) for a, b, s in sc.captions]

    def frame(self, n):
        t = n / FPS
        i = max(j for j, s in enumerate(self.starts) if s <= t + 1e-9)
        scene, local = self.scenes[i], t - self.starts[i]
        c = Canvas()
        scene.draw(c, local, scene)
        edge = min(ease(local, 0, 0.25), 1 - ease(local, scene.duration - 0.25, 0.25))
        if n == 0 or (i == len(self.scenes) - 1 and local > 1):
            edge = 1.0  # opening and closing frames stay fully lit
        if edge < 1:
            c.img = Image.blend(Image.new("RGB", (W, H), BG), c.img, edge)
            c.d = ImageDraw.Draw(c.img)
        self.chrome(c, t, i)
        for a, b, s in scene.captions:
            if a <= local < b:
                self.caption(c, s)
        return c

    def chrome(self, c, t, i):
        c.text((MARGIN, 26), "smithersai/gui", 17, AMBER, "monob", zone="chrome")
        c.text((W - MARGIN, 26), self.label, 17, MUTED, "sans", anchor="ra", zone="chrome")
        x = MARGIN
        usable = W - 2 * MARGIN - 6 * (len(self.scenes) - 1)
        for j, sc in enumerate(self.scenes):
            w = usable * sc.duration / self.duration
            c.rect((x, 54, x + w, 56), GRID)
            done = min(1, max(0, (t - self.starts[j]) / sc.duration))
            if done:
                c.rect((x, 54, x + w * done, 56), AMBER)
            x += w + 6

    def caption(self, c, s):
        rows = wrap(s, font("sans", 25), 1080)
        c.d.rectangle((0, BAND_TOP, W, H), fill=(11, 12, 15))
        y = BAND_TOP + 47 - 17 * len(rows)
        for r in rows:
            c.text((W / 2, y), r, 25, (255, 255, 255), anchor="ma", zone="caption", on=(11, 12, 15))
            y += 34

    def vtt(self):
        def ts(t):
            ms = round(t * 1000)
            return f"{ms // 3600000:02}:{ms // 60000 % 60:02}:{ms // 1000 % 60:02}.{ms % 1000:03}"
        cues = [f"{i}\n{ts(a)} --> {ts(b)}\n{s}\n" for i, (a, b, s) in enumerate(self.cues(), 1)]
        return "WEBVTT\n\n" + "\n".join(cues)

    def render(self, path):
        cmd = ["ffmpeg", "-y", "-v", "error", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}",
               "-r", str(FPS), "-i", "-", "-an", "-c:v", "libx264", "-preset", "medium", "-crf", "18",
               "-pix_fmt", "yuv420p", "-threads", "1", "-x264-params", "threads=1",
               "-movflags", "+faststart", str(path)]
        with subprocess.Popen(cmd, stdin=subprocess.PIPE) as p:
            for n in range(self.frames):
                p.stdin.write(self.frame(n).img.tobytes())
            p.stdin.close()
            if p.wait():
                raise RuntimeError("ffmpeg failed")
