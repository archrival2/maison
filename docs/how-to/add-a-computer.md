# Add a second computer to your pool

This guide is for anyone who has Maison on one computer and wants the others to help. After it, the second computer
takes a share of the work, whatever system it runs.

## Before you start

The first computer has to be on, with Maison set up. Both computers have to be on the same network. If they aren't,
[networks](../networks.md) says what to do.

## On the new computer

[Install Maison](../install.md#install-it) there. Setup opens in the browser and finds your pool by itself:

1. Choose "Join this pool".
2. Check the name and the disk for Maison's files, then choose "Join".
3. Setup shows a code of four characters. Leave the page open.

![Setup on the new computer, with the code 38SB in large letters and the words "Waiting for
approval"](../images/join-code.png)

## On the first computer

Open the dashboard. It asks about the new computer, and shows the code it has:

![The dashboard asks: kitchen-pc wants to join your pool. It shows the code 38SB, with Deny and
Approve](../images/join-approve.png)

If the codes are the same, choose "Approve". If they aren't, choose "Deny": another computer is asking.

## Finish

Back on the new computer, choose "They matched". Setup starts Maison, looks at what the computer can do, and says when
it's in:

![Setup's last page, "This computer is in your pool", with the languages it can run jobs for](../images/join-done.png)

To see it work, run something on every machine that can help, such as a [render](render-with-blender.md), or your
[tests on each system](test-on-three-systems.md). The dashboard shows both computers.

## Decide how much it helps

Open Maison on a computer to change what it does for the pool. Under "Jobs on this computer" you choose:

- whether it takes jobs at any time, only when a job names it, or not at all for now;
- how many jobs it runs at once;
- whether renders and encodes wait while you're using the keyboard or mouse.

A computer that's too small to help can still use the pool. Turn off "Run jobs on this computer" before you choose
"Join", and it only sends jobs.

## If something goes wrong

These are the usual cases:

- Setup doesn't find the pool: choose "Join an existing pool" and type the first computer's name. If that fails too, a
  firewall may be in the way: see [networks](../networks.md).
- The dashboard doesn't ask: use a browser that's signed in as the pool's owner, such as the one on the first computer.
- You closed setup too early: open Maison again, and it goes on where it was.
