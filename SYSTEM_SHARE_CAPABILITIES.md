# What System Share Can Do

## What is System Share?

System Share is a simple way for laptops to send and receive files without using email, a flash drive, or cloud storage.

The laptops only need to be connected to the same Wi-Fi, phone hotspot, or office network. One laptop acts as the main laptop, and the others connect to it.

System Share can be useful in:

- Offices
- Schools
- Churches
- Hospitals and clinics
- Design studios
- Shops and warehouses
- Events and training centres
- Homes with several computers

## Use it as a Windows desktop app

System Share can be installed like a normal Windows program. It has its own window, desktop shortcut, Start menu entry, and icon beside the Windows clock.

The main laptop can run the desktop app while the other laptops join from their web browsers. Closing the window does not stop sharing; the app stays available beside the clock until you choose **Quit System Share**.

The app can also start automatically when the main laptop signs in. This option is available in Settings and in the icon menu beside the clock.
## A simple example

Imagine that the head office has a folder containing price lists.

With System Share, the head office can connect five branch laptops and send the new price list to all five at the same time. If the Wi-Fi goes off halfway through, the transfer continues from where it stopped when the connection returns.

The head office can also share the price-list folder. An approved branch can look through the names of the files and request only the file it needs.

## Send files to several laptops at once

You can select one or many laptops before sending a file.

For example, you can send one report to:

- The manager's laptop
- The accounts laptop
- The branch-office laptop
- The records laptop

You upload the file once. System Share then makes it available to every selected laptop.

Each person can accept or reject the file separately. You can see whether each person is waiting, downloading, finished, or declined the transfer.

## Continue interrupted transfers

System Share remembers how much of a file has already arrived.

If the Wi-Fi disconnects after 70% of a file has been sent, System Share does not start again from 0%. It continues from the exact point that was safely received.

This is especially useful for:

- Large videos
- Design files
- Backups
- Large PDF documents
- Unstable Wi-Fi connections
- Offices that use phone hotspots

The main laptop also keeps a record of unfinished transfers. This means a transfer can still be recovered after the System Share server is restarted.

## Keep folders in sync

System Share can watch a folder for new or changed files.

For example, an office can choose a folder called `Daily Reports`. When someone adds or changes a file inside that folder, System Share notices the change and sends the file to the selected laptops.

System Share checks watched folders every five seconds.

It can:

- Notice new files
- Notice changed files
- Keep the original folder arrangement
- Send changes to several laptops
- Place received files inside a chosen folder
- Sort different types of files into different folders

System Share currently does not delete a file from other laptops when it is deleted from the source folder.

## Two ways to use folder syncing

### Use the browser

The Sync page lets you choose a folder and keep watching it while System Share is open.

This option is suitable when someone is using the laptop and can leave the System Share page open.

Browser folder access works best in a current version of Chrome or Edge opened through `localhost` on the main laptop.

### Use the background helper

System Share also includes a background helper called the sync agent.

The sync agent can keep watching and receiving folders without leaving a browser page open. This is the better option for an organization that wants continuous sharing throughout the day.

The sync agent can start when the laptop starts, but it must first be set up by someone who manages the computers.

## Let approved people browse a shared folder

A folder owner can share a list of files with selected laptops.

The approved person can see:

- The file name
- The folder where the file is located
- The file size
- The date it was changed
- The type of file

The actual file is not sent until someone requests it.

People who were not approved cannot see the shared folder or request its files.

## Request files from another laptop

System Share supports both sending and requesting.

Normal sending works like this:

> The owner chooses a file and sends it to another laptop.

File requesting works like this:

> An approved person opens a shared folder, finds a file, and presses **Pull**. The folder owner then accepts or declines that specific request.

System Share asks the owner for permission. Only after the owner accepts does the owner's device send it through the resumable transfer system. The requester then downloads it without a second acceptance step.

The owner's laptop must be online for the request to be completed.

## Sort files automatically

System Share can recognize common file types and give them simple labels.

The labels are:

- Document
- Spreadsheet
- Image
- Video
- Audio
- Archive
- Code
- Other

These labels can be used to decide where files should go.

For example:

- Spreadsheets can go to the accounts laptop.
- Photos and videos can go to the creative-team laptop.
- PDF documents can go to every branch laptop.
- Computer code can go to the development laptop.

## Send files into the correct folders

You can create rules that tell System Share where certain files should be placed.

For example:

| Type of file | Send to | Put inside |
| --- | --- | --- |
| Spreadsheet | Accounts laptop | `Finance/Reports` |
| Image | Creative laptop | `Creative/Images` |
| Video | Media laptop | `Media/Videos` |
| Document | Branch laptops | `Operations/Documents` |

If a file does not match a special rule, System Share uses the normal destination you selected for the watched folder.

## See connected laptops

System Share shows the laptops that are currently connected.

You can select several devices from the list before sending. Devices that disconnect are removed from the available list after a short time.

Each laptop chooses a clear name, such as:

- Reception laptop
- Main office laptop
- Accounts laptop
- Lagos branch laptop
- Warehouse laptop

Clear names help prevent files from being sent to the wrong person.

## Accept or reject incoming files

For normal file sharing, the receiver decides whether to accept or decline a transfer.

For an approved sync setup, System Share can receive files automatically and place them in the chosen receive folder.

Only files addressed to that laptop can be downloaded by it.

## Download several files as one package

When someone sends one file, it downloads in its normal format.

When someone sends several files together, System Share places them inside one ZIP file. This makes the group easier to download and keeps the files together.

## Light and Dark appearance

System Share has three appearance choices:

- System
- Light
- Dark

The System option follows the laptop's own appearance setting. The selected choice is remembered by the browser.

The application uses a blue colour style in both Light and Dark modes.

## Privacy and access protection

Every laptop must enter the six-digit pairing code before joining.

After joining, the laptop receives its own private access key. System Share uses this key to check what that laptop is allowed to see and download.

System Share also makes sure that:

- A laptop sees only files sent to it.
- Only the sender can cancel its transfer.
- Only approved laptops can browse a shared folder.
- File names cannot be used to write outside an approved folder.
- Old transfers are removed automatically.

System Share is designed for a trusted private network. Its normal local connection is not encrypted, so it should not be opened directly to the internet or used on an untrusted public Wi-Fi network.

## File sizes and limits

The normal limits are:

| Item | Normal limit |
| --- | --- |
| One file | 20 GB |
| One group of files | 20 GB total; multi-file ZIP downloads must stay below 4 GB |
| Files in one normal transfer | 200 files |
| Files shown in one shared folder | 20,000 files |
| Time before a transfer expires | 2 hours |
| Folder checking time | Every 5 seconds |

These limits can be changed by the person managing the main System Share laptop. Transfer time is still limited by the real network and disk throughput.

## What is needed?

For simple file sending:

- One main laptop running the System Share desktop app or server
- Two or more laptops on the same network
- A modern web browser on laptops that have not installed the app
- Node.js 20 or newer only when using the server files instead of the desktop app

For automatic organization-wide folder syncing:

- The System Share sync agent on each managed laptop
- A folder chosen for sending
- A separate folder chosen for receiving
- Stable and clear laptop names
- A fixed pairing code set by the computer administrator

## How to start simple sharing

1. Open the installed **System Share** app on the main laptop. If the app is not installed, double-click `start-system-share.cmd` instead.
2. Allow System Share or Node.js on private networks if Windows Firewall asks.
3. Look at the address and pairing code shown by System Share.
4. Open that address on the other laptops.
5. Enter a name for each laptop and the pairing code.
6. Select the laptops that should receive the file.
7. Add the files and press **Send files**.

## How an organization can use it

An organization can keep one laptop as the System Share host.

Each department can have its own sync agent and receive folder. The computer administrator can create rules for where different files should go.

One possible setup is:

- The main office watches an `Approved Documents` folder.
- Accounts receives spreadsheets in `Finance/Reports`.
- Creative receives images and videos in `Creative/Assets`.
- Branch offices receive documents in `Operations/Documents`.
- Branch staff can browse approved files and request an older document when needed.

The full setup instructions are in `ORGANIZATION_SETUP.md`.

## What System Share cannot currently do

System Share does not currently:

- Work as an internet cloud-storage service
- Encrypt its normal local-network traffic
- Copy file deletions to other laptops
- Decide which copy to keep when two people change the same file at the same time
- Keep old versions of every changed file
- Restore an older version of a file
- Complete a Pull request while the folder owner's laptop is offline
- Run the browser folder watcher after the browser page is closed
- Prove its publisher to Windows with a digital signature; this installer is currently unsigned
- Install as a macOS application

These limits are important when deciding how the software should be used.

## Short summary

System Share allows people on the same network to:

- Run as a Windows desktop app
- Send files to several laptops
- Continue interrupted transfers
- Watch and share folders automatically
- Browse approved folders on another laptop
- Request individual files
- Sort files by type
- Route files to the correct people and folders
- Automatically receive organization files
- Use Light or Dark mode

It is most suitable for teams that want fast local sharing without relying on email, flash drives, or public cloud storage.
