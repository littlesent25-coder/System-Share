# System Share

System Share lets two or more laptops exchange files over the same Wi-Fi or wired local network. The main laptop can run the Windows desktop app or the included Node.js server. Other laptops can join from a browser, so no account or cloud storage is required.

It also includes exact-byte resumable uploads, live folder watchers, automatic receive folders, authorized remote browsing and owner-approved pull requests, smart file tags, custom routing, native Windows notifications, and peer-to-peer screen casting. See `DESKTOP_APP_GUIDE.md` for the Windows app and `ORGANIZATION_SETUP.md` for managed browser and sync-agent deployment.

## Windows desktop app

Install the Windows setup file from `dist`, then open **System Share** from the Start menu or desktop shortcut. Closing the window keeps sharing active in the notification area; choose **Quit System Share** from its tray menu to stop it completely.

Developers can run the desktop version with `npm run desktop` or create a new installer with `npm run desktop:build`.

## Start it

Requirements: Node.js 20 or newer on the host laptop.

### Windows

Double-click `start-system-share.cmd`, or run:

```powershell
npm start
```

If Windows Defender Firewall asks for access, allow **Private networks**. Keep the terminal window open while people are sharing.

### macOS or Linux

```bash
npm start
```

Open `http://localhost:4173` on the host laptop. On every other laptop or phone, use the exact LAN address shown by System Share, such as `http://192.168.1.24:4173`; `localhost` always refers to the device on which it is typed.

## Connect laptops

1. The host screen and terminal show a six-digit pairing code and a local address such as `http://192.168.1.24:4173`.
2. Open that address in a browser on each other laptop.
3. Enter a recognizable device name and the pairing code.
4. Select one or more online devices, add files, and press **Send files**.
5. Each recipient independently accepts or declines the transfer.

One upload can target several laptops. Single files download in their original format. Multi-file batches download as a standard ZIP archive.

## Privacy and storage

- Traffic stays on the local network; System Share does not contact an external service.
- Every API request and download requires the temporary device token issued after pairing.
- Uploaded data is stored in `data/uploads` on the host laptop and expires after two hours by default.
- Filenames are sanitized, files are stored under generated IDs, and recipients can access only transfers addressed to them.
- Stop the server with `Ctrl+C`. A new pairing code is generated the next time it starts.

Only use System Share on a trusted private network. Local HTTP does not encrypt traffic between laptops.

## Configuration

Set environment variables before starting the server:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `4173` | Listening port |
| `HOST` | `0.0.0.0` | Listening interface |
| `SYSTEM_SHARE_CODE` | Random six digits | Fixed pairing code |
| `SYSTEM_SHARE_TTL_MS` | `7200000` | Transfer retention time |
| `SYSTEM_SHARE_MAX_FILE_BYTES` | `21474836480` | Per-file size limit (20 GB) |
| `SYSTEM_SHARE_MAX_BATCH_BYTES` | `21474836480` | Total batch size limit (20 GB) |
| `SYSTEM_SHARE_DATA` | `./data` | Local storage directory |

Single files up to 20 GB are supported by default. Multi-file batches download as classic ZIP archives and must remain below 4 GB; send larger files separately.

Uploads use 32 MB resumable checkpoints and show measured throughput and estimated time remaining. A 10 GB transfer in three minutes requires about 450 Mbps of sustained application throughput, so actual time still depends on Wi-Fi/Ethernet speed, interference, and both disks.

## Screen casting

Open **Cast**, select one or more connected devices, and choose **Start casting**. Each viewer must accept the invitation. Screen video travels peer-to-peer on the local network; the System Share server carries only authorization and connection signals. Sharing a screen requires the Windows desktop app or another secure browser context. Devices using the LAN HTTP page can receive a cast.

## Folder sharing and phone downloads

Open **Folders**, choose a source folder and recipients, and leave **Show this folder in Browse** enabled. Its file list then appears in **Browse** on those devices. When a recipient presses **Pull**, the folder owner must accept or decline the request. An accepted request uploads the file and gives the requester a direct **Download** action; the requester is not asked to accept it again. Enable **Also push new and changed files** only when every change should appear as an incoming live transfer.

On a phone, accepting an incoming transfer grants access and changes the action to **Download**. Tap **Download**, then look in the browser's Downloads list or the phone's Files app. Mobile uploads use smaller resumable checkpoints so an interrupted upload can continue reliably.

## Verify

```powershell
npm test
```

The automated tests cover pairing-code rejection, multi-recipient transfers, ZIP integrity, exact-byte restart recovery, persistent metadata, remote-share authorization, pull requests, and recipient isolation.

## Troubleshooting

- **Other laptops cannot open the address:** confirm every laptop is on the same network, use the address shown in the host screen, and allow Node.js through the host firewall on private networks.
- **Devices do not appear:** guest Wi-Fi often blocks devices from seeing each other. Use a normal private Wi-Fi network or a phone hotspot that permits local device traffic.
- **The host address changed:** reconnect using the new address shown after restarting. Router-assigned addresses can change.
- **Port already in use:** start with a different port, for example `$env:PORT=4180; npm start`, then use the newly printed address.
