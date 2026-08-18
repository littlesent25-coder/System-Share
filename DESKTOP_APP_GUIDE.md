# System Share Desktop App

## What the desktop app does

The Windows desktop app gives System Share its own window and icon. You do not need to keep a command window open, and the main laptop does not need Node.js installed.

The desktop app starts the sharing service automatically. Other laptops can still join from a web browser, so they do not all need to install the app.

## Install it on Windows

1. Open the `dist` folder.
2. Double-click the file whose name starts with `System-Share-Setup`.
3. Choose where to install it and finish the setup.
4. Open **System Share** from the desktop shortcut or Start menu.
5. If Windows Firewall asks, allow access on **Private networks**.

This build is not digitally signed. Windows may show a warning because it cannot confirm the publisher. Only install a copy received from the person who built System Share for your organization.

## Connect the other laptops

The desktop app shows a local address and a six-digit pairing code.

On each other laptop:

1. Connect to the same Wi-Fi, phone hotspot, or office network.
2. Open the shown address in Chrome, Edge, Firefox, or another current browser.
3. Enter a clear laptop name and the pairing code.
4. The laptop will appear in System Share and can send or receive files.

## Keep it running in the background

Closing the System Share window hides it beside the Windows clock. File sharing and active folder watchers keep running.

Use the System Share icon beside the clock to:

- Open the app again
- See the current pairing code
- Copy the local address and pairing code
- Turn **Start with this computer** on or off
- Completely quit System Share

You can also change the startup option in **Settings** inside the app.

## Where files and transfer progress are kept

The desktop app keeps its working data in your Windows application-data folder. This includes unfinished upload pieces and the information needed to continue a transfer from the last safely received byte.

Uninstalling the app may leave this working data in place. This prevents an ordinary app update from throwing away unfinished transfer information.

## Desktop app and browser version

Both versions show the same System Share tools:

- Send one file to several laptops
- Continue an interrupted upload instead of starting again
- Watch a folder and send new or changed files
- Browse folders shared with your laptop
- Request a file from another approved laptop
- Accept or decline each requested file before it is uploaded
- Show pull requests and cast invitations in Windows notifications
- Cast the screen to approved connected devices
- Sort files by type and route them to chosen laptops or folders
- Choose System, Light, or Dark appearance

Screen casting is peer-to-peer and is started from the **Cast** workspace. Viewers explicitly accept each invitation. The desktop app is the recommended way to originate a cast because browsers block screen capture on ordinary LAN HTTP pages.

Use **Folders** to let selected devices browse and request files without sending the folder immediately. **Show this folder in Browse** publishes its file list. Every Pull opens an approval dialog on the folder owner's device; after approval, the requester downloads directly without accepting again. **Also push new and changed files** is a separate option that creates incoming live transfers.

Phones must open the exact LAN address displayed in the app, never `localhost`. After accepting an incoming file on a phone, tap **Download** and find it in the browser's Downloads list or the phone's Files app.

The desktop app is best for the main laptop because it can stay available in the notification area. Browser access is useful for people who only need to join and share without installing anything.

## Build a new installer

This section is for the person maintaining the software.

```powershell
npm install
npm test
npm run desktop:build
```

The Windows installer is created in the `dist` folder.
