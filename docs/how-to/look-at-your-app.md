# Let an agent look at your app

This guide is for anyone who builds a desktop app or a game with an AI agent. After it, the agent opens the app on your
Windows PC and your Mac and looks at its window. It sees for itself whether a change to a screen came out right.

## Before you start

You need these things:

- A PC with Windows or a Mac in your pool, with you signed in and the screen unlocked. Maison can't keep an app open on
  Linux yet.
- An AI app that has [Maison's tools](let-an-agent-check-its-work.md). You can also do it yourself, with commands.
- A pool that asks for keys. Pools do, unless you turned that off.

## Allow it on each machine

An app that Maison opens runs under your account, so nothing opens until you allow it. On each machine:

1. Open Maison and choose "Change" beside "Icon and extras".
2. Turn on "Let agents open and look at your apps".
3. Add the folder that contains your apps. Agents can then open programs in this folder.
4. To open apps that the agent just built, also tick "Also open programs that jobs send". Anyone who may submit jobs to
   the pool can then send a program, and it runs under your account.
5. On a Mac, allow Screen Recording when macOS asks. The setting is in System Settings > Privacy & Security > Screen
   Recording.

## Ask the agent

Say what to look at, in plain words: "Make the score bigger, then open the game on Windows and macOS and check that it
still fits." The agent builds the game on each system, opens it with Maison's `use_app` tool, and gets a picture of the
window from each machine. If the score doesn't fit, it sees that, changes the code and looks again.

An agent can only look. It can't click or type in the app, so it sees only the screens that open without a click. If
your app has an argument to start on a certain screen, tell the agent about it.

You can follow it on the dashboard. The app's page has every picture, with the machines beside each other, and a button
to close the app.

![The page of an open app: for each step, the game's window on macbook and office-pc side by side, and both machines
below with their logs](../images/app.png)

## Do it yourself

Build the app, and keep its files:

```bash
maison run --all-os --command "npm run package" --artifacts "out/**"
```

Open it from that run. Each machine gets the files that its own system built:

```bash
maison app open Game --from g-81c0d2aa17
```

If the app's files are in a folder on your computer, use `--inputs out` instead of `--from`. The output ends with the
app's id. Use it to look again, and to close the app:

```bash
maison app do g-3b7f02c9d4 "wait 2000" look
maison app close g-3b7f02c9d4 -o shots
```

The first command waits 2 seconds and takes another picture. The second closes the app and puts all the pictures in the
folder `shots`.

## When an app opens, and when it closes

Your machine stays yours:

- An app opens only if nobody has used the mouse or keyboard for 5 minutes, and the screen is unlocked.
- It closes as soon as someone uses the machine or the screen locks.
- It also closes after 10 minutes without a step, and after an hour in all.
- A picture shows the app's own windows, and nothing else on your screen.

## If something goes wrong

A machine that can't open the app is listed with the reason. These are the usual ones:

- "Someone is using this machine": leave its mouse and keyboard alone for 5 minutes.
- "The screen is locked": sign in, and set the machine to lock later. Over Remote Desktop, leave the connection open:
  Windows locks the screen when you disconnect.
- The helper opens only programs in its folders: tick "Also open programs that jobs send", as in step 4 above.
- The app closed by itself: the answer has its exit code and what it printed.

[The helper](../helper.md#open-apps) has the settings behind the switch.
