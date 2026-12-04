# Try it

This is the developer's try guide. It helps you try everything on one computer, from the source, with test vaults: the server, its page, and the plugin for Obsidian. It takes about 30 minutes. You need no knowledge of programming.

**To use ItSyncs with your real notes, do not follow this guide.** Start at [the guides](docs/README.md): they install the server with Docker and the plugin from a release. The plugin that this guide builds is the test build, which works only in a test vault.

The words are simple on purpose. Do the steps in order.

## Before you start

**Never use your real notes.** This is a prototype. Use new vaults that hold copies, or notes you can lose.

Two things protect you:

- The plugin works only in a **test vault**. A test vault has a note `ITSYNCS-TEST-VAULT.md` in its top folder, and its first line is exactly `I am a test vault`. In any other vault the plugin does nothing.
- The server runs as a **test server**. Only your own computer can reach it.

You need:

| What                                          | Why                         |
| --------------------------------------------- | --------------------------- |
| A computer with Windows, macOS or Linux       | It runs the server          |
| [Node.js](https://nodejs.org) 24.19 or newer  | It builds and runs all      |
| [Obsidian](https://obsidian.md) 1.8.7 or newer | It runs the plugin          |
| A phone and [Tailscale](https://tailscale.com) | Only for part 6. Not needed |

Commands are for a terminal. On Windows, open **PowerShell** in the folder with this file: in the Explorer, hold Shift, right-click the folder, and choose "Open in Terminal". Write one line at a time, and press Enter.

## Part 1. Build

```sh
npm ci
npm run try
```

The first command downloads what is needed, once. The second one downloads nothing. After one or two minutes it says **Ready**. Now there are two new folders:

- `dist/plugin`: the plugin
- `dist/try`: the commands you use below

If it says that something is missing, run `npm ci` again.

## Part 2. Start the server

**Do you want to use a phone too?** Then read [part 6](#part-6-a-phone) first. The address is another one, and every device must use the same.

```sh
node dist/try/server.mjs start
```

After a few seconds you see the address of its page, and a **setup code**. Leave this window open. Open a second window for the next commands.

On Windows you can also double-click `dist/try/start-server.cmd`.

### Make the admin

1. Open `http://localhost:8080` in a browser on this computer.
2. **Setup code:** type the code from the terminal. The page shows the command that prints it again.
3. **Secure address:** type `http://localhost:8080`, press **Test the connection**, then **Continue**.
4. **Password:** choose a password with 12 characters or more.
5. **Recovery codes:** the page shows 10 codes. Copy, download or print them, type one of them back, and press **I have saved them**.
6. **Authenticator app:** press **Skip for now**. You can turn it on later under **Settings**.
7. **Passkey:** press **Skip for now**, or **Add a passkey** (see [Passkeys](#passkeys) below). You can add one later under **Settings**.
8. **First device:** press **Later**. This step also says that the server asks GitHub once a day whether a newer version of ItSyncs exists. It sends nothing about you or your notes, and you can turn it off under **Settings**, **New versions**.

You see the **Overview** page. Until this is done, no device can connect. The plugin then says "Set up the server first".

### Forgot the password?

On the sign-in page, choose **Forgot password?**. Type one of your recovery codes and a new password.

If the recovery codes are gone too, leave the server running and ask it for a code in the second window:

```sh
node dist/try/server.mjs reset-code
```

It prints a code that works once, for 15 minutes. On the sign-in page choose **Forgot password?**, then **I have a code from the server**. Type the code and a new password. The page then shows 10 new recovery codes.

Devices sync the whole time, and no note is touched. Every browser is signed out, and **Alerts** says that the password was reset. The page shows this command too, with `--port` when you started the server on another port.

### The authenticator app

Under **Settings**, **Sign-in**, you can set up an authenticator app. Signing in then asks for the password and for the 6-digit code the app shows.

- The phone is not at hand: after the password choose **I can't use my authenticator app**, and type a recovery code. The page then asks whether to set the app up again or to turn it off.
- The password is forgotten: **Forgot password?** asks for a recovery code and for the app's code.
- Both are gone: the code from the server, as above. It turns the authenticator app off.

### Passkeys

Under **Settings**, **Sign-in**, you can add a passkey. It signs you in with your fingerprint, face or screen lock: press **Sign in with a passkey** on the sign-in page, and type nothing. The password keeps working.

- A passkey belongs to one address. One that you add at `http://localhost:8080` works only there, and not at `http://127.0.0.1:8080` or at an https address you set up later. The page says where passkeys work.
- The password is forgotten: sign in with the passkey, then choose **Set a new password with a passkey** under **Settings**.
- The passkey is lost: sign in with the password, and remove it under **Settings**.
- Everything is gone: the code from the server, as above. It removes every passkey.

## Part 3. Make two test vaults

```sh
node dist/try/vault.mjs "C:\itsyncs-test\Test one" --notes
node dist/try/vault.mjs "C:\itsyncs-test\Test two"
```

On a Mac or Linux, use a path such as `"$HOME/itsyncs-test/Test one"`.

The command makes the folder, the note of a test vault, and puts the plugin in. `--notes` adds 27 small notes and a picture. It never touches a folder with other notes.

Then, for each of the two folders:

1. In Obsidian, open the vault switcher (bottom left), **Manage vaults**, **Open folder as vault**, and choose the folder.
2. Obsidian asks whether you trust the author. Choose **Trust author and enable plugins**.
3. You see "Not connected" at the bottom right. If not: Settings, Community plugins, turn on **ItSyncs**.

**By hand**, if you like: make an empty vault, and the note `ITSYNCS-TEST-VAULT` with the line `I am a test vault`. Close Obsidian. Make the folder `.obsidian/plugins/itsyncs`, and copy `main.js`, `manifest.json` and `styles.css` from `dist/plugin` into it.

## Part 4. Connect both vaults

Do this in `Test one`, then in `Test two`. Each needs a **new code**. A code works once, and for 10 minutes.

1. On the server's page: **Devices**, **Add a device**, **Show code**. You see a QR code and a short code.
2. In Obsidian: Settings, **ItSyncs**, **Connect**.
3. Server address: `http://localhost:8080`. Code: the short code. Press **Continue**.
4. Check the address, and press **Connect this device**.
5. Press **Start first sync**.

You see "Connected", and "Synced" at the bottom right. `Test two` now has the notes of `Test one`.

Without the page, a code comes from:

```sh
node dist/try/server.mjs pair
```

Do not use **Copy link** for two vaults on one computer: Obsidian opens a link in the vault you used last. On a phone the link, or the QR code, is the easy way.

## Part 5. Things to try

Open both vaults in two windows, side by side. A change takes one to three seconds. Click the words at the bottom right to open the panel.

| Try this                                                                                    | What should happen                                                                                                            |
| ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Write in a note                                                                             | The other window shows it                                                                                                     |
| Make a note, a folder, a picture, a PDF                                                     | They appear in the other window                                                                                               |
| Rename a note, then a folder with many notes                                                | The same names in the other window, and no note twice                                                                         |
| Write at two **different** places of one note, in both windows at about the same time       | Both changes are in one note. A message "Auto-merged". Press **See what was merged**                                          |
| Change the **same line** in both windows at about the same time                             | Two notes. The second has a long name. The message is "Two versions kept". Press **Compare**. On the page: **Conflicts**      |
| Delete a note                                                                               | It is gone in both. It is in the bin of your computer. On the page it is in **History**                                       |
| On the page: **History**, choose a file, choose an older version, restore it                | The older text is back on all devices, as a new version                                                                       |
| Delete the folder `Many` (25 notes)                                                         | More than 20 in a day is too much, so the rest waits: page, **Decisions**. Choose to keep or to delete them                            |
| Stop the server (Ctrl+C). Write in both vaults. Start it again                              | "Offline", then "Synced" after less than a minute. Nothing is lost                                                            |
| Close Obsidian in the middle of a large change. Open it again                               | It goes on. Nothing is lost                                                                                                   |
| Close the terminal of the server hard, without Ctrl+C. Start it again                       | It starts, and nothing is lost                                                                                                |
| Look at the server's own files: `node dist/try/server.mjs where`                            | Your notes as normal files                                                                                                    |
| Stop the server. **Change** a file in that folder with an editor. Start it                  | The change comes to all devices                                                                                               |
| Stop the server. **Delete** a file in that folder. Start it                                 | No device deletes anything. Page, **Decisions**, "Missing from disk": **Restore from history** puts the file back             |
| On the page: the Overview, "Newest changes"                                                 | Each change names the device it came from                                                                                     |
| On the page: **Devices**, give a device another name, then remove it                        | The removed device stops and keeps all its files. It can connect again with a new code                                        |
| Delete the line in `ITSYNCS-TEST-VAULT`                                                   | The plugin stops at once, and says why                                                                                        |
| In the plugin, type a wrong code; then a code you used before                               | Each time a message says what is wrong and what to do                                                                         |
| Settings, ItSyncs: turn the closing animation off and on. Change the theme           | When a sync ends, the two bands close once. Not when it is off                                                                |
| Ctrl+P, **ItSyncs: Test the connection**                                             | Four lines, and each has passed                                                                                                            |
| Settings, ItSyncs, Folders: **Add folder**, choose a folder                          | It is not synced on this device. Nothing is deleted. The row says how many files are not here. **Undo** brings them back      |
| After "Two versions kept": Ctrl+P, **ItSyncs: Show files with two versions**        | The list. **Compare** shows both side by side. **Keep both**, or keep one version: the other stays in the history             |
| Open a note, Ctrl+P, **ItSyncs: Show the history of this note**                     | Its versions. **View**, **Compare with current**, **Restore**: the old text comes back as a new version                        |
| Settings, This device: **Rename**. Advanced: largest file, **Change**                       | The server page shows the new name. Larger files are not downloaded here                                                     |
| On the page: **Settings**, choose a colour set. Make the window small. Use only the keyboard | It stays easy to read and to use                                                                                              |
| Settings, ItSyncs, Advanced: **Disconnect**, then connect again with a new code      | Nothing is deleted. Every file is compared. Same files stay single                                                            |

Please write down what is confusing, not only what is broken.

## Part 6. A phone

A phone needs an address that starts with `https`. Tailscale gives you one. No port is open to the internet.

1. Install Tailscale on the computer and on the phone. Sign in to the same account on both.
2. On the computer, in a second terminal: `tailscale serve --bg 8080`. It shows an address, such as `https://my-computer.my-net.ts.net`. Tailscale may ask you once to turn on HTTPS.
3. Start the server with this address:

   ```sh
   node dist/try/server.mjs start --phone https://my-computer.my-net.ts.net
   ```

   It remembers the address for the next start. `--phone no` goes back.

4. From now on use the **https address everywhere**: for the page, for the phone, and for the vaults on this computer. Plain `http` is refused now. A vault that was connected with `http://localhost:8080` must be disconnected and connected again. It loses nothing.
5. Put the plugin on the phone.
   - **Android:** in Obsidian make a vault `Test phone`, stored on the device. Make the note `ITSYNCS-TEST-VAULT` with the line `I am a test vault`. With a file manager that shows hidden files, make the folder `.obsidian/plugins/itsyncs` in the vault, and copy the three files of `dist/plugin` into it (by USB, for example).
   - **iPhone:** the same in the Files app, "On My iPhone", Obsidian. Hidden folders are not shown there. The way that works is from a computer with a cable: [the plugin guide](docs/INSTALL-PLUGIN.md#on-an-iphone-or-ipad) says how. Put the note of a test vault into the folder too.
   - Then close Obsidian on the phone completely, open it, and turn on the plugin: Settings, Community plugins.
6. On the page: **Devices**, **Add a device**, **Show code**. Scan the QR code with the camera of the phone, and open the link in Obsidian. Or type the address and the short code.
7. Check the address on the phone, **Connect this device**, **Start first sync**.

| Try this on the phone                               | What should happen                                                               |
| --------------------------------------------------- | -------------------------------------------------------------------------------- |
| Write on the phone, look at the computer            | It is there after a few seconds                                                  |
| Airplane mode, write, airplane mode off             | "Offline", then "Synced"                                                         |
| Write, and close the app at once. Open it later     | The change is sent then. A phone syncs only while Obsidian is open on the screen |
| Lock the phone for ten minutes, change on the computer | After you open Obsidian, the change comes in a few seconds                       |
| Take a picture into a note                          | It comes to the computer                                                         |
| A file larger than 50 MB                            | A phone does not take it, and says so                                            |
| Turn the phone to the side, use large text          | All words and buttons can still be used                                          |

## With Docker instead

This is for this computer alone, without a phone. You need Docker Desktop. The first start downloads the Node image.

```sh
npm ci
npm run try
docker compose -f dist/try/docker-compose.yaml up -d --build
docker exec itsyncs-try setup-code
```

Then go on with [Make the admin](#make-the-admin). Other commands:

| What           | Command                                                                                              |
| -------------- | ---------------------------------------------------------------------------------------------------- |
| A code         | `docker exec itsyncs-try itsyncs pair --vault notes --server http://localhost:8080`              |
| A new password | `docker exec itsyncs-try reset-code`, then **Forgot password?** on the page                        |
| The log        | `docker logs itsyncs-try`                                                                          |
| Stop           | `docker compose -f dist/try/docker-compose.yaml down`                                                |
| Delete all     | `docker compose -f dist/try/docker-compose.yaml down -v` (this also deletes the notes of the server) |

Do not run it at the same time as `server.mjs start`: both use port 8080. For a server in Docker that other devices reach, read `packages/server-app/README.md`.

## When something looks wrong

Nothing here deletes your files. Waiting is always safe.

| You see                               | Do this                                                                                                                      |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| "Set up the server first"             | Do [Make the admin](#make-the-admin). The device then goes on by itself                                                      |
| "No server answers"                   | Is the window of the server open? Is the address the same?                                                                   |
| "That code does not match"            | Make a new code. A code that is older than 10 minutes says this too                                                          |
| "This code was already used"          | Make a new code                                                                                                              |
| "Wait a minute and try again"         | There were too many tries. The code is still good                                                                            |
| "Server asks to wait"                 | Nothing. It goes on by itself                                                                                                |
| "This address starts with http"       | Plain `http` works only for `localhost` and `127.0.0.1`, so only on the computer of the server                               |
| "This is not a test vault"            | Look at the note: top folder, exact name, first line exactly `I am a test vault`                                             |
| "Offline" for more than a minute      | Open the panel, press the round arrow                                                                                        |
| "Needs you"                           | Open the panel. Each line says what you can do                                                                               |
| "Another window syncs this vault"     | The same vault is open twice. Close one                                                                                      |
| "This device is full"                 | Make room, then press **Try now**                                                                                            |
| "Sync stopped"                        | Collect the log, then press Sync now                                                                                         |
| The server says the port is in use    | Add `--port 8090` to every command of `server.mjs`, and use that number in the address                                       |
| You forgot the password of the admin  | [Forgot the password?](#forgot-the-password): a recovery code, or `node dist/try/server.mjs reset-code`                      |

### Get the log

1. **From the plugin:** press Ctrl+P (Cmd+P on a Mac), run **ItSyncs: Copy details for support**, and paste it into a file. Do it on both devices. It holds codes, numbers and times. It holds no file names, no text, no address and no password.
2. **From the server:** `node dist/try/server.mjs where` says where `server.log` is. It holds no note text and no codes. It can hold names of your test vaults and devices' IDs.
3. Write down: what you did, what you expected, what you saw, and the time.
4. If files look wrong, stop the server with Ctrl+C and copy both vault folders and the server's data folder before you do anything else.

## Stop and clean up

1. Stop the server: Ctrl+C in its window. Wait for "The server has stopped".
2. To go on another day, just start it again.
3. To delete everything:
   - Plugin: Settings, ItSyncs, Advanced, **Disconnect**. Then in Obsidian remove the two vaults from the list, and delete the folder `C:\itsyncs-test`.
   - Server: `node dist/try/server.mjs clean`, and type `yes`.
   - Phone: delete the test vault. On the computer: `tailscale serve reset`.
   - Docker: see the table above.
   - The plugin's database stays in Obsidian's own storage. It holds parts of your test notes. It goes when you clear Obsidian's data.

## Known limitations

- Test vaults only. Data of this prototype is not carried into a later version.
- One vault on the server, with the name `notes`. The page cannot make a vault.
- A first sync sends one file after the other, with about four requests for each. Thousands of files take minutes.
- A phone syncs only while Obsidian is open on its screen. It takes files up to 50 MB.
- On the page: keeping one side of a conflict, backup, export and limits are not there yet. It says "This server can't do that yet."
- In the plugin, keeping one of two versions works only while the server has both exactly as this device has them. Otherwise it says why, and you keep both.
- The history in the plugin puts back the text of a note. Other files are restored on the server page.
- A larger size limit downloads a file listed as too large only once it changes on the server.
- A file that is already on a device and in a folder skipped later is deleted there when the server deletes it (to the bin of the computer).
- An expired code is called a wrong code.
- A delete of more than 20 files in one day waits for the owner. The number cannot be changed yet.
- Only notes (`.md`) are merged. Two changes of the same line, or of a picture, give two files.
- A file that is deleted or renamed while Obsidian is closed may be asked about ("missing"). It is never deleted elsewhere by a guess.
- A folder that another program renames while Obsidian is open can show its files twice for a while: the old ones as "missing", the new ones as new files. Nothing is lost.
- The links of notes are not rewritten on the other device: they are part of the notes and come with them.
- `.obsidian` (themes, plugins, settings) is not synced.
- Do not use another sync tool on a test vault. The plugin does not check for one.
- The server on a network folder, and Docker on Windows with a Windows folder as data, are not supported.
