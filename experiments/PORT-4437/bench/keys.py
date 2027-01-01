"""Types into the real browser window: `keys.py click X Y`, `keys.py combo Control_L f`, `keys.py text "..."`.

Playwright's key events reach only the page, never the browser's own find bar, so these go through the X server.
Needs python-xlib (PyPI) and DISPLAY.
"""
import sys
import time

from Xlib import X, XK, display
from Xlib.ext import xtest

d = display.Display()


def key(sym, press):
    xtest.fake_input(d, X.KeyPress if press else X.KeyRelease, d.keysym_to_keycode(sym))
    d.sync()


def combo(names):
    syms = [XK.string_to_keysym(name) for name in names]
    for sym in syms:
        key(sym, True)
    for sym in reversed(syms):
        key(sym, False)


kind, *rest = sys.argv[1:]
if kind == "click":
    xtest.fake_input(d, X.MotionNotify, x=int(rest[0]), y=int(rest[1]))
    xtest.fake_input(d, X.ButtonPress, 1)
    xtest.fake_input(d, X.ButtonRelease, 1)
    d.sync()
    # No window manager runs here, so focus is given by hand.
    d.set_input_focus(d.screen().root.query_pointer().child, X.RevertToParent, X.CurrentTime)
    d.sync()
elif kind == "combo":
    combo(rest)
else:
    for letter in rest[0]:
        sym = ord(letter)
        shifted = d.keycode_to_keysym(d.keysym_to_keycode(sym), 0) != sym
        combo((["Shift_L"] if shifted else []) + [XK.keysym_to_string(sym) or {" ": "space", "_": "underscore", ".": "period", "-": "minus"}[letter]])
        time.sleep(0.02)
