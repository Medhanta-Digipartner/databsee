# Fast lane for one-product releases (D-223)

A full release builds, ships and restarts every app (30-60 min, the whole site blinks). Most releases change one
product's pin only. For those the same signed path is shorter. Signing, the decision row, the change record and the
screen checks stay as they are.

## Which lane
`deploy/lane.ts` decides this on GitHub Actions. It compares the customer config before the push with the config now.
- **full**: the default. Used for a manual run, a first apply, or any change other than version, reason and
  change_ref. Also used when `v<old>..v<new>` changes anything outside `docs/` and `customers/` besides one product's
  `manifest.json`, when that manifest changes beyond `source.commit`, or when the product is not licensed.
- **app**: one product's pin changed. Only its image ships (with its ML and edge workers, if it has them). No platform
  image ships: the server tags the one it runs, because the tree is the same apart from the pin.
- **static**: an app change where the new image differs from the old one only in files under one web folder (the
  nearest folder with an `index.html`). `deploy/image-diff.py` checks this. The migrations, the image settings and the
  workers must also be unchanged. Only the changed web files ship. The server lays them on the old image (seconds).

`lane.json` in the bundle names the lane. It is covered by the release signature like every other file.

## On the server (`deploy/apply.sh`, `deploy/apply.ts`)
1. Verify the signature (as always).
2. Every apply, full or lane, first takes a base backup if the latest is over 24 h old (`backup.sh base-if-old 24`).
   Then it creates a named restore point in the WAL, `rel-<version>-<UTC time>` (`backup.sh point`). WAL is archived
   continuously, so `deploy/restore.sh <base> name:<point> <folder>` brings the whole server back to that moment. The
   PL-11 restore test covers this.
3. A lane is refused (use the full bundle) unless the server runs the lane's base version with the same config,
   settings and secrets (every `$MEDHANTA_STATE` file apply would write stays the same).
4. **app**: migrate that product's database only. **static**: no migration.
5. No-downtime switch:
   - Start a standby copy of the new version beside the old one (`compose run`, port 8199 + instance offset).
   - Wait until it is healthy.
   - Point the product's site at the standby (proxy config backed up to `$MEDHANTA_STATE/proxy-backup/`, changed,
     validated, reloaded; never restarted).
   - Recreate the service on the new image and wait until it is healthy.
   - Point the site back and remove the standby.
   - If something fails, the product goes back to its old image and the site goes back to the service. If the
     site's `reverse_proxy` line is not found, the product restarts in place (a few seconds).
6. Smoke: every service is healthy, and every login and link view works (`dbProblems`). If the smoke fails, the
   product is switched back.
7. `$MEDHANTA_STATE/releases.log` gets one JSON line per apply: version, from, lane, change_ref, reason, base backup,
   restore point, LSN, result and seconds.

## Tests for a lane release
The product's own tests run in its repo's CI on the pinned commit. The platform tree does not change, so the full
platform suite is not needed before a lane release. The lane's own checks are the platform smoke above. GitHub CI
still runs the full suite on every push to main.

## Restore to before a release
```
ls $ARCHIVE/base                                   # latest base older than the point
deploy/restore.sh $ARCHIVE/base/<stamp> name:rel-<version>-<time> /var/lib/restore-trial   # then start PostgreSQL on it
```
