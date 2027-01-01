#!/usr/bin/env python3
"""A deterministic agent-style shell session. Every line carries a unique id
(`#000123`), so a checker can say exactly which lines a viewer can still reach.

  workload.py paced   [n]   a build/test log at a human-visible pace
  workload.py burst   [n]   the same kind of lines as fast as the pty takes them
  workload.py pager         an alternate-screen program that draws and leaves
"""
import sys, time

RED, GREEN, YELLOW, DIM, BOLD, OFF = (f"\x1b[{c}m" for c in ("31", "32", "33", "2", "1", "0"))
WORDS = "resolve compile link bundle verify migrate index cache fetch retry commit rebase lint".split()


def line(i):
    tag = f"#{i:06d}"
    word = WORDS[i * 7 % len(WORDS)]
    if i % 997 == 500:
        return f"{tag} {RED}{BOLD}ERROR{OFF} E{4000 + i // 997} worker {i % 13} lost its lease while running {word}"
    kind = i % 11
    if kind == 0:
        return f"{tag} {GREEN}PASS{OFF} src/{word}/{word}.test.ts {DIM}({i % 90 + 3} ms){OFF}"
    if kind == 3:
        return f"{tag} {YELLOW}warn{OFF} {word}: naïve café — 你好世界 {i % 7}/7 ✓"
    if kind == 5:
        return f"{tag} \x1b[38;2;{i % 256};120;200m{word}\x1b[0m https://example.test/run/{i}?step={word}"
    if kind == 8:  # wraps at 80 and at 120 columns
        return f"{tag} " + " ".join(f"{word}-{(i + k) % 100:02d}" for k in range(16))
    return f"{tag} {word} {word}ing module {i * 31 % 5003} in {i % 40}.{i % 10}s"


def main():
    mode = sys.argv[1]
    out = sys.stdout
    if mode == "pager":
        out.write("\x1b[?1049h\x1b[2J")
        for step in range(6):
            for row in range(1, 20):
                out.write(f"\x1b[{row};1H\x1b[7mPAGER-ONLY row {row} step {step}\x1b[0m\x1b[K")
            out.flush()
            time.sleep(0.05)
        out.write("\x1b[?1049l")
        out.flush()
        return
    count = int(sys.argv[2])
    start = int(sys.argv[3]) if len(sys.argv) > 3 else 0
    for i in range(start, start + count):
        out.write(line(i) + "\n")
        if mode == "paced":
            if i % 4 == 0:
                out.flush()
                time.sleep(0.004)
            if i % 200 == 199:  # a progress bar that rewrites its line
                for pct in range(0, 101, 20):
                    out.write(f"\rprogress {pct:3d}% [{'=' * (pct // 5):20s}]")
                    out.flush()
                    time.sleep(0.002)
                out.write("\r\x1b[K")
    out.flush()


if __name__ == "__main__":
    main()
