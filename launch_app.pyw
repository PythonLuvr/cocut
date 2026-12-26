"""Native standalone Windows desktop app (Microsoft WebView2 via pywebview).

- Uses private_mode=True so stale EBWebView profile LOCK files can NEVER cause a blank window
- Single-instance lock: clicking the Desktop icon or Stream Deck button again focuses the existing window
- Custom Windows taskbar identity + window icon
- Starts server.py silently in the background only if 127.0.0.1:8787 isn't already running
- Forces clean os._exit(0) on close so pythonw.exe never hangs in the background
"""
import ctypes
import datetime
import os
import pathlib
import socket
import subprocess
import sys
import time
import urllib.request

PORT = 8787
URL = f"http://127.0.0.1:{PORT}/"
HERE = pathlib.Path(__file__).resolve().parent
SERVER_PY = HERE / "server.py"
ICON_PATH = HERE / "CoCut.ico"
CACHE_DIR = HERE / "cache"
LOG_FILE = CACHE_DIR / "launcher.log"
CREATE_NO_WINDOW = 0x08000000
ERROR_ALREADY_EXISTS = 183
APP_TITLE = "CoCut"


def log(msg):
    try:
        CACHE_DIR.mkdir(parents=True, exist_ok=True)
        ts = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        with open(LOG_FILE, "a", encoding="utf-8") as f:
            f.write(f"[{ts}] {msg}\n")
    except Exception:
        pass


def focus_existing_window(title=APP_TITLE):
    try:
        user32 = ctypes.windll.user32
        hwnd = user32.FindWindowW(None, title)
        if hwnd:
            user32.ShowWindow(hwnd, 9)  # SW_RESTORE
            user32.SetForegroundWindow(hwnd)
            return True
    except Exception:
        pass
    return False


def is_port_open(port=PORT):
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=0.4):
            return True
    except OSError:
        return False


def wait_for_server(timeout=12.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"{URL}api/projects", timeout=1.0) as r:
                if r.status == 200:
                    return True
        except Exception:
            time.sleep(0.15)
    return False


def apply_dark_titlebar(title=APP_TITLE):
    """Match native Windows 11 titlebar to matte canvas #0B0D10 while preserving Snap Layouts."""
    try:
        user32 = ctypes.windll.user32
        dwmapi = ctypes.windll.dwmapi
        hwnd = user32.FindWindowW(None, title)
        if not hwnd:
            return
        dark = ctypes.c_int(1)
        dwmapi.DwmSetWindowAttribute(hwnd, 20, ctypes.byref(dark), ctypes.sizeof(dark))  # DWMWA_USE_IMMERSIVE_DARK_MODE
        # COLORREF is 0x00BBGGRR for #0B0D10 -> R=0B, G=0D, B=10 -> 0x00100D0B
        cap = ctypes.c_int(0x00100D0B)
        dwmapi.DwmSetWindowAttribute(hwnd, 35, ctypes.byref(cap), ctypes.sizeof(cap))    # DWMWA_CAPTION_COLOR
        txt = ctypes.c_int(0x00A7938B)  # #8B93A7 muted ink
        dwmapi.DwmSetWindowAttribute(hwnd, 36, ctypes.byref(txt), ctypes.sizeof(txt))    # DWMWA_TEXT_COLOR
    except Exception:
        pass


def main():
    kernel32 = ctypes.windll.kernel32
    _mutex = kernel32.CreateMutexW(None, False, "Global\\CoCutDesktopMutex")
    if kernel32.GetLastError() == ERROR_ALREADY_EXISTS:
        if focus_existing_window(APP_TITLE):
            log("Already running — focused existing window")
            return
        log("Mutex existed without visible window — opening fresh lock-free window")

    try:
        ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID("CoCut.Desktop")
    except Exception:
        pass

    log("Native app starting (private_mode=True)...")
    started_server = None
    if not is_port_open():
        ws_py = HERE.parent.parent / ".venv" / "Scripts" / "python.exe"
        py_exe = str(ws_py) if ws_py.exists() else sys.executable.replace("pythonw.exe", "python.exe")
        log(f"Starting server with {py_exe}")
        started_server = subprocess.Popen(
            [py_exe, str(SERVER_PY)],
            cwd=str(HERE.parent.parent),
            creationflags=CREATE_NO_WINDOW,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        log(f"Server ready: {wait_for_server(12.0)}")
    else:
        log("Server already running on 8787")

    import webview
    log("Opening WebView2 window...")
    win = webview.create_window(
        title=APP_TITLE,
        url=URL,
        width=1600,
        height=940,
        min_size=(1024, 640),
        background_color="#0b0d10",
        text_select=True,
    )

    def on_shown():
        apply_dark_titlebar(APP_TITLE)
        log("Window shown!")

    win.events.shown += on_shown
    win.events.loaded += lambda: log(f"Page loaded: {win.get_current_url()}")

    webview.start(
        gui="edgechromium",
        icon=str(ICON_PATH) if ICON_PATH.exists() else None,
        private_mode=True,
    )
    log("Window closed cleanly")

    if started_server and started_server.poll() is None:
        started_server.terminate()
        log("Stopped server")
    os._exit(0)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        log(f"FATAL: {exc!r}")
        os._exit(1)
