# The dashboard

This page is for anyone who uses a Maison pool. After reading it, you can see what your machines are doing, find out
why a job failed, and get the files a job made.

![The dashboard with two jobs running, a render and an encode, and a timeline for each of four
machines](images/dashboard.png)

## Open it

Open Maison on a computer that's in the pool and choose "Open the dashboard". From any other computer on your network,
go to the address of the machine that runs the pool, such as `https://mac-mini:7878/`.

A browser you haven't used before shows a code. Approve it on a dashboard where you are signed in, or
[sign in another way](access.md#signing-in-to-the-dashboard).

## See what is going on

The top of the page says how many jobs are running and how many machines are online. Below that are these parts, each
only when it has something to show:

- "Needs attention" lists what went wrong in the last day, such as a failed job or a disk that's almost full. "Clear"
  hides the jobs from the list in this browser. They stay on the Jobs page.
- "Now" has the jobs that run or wait. You see how far each one is and about how long it still takes. A job that waits
  says why.
- "Machines" has a line for each machine, with a bar for each job. Choose a bar to open the job, or the machine's name
  to open its page.
- "Latest jobs" has the last five.
- "Schedules" says when each [schedule](schedules.md) runs next and how it went last time. "Run now" starts one.

The page also tells you when there is [a new version of Maison](updating.md#update-every-machine-from-the-dashboard),
and when a coding agent waits for your answer. It keeps itself up to date, so there's no need to reload.

## Find out why a job failed

Choose the job. Its page starts with what failed first: the test or the error, with its file and line.

![The page of a test run: the failed test and its line at the top, then Linux and macOS in green and Windows in
red](images/systems.png)

Below that are the command, the files the job made and its log, with the errors in red. You can do these things there:

- "Cancel" stops a job that is still running.
- "Run again" starts the same job once more.
- "Download all" gets the job's files as one zip, and "Download log" gets the log.

Work that is split over machines has one page. It shows each piece and which machine did it. "Machines not used" says
why a machine took no part.

A search for the commit that broke a test has a page too. It names the commit it found, and shows every commit with its
result. Choose one to see its run.

## Find an older job

The Jobs page lists the jobs of the last two weeks, by day. You can show only one project, one machine or one result.
The address of the page keeps your choice, so you can bookmark it.

## Look at one machine

A machine's page shows how busy it is, what it can do and its latest jobs. "Hardware" lists the processor, the disks
and the graphics cards.

After you install a program there, such as Blender, choose "Check for new tools". Maison then looks again at what the
machine can do.

## Change how the pool works

The Settings page has the choices for the machines, jobs, access, backups and updates. [Settings](settings.md) goes
through it. The [Sessions page](sandbox.md#sessions-from-the-dashboard) starts coding agents on your machines and
follows them.

## Use the same data in a script

`GET /api/status` returns the state of the pool in one answer: the machines, the recent jobs with their timings, the
queue and the repositories. The buttons on a job's page have addresses too:

| Button | Request |
|---|---|
| Run again | `POST /api/jobs/<id>/again`, or `POST /api/groups/<id>/again` for work that was split |
| Download all | `GET /api/jobs/<id>/zip`, or `GET /api/groups/<id>/zip` |
| Download log | `GET /api/jobs/<id>/logs?download=1` |

Cancelling, running again and starting a schedule need a key with the `submit` scope.
[Keys and scopes](access.md#keys-and-scopes) explains them.
