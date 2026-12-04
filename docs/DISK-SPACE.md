# Disk space

**Today the server keeps every version of every file for ever**, and deleted files too. So the space it uses only grows. This version has no way to remove old history.

## How much space you need

What the server keeps for each file: the file itself, one more copy as its newest version, and one copy of every older version. So it needs twice the size of your notes on the first day, and more over time. A backup needs its own size once more while it is made.

Notes are small, so all this grows slowly. Pictures, PDFs and other large files that change often make it grow fast.

Plan for at least three times the size of your vault, on a disk inside the server's computer.

## See how much is used

```sh
docker exec itsyncs itsyncs status      # "contentBytes": what your notes and their history take
docker system df -v                     # the line of the volume itsyncs_itsyncs-data
df -h                                   # how full the disk is
```

## When the disk is nearly full

The server protects what it already has. When less than 5 % of the disk is free, or less than 1 GB, it takes no new content. Nothing is lost: each device keeps its changes and sends them when there is room again.

You see it with `docker exec itsyncs itsyncs attention`: it shows `quota`. What to do:

1. Make room **outside** the server's data: delete other files, old backups that you have copies of, or unused Docker images (`docker image prune`).
2. Delete folders the server left for you to delete, when you are sure you do not need them: `replaced-<time>` after a restore, and `before-update` after an update. [Backup, restore, export and updates](BACKUP-AND-UPDATES.md) says what each holds.
3. Or move the server to a bigger disk: [Move to a new computer](BACKUP-AND-UPDATES.md#6-move-to-a-new-computer).

Never delete other files inside the server's volume by hand. The notes and their history belong together.

Devices go on by themselves when there is room. You do not need to restart anything.

## When a device is full

That is a different thing: the phone or the computer has no room for a file from the server. The plugin says "Device full: sync paused", and nothing is lost. Free some space on the device, and sync goes on by itself. Do not clear Obsidian's own data: unsent changes are kept there.
