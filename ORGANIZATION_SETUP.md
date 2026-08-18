# Organization Setup

System Share supports two operating modes:

- **Interactive browser:** quick sends, folder watching, remote browsing, pull requests, and route management. Folder access requires a current Chromium browser and remains active while the page is open.
- **Native sync agent:** unattended filesystem scanning, resumable uploads, automatic receive folders, published manifests, pull fulfillment, and tag routes. Use this on laptops that must keep syncing without an open browser tab.

## Exact-byte resume

Uploads are committed in 32 MB requests. The server records the durable byte count after every request and maintains ZIP checksums for multi-file batches. After any network error, the sender queries `/api/transfers/:id/files/:index/status` and continues at the returned offset.

Partial files and transfer manifests are stored in `data/uploads`. On restart, the server restores the last committed offset, reconnects the transfer to devices by their persistent client IDs, and rejects any sender that tries to restart at a different offset.

## Browser folder sync

1. On the host, open System Share from `http://localhost:4173` in current Chrome or Edge. Other devices must use the displayed LAN address, never `localhost`.
2. Open **Folders** and choose a source folder.
3. Select the destination devices and optional destination subfolder.
4. Leave **Show this folder in Browse** enabled when recipients should be able to request individual files.
5. Enable **Also push new and changed files** only for automatic incoming transfers; leave it off for browse-and-pull access.
6. Press **Share folder**.
6. On a receiving laptop, choose a receive folder and enable automatic receive.

Browser folder APIs require a secure browser context. `localhost` qualifies. A laptop using the LAN IP over HTTP gets a standard folder picker for a one-time share and can fulfill owner-approved pulls while that page and selection remain available. Use the native sync agent for continuous watching and automatic writes.

## Native sync agent

Install the project folder and Node.js 20 or newer on every managed laptop.

1. Duplicate `agent.config.example.json` as `agent.config.json`.
2. Set `server` to the host laptop address and `code` to its pairing code. For managed agents, start the host with a fixed `SYSTEM_SHARE_CODE` environment variable so restarts do not require configuration changes.
3. Give every agent a unique, stable `name`.
4. Configure `receiveFolder`, `watchFolders`, recipient agent names, and route rules.
5. Double-click `start-sync-agent.cmd`, or run:

```powershell
npm run agent
```

The agent stores only operational state in `.system-share-agent`: file signatures, published share IDs, and its stable client identity. It never stores the pairing code outside `agent.config.json`.

Keep the agent process running for continuous synchronization. For unattended Windows deployments, configure `node agent.js --config C:\path\agent.config.json` as a startup task under the intended service account so it retains access to the configured folders.

## Remote browse and pull

A published folder sends only a sanitized manifest containing relative path, size, modification time, MIME type, and smart tags. File contents remain on the owner laptop until an authorized recipient presses **Pull**.

The server verifies the share recipient and queues a pull request to the owner. The owner's active desktop app or browser page raises an approval dialog; the file is not uploaded until the owner accepts. A decline ends the request. After approval, the requester gets a direct download action and is not asked to accept again. The desktop app also raises a Windows notification. Unauthorized devices cannot list the manifest, approve a request, or request its files.

The native agent does not approve pulls by default. `autoApprovePullRequests` must be explicitly set to `true` only for managed folders whose owners intentionally delegate that decision to policy.

## Screen casting

The **Cast** workspace uses WebRTC for peer-to-peer screen video and the authenticated System Share event channel for invitations and signaling. Every viewer must accept. No public relay or internet service is used, so casting is intended for devices that can reach each other on the same LAN. A desktop app or secure browser context can originate a cast; LAN HTTP browsers can view one.

## Smart routing

System Share tags files from their extension:

- `document`
- `spreadsheet`
- `image`
- `video`
- `audio`
- `archive`
- `code`
- `other`

Browser rules are managed under **Routes**. Agent rules live under each watch folder's `routes` array. A matching rule chooses its own recipient devices and destination subfolder; when no rule matches, the watch folder's default recipients and destination apply.

Recipient names in agent configuration are exact and case-insensitive. A route waits until at least one configured recipient is online.

## Operational safeguards

- Use only a trusted private network. The default local HTTP transport is not encrypted.
- Pairing tokens authorize API calls, but the host still has physical access to relayed file data.
- Use separate source and receive folders to avoid synchronization loops.
- Route destinations and published paths are normalized and prevented from escaping the configured receive root.
- Transfers expire after the configured retention period. Published manifests remain until the owner deletes or replaces them.
