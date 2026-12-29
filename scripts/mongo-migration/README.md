# The move from MongoDB to PostgreSQL

Used once, at go-live. Delete this folder, the `mongodb` package, `test:db:mongo`, `test/db/parity.db.js`,
`test/db/migration.db.js` and the MongoDB service in CI when the old database is gone.

| File | What it does |
|---|---|
| `copy.js` | Copies every document, reads each one back and compares it. `--dry-run` does the same and rolls back. |
| `compare.js` | Builds every export (CSV, JSON, XML) and the data of every Shopify push from both databases and compares them. |
| `mongo-repositories/` | The queries as they were on MongoDB, for the comparison and the tests. |

Both scripts only read MongoDB, take their settings from the environment, and load no scheduler. `copy.js`
loads nothing of the service but the database code; `compare.js` refuses connections to anything but the two databases
and any write. Neither can send a message or reach a store.

## The service does not start without a finished copy

`copy.js` writes the data and the table `copy_finished` (time and number of documents per table) in one transaction, so a
copy that failed, was cut off, found an empty MongoDB or was a dry run leaves neither. Before it does anything else, also
before migrations and schedulers, the service looks for that table and stops when it is missing. That covers a forgotten
copy, a wrong `DATABASE_URL` and an emptied database schema, whether or not `MONGO_URI` is set.

It cannot tell that a finished copy is old. A copy made while the old version was still running must be repeated in step 4.

## Go-live

**The old and the new version must never run at the same time.** Both start schedulers that push to live Shopify stores.

A push to `main` deploys and starts the new version at once, so the copy comes before the merge, from an image built
from this branch (`docker build`, then `docker save | ssh ... docker load`; call it `portal-copy`).

1. Create the database and role, and add `DATABASE_URL` to `data/.env`. The old version ignores it.
2. While the old version still runs, do a dry run and read the notes it prints:

   ```
   docker run --rm --env-file data/.env --network mongo --network db portal-copy node scripts/mongo-migration/copy.js --dry-run
   ```

3. Check in the admin portal ("Catalogue Sync") that nothing is running, then `docker compose stop`.
4. Run the same command without `--dry-run`, then once more with `compare.js`. Both must exit with 0. Do this also when an
   earlier copy succeeded.
5. Put `deploy/docker-compose.t4a.yaml` on the server (network `db` instead of `mongo`) and merge. The deploy starts the
   new version. With the old container stopped it has nothing to roll back to by itself; see "Way back".
6. When all is well, remove `MONGO_URI` and `MONGO_DB_NAME` from `data/.env`.

**Starting the service can write to live stores**: it imports due feeds and pushes them, catches up a missed catalogue
refresh, and uninstalls the app from stores whose install was never finished within an hour. `EXTERNAL_SCHEDULER=off` and
`PRODUCTS_DOWNLOAD_SCHEDULE=off` hold back the first two; the third has no switch.

**Way back:** stop the new version, put the old compose file back and start the previous image (`APP_IMAGE=...:<old commit>`);
its settings are still in `data/.env` and MongoDB was only read. Whatever
the new version wrote since is missing there: Shopify tokens it refreshed no longer work in the old copy, so those stores
must reconnect, and products it created in a store are not in the old product map.

Running `copy.js` again is safe: rows the new version has changed, created or deleted stay as they are.
