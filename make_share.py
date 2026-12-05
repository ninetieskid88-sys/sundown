"""Build a zip of Sundown to give a friend: the app plus your remote_config.json (so remote works with
nothing to paste), without your data, logs, inverter IP or dev files.
    python make_share.py          -> sundown-share.zip next to this file
"""
import os
import stat
import sys
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "sundown-share.zip")
SKIP_DIRS = {".venv", "__pycache__", "logs", "secrets", ".claude", "mockups", ".git", ".firebase"}
SKIP_FILES = {"config.json", "CLAUDE.md", ".firebaserc", "sundown-share.zip", "write_test.log"}
SKIP_PATHS = {os.path.join("remote", "public", "static")}

if not os.path.exists(os.path.join(HERE, "remote_config.json")):
    print("Note: no remote_config.json, so your friend will have to set up their own Firebase for remote.")

n = 0
with zipfile.ZipFile(OUT, "w", zipfile.ZIP_DEFLATED) as z:
    for root, dirs, files in os.walk(HERE):
        rel_root = os.path.relpath(root, HERE)
        dirs[:] = [d for d in dirs if d not in SKIP_DIRS and os.path.normpath(os.path.join(rel_root, d)) not in SKIP_PATHS]
        for f in files:
            if f in SKIP_FILES or f.startswith("battery.db") or f.endswith((".pyc", ".log")):
                continue
            path = os.path.join(root, f)
            arc = "sundown/" + os.path.relpath(path, HERE).replace(os.sep, "/")
            info = zipfile.ZipInfo.from_file(path, arc)
            if f.endswith(".sh"):  # executable on Linux
                info.external_attr = (stat.S_IFREG | 0o755) << 16
                data = open(path, "rb").read().replace(b"\r\n", b"\n")
                z.writestr(info, data, zipfile.ZIP_DEFLATED)
            else:
                with open(path, "rb") as fh:
                    z.writestr(info, fh.read(), zipfile.ZIP_DEFLATED)
            n += 1
print(f"{OUT}  ({n} files, {os.path.getsize(OUT) // 1024} KB)")
sys.exit(0)
