# Sundown

Battery export control for Sungrow hybrid inverters.


Controls a Sungrow SH-series hybrid inverter (SH5–10RS / RT) over Modbus TCP, logs everything to SQLite, and
serves a phone-friendly dashboard. Built to sell a battery into an evening feed-in window (e.g. 5–9 pm) and keep
enough back for the house overnight, learned from your own usage.

- **Home:** live solar / house / grid / battery, net today (export − import − supply), battery % and kWh, tonight's export, overnight use
- **Energy:** kWh or $, day / week / month / year / custom, export-up / import-down chart, grid bill
- **Earnings:** what each export window made
- **Control:** auto on/off, timed manual modes (sell, charge, hold, self-use), kill switch, settings, tariffs
- **Log:** every command, who did it and why, plus each export session
- **Smart reserve:** stop SoC = floor + average overnight use (last N nights) + buffer, re-learned every morning
- **Tariffs:** any number of time-of-use buy and sell periods; import them from a Victorian Energy Fact Sheet PDF
- **Remote (optional):** control it from your phone via Firebase, with Google sign-in; no ports opened

> **Use at your own risk.** This writes to your inverter's control registers. Set a minimum SoC in iSolarCloud
> as a hardware floor first. Register map is from
> [mkaiser/Sungrow-SHx-Inverter-Modbus-Home-Assistant](https://github.com/mkaiser/Sungrow-SHx-Inverter-Modbus-Home-Assistant)
> and has been tested on an SH10RS with a WiNet-S dongle.

## Safety built in

- Control starts **off**: it only logs until you switch it on.
- On start-up, outside the export window, it puts the inverter back in self-consumption.
- At the end of the window it keeps re-sending self-consumption until the inverter confirms.
- Lost contact or any error: falls back to self-consumption.
- App closed, crashed or killed, or the PC shuts down / restarts / signs out: the inverter is put back in
  self-consumption (not possible on a power cut or network drop, so keep the inverter's own minimum SoC set).
- Manual modes are timed and revert to Auto; overrides are cleared on restart.
- Every command is logged.

## Setup (Windows; also runs on a Raspberry Pi)

1. Find your inverter / WiNet-S IP (router DHCP list; the WiNet-S often shows as `espressif`) and give it a DHCP
   reservation. Modbus TCP is on port 502.
2. Install Python 3.11+ and create the environment:
   ```
   python -m venv .venv
   .venv\Scripts\pip install -r requirements.txt
   ```
3. Run it: `.venv\Scripts\python app.py` and open http://localhost:8000. First-run setup walks you through
   the rest: it finds your inverter on the network (or type its IP), reads your battery, imports your tariffs
   and sets the export window. The inverter IP is saved in `config.json`; change it later in Control → Inverter.
4. Optional checks from the command line: `.venv\Scripts\python sungrow_test.py 192.168.1.50` (read-only,
   compare with iSolarCloud) and `write_test.py` (2-minute forced discharge that reverts by itself).
5. Start with Windows and keep running (restarts on crash, disables sleep on mains power):
   ```
   powershell -ExecutionPolicy Bypass -File install_autostart.ps1
   ```
6. To use it from other devices on your Wi-Fi, set a password: `.venv\Scripts\python app.py --set-password`

Automatic control stays off until you switch it on in **Control**. Light/dark mode, the setup and a quick tour
are in Control → App.

### Linux / Raspberry Pi

```
cd sundown
bash install_linux.sh
```
Installs everything and a `sundown` systemd service (starts at boot, restarts on crash), then open
http://localhost:8000. Logs: `journalctl -u sundown -f`. Remove: `bash install_linux.sh remove`.

## Remote access (optional)

Each PC signs in to Firebase anonymously and only ever writes its own "site". It lists which Google accounts
have full control and which can only view. Several households can safely share one Firebase project.

The Firebase web config (apiKey, projectId…) is not a password: it only names the project, and is public in
every Firebase web page. Access is protected by Google sign-in and the security rules in `remote/firestore.rules`.
It is still kept out of this repo so nobody else uses your free quota.

**Sharing your Firebase with friends:** put your config in `remote_config.json` next to `app.py` (git-ignored)
and include that file in the copy you give them. Their dashboard picks it up with nothing to paste:
```json
{"apiKey": "...", "authDomain": "<project-id>.firebaseapp.com", "projectId": "<project-id>", "appId": "..."}
```
They add their Google email under Full control, switch remote on, and use your remote page URL.

**Your own Firebase project** (free Spark plan is plenty):
1. Create a project at https://console.firebase.google.com and add a **Web app** (copy its `firebaseConfig`).
2. **Firestore Database** → Create (pick a nearby location).
3. **Authentication** → Sign-in method → enable **Google** and **Anonymous**.
4. Deploy the remote page and security rules (needs Node + `npm i -g firebase-tools`):
   ```
   cd remote
   firebase login
   firebase use --add          # pick your project
   powershell -File deploy.ps1
   ```
5. Save the `firebaseConfig` as `remote_config.json` (format above), or paste it into Control → Remote access →
   Firebase config. Add your email under Full control and switch it on.
   Your remote page is `https://<project-id>.web.app`.

## Files

| | |
|---|---|
| `app.py` | web server, API, starts everything |
| `controller.py` | control loop and safety rules |
| `inverter.py` | Modbus registers, retries for WiNet-S "busy" replies |
| `stats.py` | energy, money, nightly and overnight stats from the readings |
| `tariff_import.py` | fact sheet / plan text → tariffs |
| `remote.py` | Firebase link (REST, anonymous auth) |
| `commands.py` | user commands shared by dashboard and remote |
| `static/` | dashboard (Chart.js and Inter bundled, works offline) |
| `remote/` | Firebase remote page + Firestore rules |
| `run.pyw`, `install_autostart.ps1` | supervisor + Windows autostart |

Your data (`battery.db`), logs, `config.json`, `remote_config.json` and Firebase choice are git-ignored.

## Licence

MIT
