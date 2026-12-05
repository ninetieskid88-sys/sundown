#!/usr/bin/env bash
# Sundown on Linux (Debian/Ubuntu/Raspberry Pi OS and similar).
# Sets up the Python environment and a systemd service that starts at boot and restarts on crash.
#   bash install_linux.sh            install / update and start
#   bash install_linux.sh remove     stop and remove the service (keeps your data)
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"
DIR="$PWD"
SVC=sundown

if [ "${1:-}" = "remove" ]; then
  sudo systemctl disable --now "$SVC" 2>/dev/null || true
  sudo rm -f "/etc/systemd/system/$SVC.service"
  sudo systemctl daemon-reload
  echo "Service removed. Your data (battery.db) is still in $DIR."
  exit 0
fi

if ! command -v python3 >/dev/null; then
  echo "Python 3 is needed: sudo apt install python3 python3-venv"; exit 1
fi
python3 - <<'EOF' || { echo "Python 3.10 or newer is needed."; exit 1; }
import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)
EOF
if ! python3 -c "import venv, ensurepip" 2>/dev/null; then
  echo "Installing python3-venv…"; sudo apt-get update -qq && sudo apt-get install -y python3-venv
fi

echo "Setting up the Python environment…"
[ -x .venv/bin/python ] || python3 -m venv .venv
.venv/bin/pip install -q --upgrade pip
.venv/bin/pip install -q -r requirements.txt

echo "Installing the service (needs sudo)…"
sudo tee "/etc/systemd/system/$SVC.service" >/dev/null <<EOF
[Unit]
Description=Sundown battery export control
Wants=network-online.target
# started after the network, so at shutdown/reboot it is stopped (and the fail-safe runs) BEFORE the network goes down
After=network-online.target NetworkManager.service systemd-networkd.service dhcpcd.service

[Service]
User=$USER
WorkingDirectory=$DIR
ExecStart=$DIR/.venv/bin/python $DIR/app.py
# fail-safe: after any stop or crash (even kill -9), put the inverter back in self-consumption
ExecStopPost=$DIR/.venv/bin/python $DIR/failsafe.py --deadline 45 "service stopped (\$SERVICE_RESULT)"
TimeoutStopSec=90
Restart=always
RestartSec=20
Environment=PYTHONUNBUFFERED=1

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload
sudo systemctl enable --now "$SVC"
sudo systemctl restart "$SVC"

IP=$(hostname -I 2>/dev/null | awk '{print $1}')
cat <<EOF

Sundown is running and will start by itself at boot.
  On this computer:      http://localhost:8000   (setup opens the first time)
  From a phone on Wi-Fi: http://${IP:-<this-computer-ip>}:8000
                         (set a password first: .venv/bin/python app.py --set-password)
  Logs:     journalctl -u $SVC -f
  Restart:  sudo systemctl restart $SVC
  Remove:   bash install_linux.sh remove
EOF
