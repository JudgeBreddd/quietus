# Backups and restores

Quietus backs up a stack before it updates it, on a schedule if you set one, and when you press Backup. A backup that is empty or can't be read back is a failed backup, and the update does not start.

The exception is a stack tagged `blue-green` and not `protected`: its updates take no backup.

## What is saved

| The stack has | Saved as |
|---|---|
| PostgreSQL | `pg_dump` in custom format |
| MySQL or MariaDB | `mysqldump` |
| SQLite files | a consistent snapshot of each database |
| Folders and volumes it can write to | one `tar.zst` per mount |
| A custom backup command you set | whatever that command writes |

A database stack's backup holds the dump and its other writable folders. The database's own data folder is never copied, because files copied from under a running database are not a backup.

**Only one database per stack is dumped.** A second one in the same stack (another Postgres, a Redis, a MongoDB) is listed as "not saved". Back it up with its own tool.

A SQLite file that can't be snapshotted (locked for 15 seconds, or too little free space) is copied as it is, and the work log names it.

## The app is offline while it runs

The stack is stopped during its backup, so the backup is one moment in time. Three things stay up:

- a database that is saved by a dump
- a stack that serves the host's DNS
- a stack with a custom backup command

If Quietus itself is stopped mid-backup, it starts those containers again at its next boot.

## How a backup is checked

- A Postgres archive is read back in full through `pg_restore` in the database container.
- An SQL dump is read to its closing line.
- A volume archive is listed and counted.
- An update waits while the backup disk has less than twice the size of the stack's last backup free (1 GB when there is none). Quietus tells you once and starts the update by itself when there is room.
- Free space is checked again, against the measured folders, before anything is stopped. The check counts this one backup only, not other updates running at the same time, and not a Restic repository on another disk.

"Verified" means read back in full.

### Every backup is tried out

Reading a backup back does not prove it restores. So Quietus also restores each new one in a throwaway copy, and tries the newest backup of every stack again once a week:

- **A database dump** is loaded into a new container of the same image, with no network and none of the stack's folders. Its tables are counted against the dump.
- **A folder archive** is unpacked into an empty folder, and every file in it is looked for.

Your stack is not touched, the app is not offline for it, and the copy is removed afterwards. The backup's row says what came of it:

| It says | It means |
|---|---|
| Restored in a throwaway copy | The backup restores |
| Could not be restored when tried | The backup is bad. A new one is not kept, and the update does not start. For one from the shelf you get an alert; take a new backup |
| Could not be tried out | The try itself could not run or tell, and the row says why. The backup was still read back in full, and updates go ahead |

A try needs free space: the unpacked size of a folder where backups are written, and three times the size of the dump on Docker's disk, with 1 GB to spare. It stops after 15 minutes for a new backup and an hour for the weekly one. A database that only starts with its own config file or extensions can't be tried out.

Backups made by your own command are not tried out. Turn this off in Settings → Backups & Retention → Try out every backup.

## Large folders

A folder over the size limit (Settings → Backups & Retention, 20 GB by default, 0 for no limit) fails the backup, and with it the update. The message names the folder. Either raise the limit, or tag the stack `backup:skip=<path>`.

- The tag takes the folder's path in the container, its path on the host, or the volume's name. A tag holds 64 characters, so use the shorter one for a long path.
- A skipped folder is listed as "not saved", and a rollback does not restore it.
- On a database stack, a folder that is too large or can't be copied is left out instead of failing the backup. If that update then fails, the message names every folder that was not restored.

A folder that has another file system mounted inside it (a ZFS dataset, a btrfs subvolume, an NFS share) refuses the backup and names the inner path. Skip the folder, or give the inner one its own mount.

## Keeping and pruning

- The last 3 backups of each stack are kept, unless you change it.
- Backup files are readable only by the user Quietus runs as. To restore one by hand you need `sudo`.
- A dump or restore is stopped after 120 minutes, unless you change it in Settings.

### Restic

Choose Restic in Settings for encrypted, deduplicated backups. Set `RESTIC_PASSWORD` or `RESTIC_PASSWORD_FILE` in Quietus's environment, and keep a copy of that password somewhere else: without it the backups can't be opened.

## Restoring

Press Restore on a backup in the stack's page. A restore returns that backup or fails loudly.

- **The stack is on hold until the restore is loaded and checked.** If it can't be finished, the stack stays stopped and you are told. It is never started on half-restored data, and it stays down after a reboot. You clear the hold on the stack's page.
- **A folder restore refuses while another container uses that folder**, one inside it, or one above it. Monitors such as cAdvisor that mount `/` read-only are the usual cause. You can allow one by name in Settings → Backups & Retention → Allowed read-only readers; it may then see the folder half restored.
