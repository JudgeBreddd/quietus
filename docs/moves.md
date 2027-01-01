# Moves: updates that change an app's data

Some updates can't be done by swapping the image. A new Postgres major can't read the old one's files, and some apps change the database they use. Quietus can do such an update: it tries the move on a copy, compares the data, and only then does it for real.

## When a move runs

| Policy | A waiting move |
|---|---|
| `auto-all` | Runs by itself, in the stack's update window if it has one |
| any other | Waits until you press **Move now** |

- **Moves are off until you set a rehearsal folder** in **Settings → Rehearsed updates**. Copies are made there.
- Nothing moves by itself in watch-only mode, on a stack on hold, or on one you stopped.
- **A protected stack** can move too, but only after one of its backups was restored in a copy in the last 35 days. Quietus tries one a week.

The stack's page says why an update waits and what ends the wait. A wait that only you can end is sent to you once, after 14 days.

## What happens

1. **On a copy.** Quietus copies the data and builds the new version from it, with no ports and no internet access. The app keeps running meanwhile.
2. **The comparison.** Quietus reads every table before and after. For a Postgres major: the rows, a checksum of the contents, the counters, and the number of indexes, constraints, views, functions and triggers. If anything is missing or different, the move does not happen.
3. **For real.** The app stops, and the same steps run on the data as it is then. An undo copy is made, the compose file is changed, and the database is compared once more before the app starts.
4. **A day later** Quietus checks the app again, or once it is awake if it sleeps. After 30 good days it deletes the undo copy.

The app is offline during step 3: minutes for a small database, longer for a large one. Each disk involved needs about three times the size of the data free, or the move does not start.

## If something goes wrong

- **Before the app is open again**, Quietus undoes the move by itself. The old data was never written to, so the old compose file goes back and the old version starts.
- **After the app is open again**, Quietus never undoes it, because that would lose what you added since. It alerts you and keeps the undo copy.
- After an undo it tries once more a week later. After a second undo it waits for you.

## What may be lost without asking

Three kinds of table, recognized by their names: **sign-ins** (you log in again), **old notifications**, and **caches**. A move between two Postgres versions loses none of these. Anything else that would be lost stops the move.

## When an agent is involved

A new Postgres major needs no agent. For other moves an agent looks for the steps, and Quietus runs and compares them itself. This happens when you press **Move now**, or by itself if the setting `agentOnFailedUpdate` is on. It is off by default, and has no switch on the Settings page yet.

**The agent works on a copy of the app's data, and can read it. What it reads goes to your model provider.** That includes a protected stack set to `auto-all`. The copy has no internet access and is deleted afterwards; the agent never touches the real app. If you don't want that for a stack, leave it on another policy and don't press **Move now**.

## Limits

- **Folders only.** A stack that keeps data in a named volume can't be moved yet.
- **A running MySQL, MariaDB, MongoDB or InfluxDB** can't be copied for a move yet.
- **Size.** Each folder must fit the copy limit, 5,000 MB (the setting `rehearsalCopyMaxMb`, not on the Settings page yet).
- **Scripts elsewhere.** Quietus looks in your compose files, and in scripts in your stacks folder, for anything else that reads the app's data, and waits if it finds something. A container that only has a read-only view of the whole disk, such as a monitor or a dashboard, does not count. A cron job or script kept elsewhere is not found. Check those yourself first.
