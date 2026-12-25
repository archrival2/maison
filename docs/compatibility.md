# Compatibility and retention

This page is for the owner of a Maison pool. After reading it, you know what an update keeps working and changes on
disk, and how long the pool keeps jobs, logs and files.

## Versions

Maison is released from its main branch. Each build names itself (`maison version`, the dashboard's footer, each
worker's line in `maison workers`) by its commit. There are no long-lived release branches: **the supported version
is the latest release**, and a fix ships as a new release, not as a patch to an older one.

## What stays compatible

| What | Rule |
|---|---|
| Coordinator and workers | They speak a numbered protocol (`PROTOCOL_VERSION`). A worker of another protocol number is refused with a message naming both; within one number, newer parts are optional features a side announces, so an older worker keeps working with a newer coordinator and is shown "out of date". Update the coordinator first, then the workers (`scripts/canary-deploy.sh` does one machine first). |
| CLI, MCP and REST | Fields are added, not renamed or removed, within a protocol number. A client older than the coordinator sees what it knew; a removed or renamed field is a new protocol number and is said in the release notes. |
| `coordinator.json`, `worker.json` | Each has a `schemaVersion`. An older file is upgraded in place by numbered steps, keeping a copy (`worker.json.v0.bak`). A file newer than the running Maison is refused and never rewritten. An unknown field is reported, not refused, so a hand-edited file for a newer Maison of the same version still starts. |
| Tool, plugin, engine and adapter definitions | Also versioned by `schemaVersion`, upgraded in memory (they may be in a read-only checkout). An unknown field in a definition is an error: a typo would otherwise change what runs. |
| The database | Numbered migrations (`PRAGMA user_version`), each once, in a transaction. Before one runs, the database is copied to `maison.db.v<old>.bak` (the last three kept, readable by the coordinator's account only). A database from a newer Maison is refused: update Maison or restore a backup. |
| Downgrades | An older Maison refuses newer files and databases rather than misread them. The dashboard's "Roll back" goes back to the previous release and puts back the database copy the upgrade kept; the newer database is kept beside it (`maison.db.rolled-back-<time>`), so jobs recorded since the upgrade are only there. Config files: put back their `.v<old>.bak`. |

## How long things are kept

| What | Default | Setting in `coordinator.json` |
|---|---|---|
| Jobs and their logs | 14 days | `retentionDays` |
| Artifacts (files jobs bring back) | 7 days; an upload that would leave less than `artifactMinFreeMB` (2048 MB) free is refused | `artifactRetentionDays`, `artifactMinFreeMB` |
| Input files of plugin jobs (scenes, videos) | 30 days unused | `assetRetentionDays` |
| A split's outputs, copied for joining and checking them | as artifacts; without room for them (`artifactMinFreeMB`) the join or check fails and says so | `artifactRetentionDays` |
| Database upgrade copies | the last 3 | (fixed) |

Settings can be changed on the dashboard's Settings page or in the file; they apply at the next cleanup (artifacts
and inputs hourly, jobs every 6 hours). A job's own page and `maison job ID` say until when its artifacts are kept.
Workers keep their caches within the limits in `worker.json`: `cacheMaxMB`, `assetCacheMB` and `minDiskFreeMB`. They
remove a job's folder when it ends. `keepFailedJobDirs` keeps the failed ones, and `--keep-on-failure` keeps one job's
checkout for a day.

Secrets (`secrets.json`) and keys are kept until removed.
