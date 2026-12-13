# @klear/print-agent

The LMS print agent (spec: `apps/backend/src/modules/lms/PHASE-1-SPEC.md`,
sections 3.2 and 4). A small Node program that runs as a service on an
always-on lab computer, asks the backend for job cards every 10 seconds, and
prints them on a 4 x 6 inch (100 x 150 mm, 203 dpi) thermal label printer
as ZPL. No person needs to be there.

Node 20 or later. No dependencies, no build step.

## How it works

1. Every `POLL_SECONDS` it calls `GET {LMS_BASE_URL}/lab-print/pending`
   with `Authorization: Bearer <secret>`. The lab computer opens no port.
2. For each card: render ZPL (`src/zpl.js`), send it to the printer
   (`src/printer.js`), then `POST /lab-print/:print_id/done`.
3. If printing fails it sends `POST /lab-print/:print_id/failed` with
   `{"code": "paper_out" | "offline" | "other"}`. An unreachable printer
   (connection refused or timed out before it opened, missing device) is
   `offline`. On `offline` or `paper_out` the rest of the batch is reported
   failed with the same code and the agent does not ask for cards for 60
   seconds. A send that may have reached the printer (a write that timed
   out, a connection that broke after it opened) is not reported: the
   card may still print, and the backend offers it again after 2 minutes.
   A card the agent cannot read is `other` and is not printed.
4. On a network printer that answers the Zebra `~HS` status query, the
   agent asks before every poll and every card. Out of paper is
   `paper_out`; paused, head open, or (in thermal transfer mode) ribbon
   out is `offline`. While any of these lasts the agent does not poll (the
   board shows the printer offline after 5 minutes); the log line
   `printer_not_ready` names which (`kind`). A Zebra often stays paused
   after paper is reloaded: press its pause button. Printers that do not
   answer are just sent the label.
5. If the backend is down or answers with an error, the agent logs it and
   tries again at the next poll. The loop never stops on an error.
6. A card printed in this run and offered again (its `done` did not
   reach the backend) is not printed again for 20 minutes: the agent
   re-sends `done`. After that it would print again.
7. `SIGTERM` / `SIGINT` (Ctrl+C, which NSSM sends): the agent finishes the
   card in hand and exits.

Logs are JSON lines on stdout with print ids, counts and error kinds only.
They never contain the secret or any card content (cards carry
prescriptions).

## Configuration

| Variable | Required | Meaning |
| --- | --- | --- |
| `LMS_BASE_URL` | yes | Backend origin, e.g. `https://api.klear.example`. Must be `https://` (plain `http://` only for `localhost`). |
| `LMS_PRINT_AGENT_SECRET` | yes | Bearer token, at least 32 characters. Must equal the backend's `LMS_PRINT_AGENT_SECRET`. The agent refuses to start without it. |
| `PRINTER` | yes | `tcp://192.168.1.50:9100` (raw ZPL over TCP) or `file:/dev/usb/lp0` (USB device on Linux). A plain file is refused unless `PRINT_AGENT_TEST_FILE=1`: it would keep every card, prescription included. |
| `POLL_SECONDS` | no | Seconds between polls. Default `10`. |

Try it against a file without a printer:

```sh
LMS_BASE_URL=https://api.klear.example \
LMS_PRINT_AGENT_SECRET=... \
PRINT_AGENT_TEST_FILE=1 PRINTER=file:./cards.zpl \
npm start
```

## What the secret exposes (spec 4.9)

`LMS_PRINT_AGENT_SECRET` lets whoever holds it read the content of every
waiting card, **prescriptions included**, and mark cards done or failed.
So:

1. Store it on the lab computer only, in the service's environment (the
   env file or the NSSM settings below), readable by the service and
   administrators only. Never in this repository, a chat or a ticket.
2. **Rotate it if the lab computer is lost, stolen, replaced or sent for
   repair**, or if the secret may have been seen: set a new value (for
   example `openssl rand -base64 48`) in the backend's environment,
   redeploy, then set the same value on the lab computer and restart the
   service. The old value stops working at once.

## Install on Linux / Raspberry Pi (systemd)

```sh
sudo apt install nodejs           # Node 20 or later: check with node -v
sudo useradd --system --no-create-home --groups lp klear-print
sudo mkdir -p /opt/klear/print-agent /etc/klear
sudo cp -r package.json src /opt/klear/print-agent/

sudo tee /etc/klear/print-agent.env >/dev/null <<'EOF'
LMS_BASE_URL=https://api.klear.example
LMS_PRINT_AGENT_SECRET=paste-the-secret-here
PRINTER=file:/dev/usb/lp0
POLL_SECONDS=10
EOF
sudo chown root:root /etc/klear/print-agent.env
sudo chmod 600 /etc/klear/print-agent.env

sudo cp deploy/klear-print-agent.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now klear-print-agent
journalctl -u klear-print-agent -f
```

The unit file is `deploy/klear-print-agent.service`. It restarts the agent
if it stops, starts it at boot, and limits it to the network and the
printer device. For a network printer, use `PRINTER=tcp://<ip>:9100` (give
the printer a fixed IP). For a USB printer, check the device name with
`ls /dev/usb/` and keep the user in the `lp` group.

## Install on Windows (NSSM)

1. Install Node 20 or later (`node -v`), and copy this folder to
   `C:\klear\print-agent`.
2. Download NSSM from nssm.cc and put `nssm.exe` on the PATH.
3. In an administrator prompt:

```bat
nssm install KlearPrintAgent "C:\Program Files\nodejs\node.exe" "C:\klear\print-agent\src\main.js"
nssm set KlearPrintAgent AppDirectory C:\klear\print-agent
nssm set KlearPrintAgent AppEnvironmentExtra LMS_BASE_URL=https://api.klear.example LMS_PRINT_AGENT_SECRET=paste-the-secret-here PRINTER=tcp://192.168.1.50:9100 POLL_SECONDS=10
nssm set KlearPrintAgent Start SERVICE_AUTO_START
nssm set KlearPrintAgent AppExit Default Restart
nssm set KlearPrintAgent AppRestartDelay 5000
nssm set KlearPrintAgent AppStopMethodConsole 20000
nssm set KlearPrintAgent AppStdout C:\klear\print-agent\logs\agent.log
nssm set KlearPrintAgent AppStderr C:\klear\print-agent\logs\agent.log
nssm set KlearPrintAgent AppRotateFiles 1
nssm set KlearPrintAgent AppRotateBytes 10485760
mkdir C:\klear\print-agent\logs
nssm start KlearPrintAgent
```

On Windows use a network printer (`tcp://`). NSSM stores the environment,
secret included, in the registry under the service key, readable by
administrators only. Restrict who can log in to the lab computer.

## Tests

```sh
npm test        # node --test
```

`test/zpl.test.js` checks the label; `test/loop.test.js` runs the loop
against a local fake backend and a temp-file printer.

## Limits

1. A raw TCP or USB write that succeeds means the printer took the bytes,
   not that the label came out. Paper out, a paused printer, an open head
   and ribbon out are only caught on a `tcp://` printer that answers
   `~HS`: the agent then sends nothing and the board shows the printer
   offline after 5 minutes. A `file:` (USB) printer is never asked, so
   there the label waits in the printer until it is fixed, and the card
   is already marked done. Use `tcp://` where the printer has a network
   port.
2. A label is only as correct as the card the backend sends: the agent
   computes nothing, it prints what it is given.
