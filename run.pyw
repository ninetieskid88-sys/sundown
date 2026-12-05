"""
Supervisor: keeps app.py running, restarts it if it dies. No console window (.pyw).
Started at logon by Task Scheduler (see install_autostart.ps1). Logs to logs/app.log.
"""
import os
import socket
import subprocess
import sys
import threading
import time
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
LOGDIR = os.path.join(HERE, "logs")
LOG = os.path.join(LOGDIR, "app.log")
os.makedirs(LOGDIR, exist_ok=True)

# single instance: hold a local port for as long as this supervisor lives
_lock = socket.socket()
try:
    _lock.bind(("127.0.0.1", 48765))
except OSError:
    sys.exit(0)  # another supervisor is already running


def note(msg):
    with open(LOG, "a", encoding="utf-8") as f:
        f.write(f"{datetime.now():%Y-%m-%d %H:%M:%S} [supervisor] {msg}\n")


def failsafe(why):
    """Inverter -> self-consumption (only if control is on). Never lets the supervisor die."""
    try:
        sys.path.insert(0, HERE)
        import failsafe as fs
        note(f"failsafe: {fs.to_self(why)}")
    except Exception as e:
        note(f"failsafe error: {e}")


child = None
ending, ended = threading.Event(), threading.Event()


def on_session_end():
    """Windows is shutting down / signing out: stop the app first so it can't re-command, then self-consumption."""
    ending.set()
    note("Windows is shutting down")
    if child and child.poll() is None:
        child.terminate()
        try:
            child.wait(3)
        except subprocess.TimeoutExpired:
            pass
    failsafe("Windows shutting down / signing out")
    ended.set()


def watch_session_end():
    """Hidden top-level window: Windows sends WM_ENDSESSION to it at shutdown, restart and sign-out."""
    import ctypes
    from ctypes import wintypes as wt
    u32, k32 = ctypes.windll.user32, ctypes.windll.kernel32
    LRESULT = ctypes.c_ssize_t
    WNDPROC = ctypes.WINFUNCTYPE(LRESULT, wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM)
    u32.DefWindowProcW.restype, u32.DefWindowProcW.argtypes = LRESULT, [wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM]
    u32.CreateWindowExW.restype = wt.HWND
    u32.CreateWindowExW.argtypes = [wt.DWORD, wt.LPCWSTR, wt.LPCWSTR, wt.DWORD, ctypes.c_int, ctypes.c_int,
                                    ctypes.c_int, ctypes.c_int, wt.HWND, wt.HMENU, wt.HINSTANCE, wt.LPVOID]
    k32.GetModuleHandleW.restype = wt.HMODULE
    WM_QUERYENDSESSION, WM_ENDSESSION = 0x11, 0x16

    def proc(h, m, w, lp):
        if m == WM_QUERYENDSESSION:
            return 1  # don't block shutdown
        if m == WM_ENDSESSION and w:
            on_session_end()
            return 0
        return u32.DefWindowProcW(h, m, w, lp)

    class WNDCLASS(ctypes.Structure):
        _fields_ = [("style", wt.UINT), ("lpfnWndProc", WNDPROC), ("cbClsExtra", ctypes.c_int),
                    ("cbWndExtra", ctypes.c_int), ("hInstance", wt.HINSTANCE), ("hIcon", wt.HICON),
                    ("hCursor", wt.HANDLE), ("hbrBackground", wt.HBRUSH), ("lpszMenuName", wt.LPCWSTR),
                    ("lpszClassName", wt.LPCWSTR)]
    wp = WNDPROC(proc)
    wc = WNDCLASS(lpfnWndProc=wp, lpszClassName="SundownSupervisor", hInstance=k32.GetModuleHandleW(None))
    u32.RegisterClassW(ctypes.byref(wc))
    if not u32.CreateWindowExW(0, "SundownSupervisor", "Sundown supervisor", 0, 0, 0, 0, 0, None, None,
                               wc.hInstance, None):
        note("couldn't create the shutdown watcher window")
        return
    msg = wt.MSG()
    while u32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
        u32.TranslateMessage(ctypes.byref(msg))
        u32.DispatchMessageW(ctypes.byref(msg))


if os.name == "nt":
    threading.Thread(target=watch_session_end, daemon=True).start()

fails = 0
while True:
    if os.path.exists(LOG) and os.path.getsize(LOG) > 5_000_000:  # keep one old log
        os.replace(LOG, LOG + ".1")
    note("starting app.py")
    started = time.time()
    with open(LOG, "a", encoding="utf-8") as out:
        p = child = subprocess.Popen([sys.executable, "-u", os.path.join(HERE, "app.py")], cwd=HERE,
                             stdout=out, stderr=subprocess.STDOUT,
                             creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        code = p.wait()
    if ending.is_set():
        ended.wait(15)  # let the shutdown fail-safe finish before this process exits
        break
    failsafe(f"app stopped (exit code {code})")
    fails = 0 if time.time() - started > 300 else fails + 1
    wait = min(10 * (fails + 1), 120)
    note(f"app.py exited with code {code}; restarting in {wait}s")
    time.sleep(wait)
