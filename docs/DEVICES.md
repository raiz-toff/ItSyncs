# Your devices

## Several devices

Connect as many devices as you like. Each one needs the plugin and a code of its own: [Connect a device](CONNECT-A-DEVICE.md). All of them sync the same vault.

- Connect one device at a time, and wait for "Synced" before the next.
- A device that was away for a long time compares every file with the server when it comes back. That check deletes nothing.
- Use Obsidian on one device at a time if you can, and wait for "Synced" when you change devices. That keeps [conflicts](CONFLICTS.md) rare.

The admin page lists every device under **Devices**, with the time each one was last seen.

## Rename a device

The name shows in the list of devices on the admin page. Your files do not change.

- **On the device:** Settings, **ItSyncs**, **This device**, **Rename**.
- **On the admin page:** **Devices**, the device, **Rename**.

## Pause sync on a device

A pause stops sending and receiving on one device until you turn it off. It stays paused when Obsidian restarts. Nothing is lost: what you write stays in your files and is sent when you resume, and what your other devices change waits on the server.

- On a computer: the switch beside the status in the status bar.
- On every device: the commands **ItSyncs: Pause sync** and **ItSyncs: Resume sync**, or **Pause sync on this device** in the plugin's settings.

## Remove a device

On the admin page, open **Devices**, find the device, and choose **Remove device**. From that moment it can no longer sync: it gets nothing new and can send nothing.

The same from the command line:

```sh
docker exec itsyncs itsyncs devices                          # the list, with the id of each device
docker exec itsyncs itsyncs remove-device --device <id>
```

To stop using ItSyncs on a device that you keep, disconnect it first: [Remove the plugin from a device](INSTALL-PLUGIN.md#remove-the-plugin-from-a-device).

## You lost a phone or a laptop

Remove the device, as above, as soon as you can.

- The notes that are already on the lost device stay on it. The server cannot delete them there. Protect your devices with a screen lock and an encrypted disk.
- The notes on the server and on your other devices are not touched.
- If you find the device again, connect it again with a new code. Nothing is deleted. Every file is compared with the server.

## A new phone or a new computer

Install Obsidian and the plugin on it, make an empty vault, and [connect it](CONNECT-A-DEVICE.md). The first sync downloads every note. Then remove the old device on the admin page.
