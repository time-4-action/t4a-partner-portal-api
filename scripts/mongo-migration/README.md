# The move from MongoDB to PostgreSQL

Used once, at go-live. Delete this folder, the `mongodb` package, `test:db:mongo`, `test/db/parity.db.js`,
`test/db/migration.db.js` and the MongoDB service in CI when the old database is gone.

| File | What it does |
|---|---|
| `copy.js` | Copies every document, reads each one back and compares it. `--dry-run` does the same and rolls back. |
| `compare.js` | Compares every document of every table, then builds every export (CSV, JSON, XML) and the data of every Shopify push from both databases and compares them. |
| `mongo-repositories/` | The queries as they were on MongoDB, for the comparison and the tests. |

Both scripts only read MongoDB, take their settings from the environment, and load no scheduler. `copy.js`
loads nothing of the service but the database code; `compare.js` refuses connections to anything but the two databases
and any write. Neither can send a message or reach a store.

## The service does not start without a finished copy

`copy.js` writes the data and the table `copy_finished` (time and number of documents per table) in one transaction, so a
copy that failed, was cut off, found an empty MongoDB or was a dry run leaves neither. Before it does anything else, also
before migrations and schedulers, the service looks for that table and stops when it is missing. That covers a forgotten
copy, a wrong `DATABASE_URL` and an emptied database schema, whether or not `MONGO_URI` is set.

A real run takes that table away in a step of its own before it begins, so when a second copy fails, the service does not
start on the data of the first one.

The service cannot tell that a finished copy is old. A copy made while the old version was still running is only a
rehearsal; step 6 makes the real one in a new database.

## Every attempt gets a new, empty database

`copy.js` can run again as long as the service has never started on the database. After that the rows it changed, created
or deleted are no longer a plain copy: the last three columns of the table it prints are not 0, it writes nothing and
exits with 1. It also refuses to run while the service runs. Do not try to repair such a database: create a new one,
point `DATABASE_URL` at it and copy again.

## Go-live

**The old and the new version must never run at the same time.** Both start schedulers that push to live Shopify stores.

A push to `main` deploys and starts the new version at once, so the copy comes before the merge, from an image built
from this branch (`docker build`, then `docker save | ssh ... docker load`; call it `portal-copy`). `kit` below stands for

```
docker run --rm --env-file data/.env --network mongo --network db portal-copy node
```

Before the day:

1. Create the role and an empty database, and add `DATABASE_URL` to `data/.env`. The old version ignores it.
2. While the old version still runs, do a dry run (`kit scripts/mongo-migration/copy.js --dry-run`) and read the notes it
   prints. A rehearsal with a real copy goes into a database of its own.
3. Find out which MongoDB user the service signs in with and who else uses it (`mongosh`, on the user's database):
   `db.getUser('<user>')`. Write down its roles. If another app uses the same user, give that app its own user first;
   step 5 takes the right to write away from this one.

The move:

4. Nothing may be running. In the admin portal ("Catalogue Sync") no refresh and no import runs, and in `mongosh`, on the
   service's database, this must answer 0:

   ```
   db.shopify_sync_jobs.countDocuments({ status: 'running' })
   ```

   A run that is cut off can have created products in a store that no database knows. Then `docker compose stop`, and
   ask once more: if the answer is not 0 now, a run began in between. Start the old version again, let the next run of
   that store finish, and repeat this step.
5. Make the MongoDB user read-only, so the old version cannot start by mistake (a restart of the server, a rollback):
   at its start it closes interrupted runs, and it ends with `not authorized` when it may not, before any scheduler starts.

   ```
   db.updateUser('<user>', { roles: [{ role: 'read', db: '<database>' }] })
   ```

   Take a fresh backup now, with the service stopped (`mongodump --archive --gzip`), and prove that it can be restored:
   restore it into a throwaway MongoDB. Step 7 compares it.
6. Create a new, empty database for this copy, set `DATABASE_URL` to it, and run `kit scripts/mongo-migration/copy.js`.
   It must exit with 0.
7. Run each of these; every one must exit with 0:

   - `kit --max-old-space-size=4096 scripts/mongo-migration/compare.js`. The last line must say `0 different`. It prints
     each result as soon as it has it. Give it at least 2 GB of free memory; when it runs out, it says `FAILED` and
     nothing is proven.
   - the same with `-e MONGO_URI=<the restored backup>` for `docker run`. That proves the backup.
   - `kit scripts/mongo-migration/copy.js --dry-run`. "changed by the service", "created by it" and "deleted by it" must
     be 0 in every row.
8. Put `deploy/docker-compose.t4a.yaml` on the server (network `db` instead of `mongo`) and merge. The deploy starts the
   new version.
9. When all is well, remove `MONGO_URI` and `MONGO_DB_NAME` from `data/.env`. Keep the backup.

**Starting the service can write to live stores**: it imports due feeds and pushes them, catches up a missed catalogue
refresh, and uninstalls the app from stores whose install was never finished within an hour. `EXTERNAL_SCHEDULER=off` and
`PRODUCTS_DOWNLOAD_SCHEDULE=off` hold back the first two; the third has no switch.

## If the first deploy fails

`docker compose stop`, read the log, fix it and deploy again. The data stays in PostgreSQL, and what the new version
already did in stores is written down only there. Do not start the old version by reflex: it knows nothing of that and
would do it a second time. While the service is stopped, stores keep the stock and prices they have.

If the new version never got as far as `Server is running`, it has not touched a store. Its database may still be used by
the next attempt; copy again only when the old version has run in between, and then into a new database.

## Way back

Only when the new version cannot be fixed. Everything it wrote since is missing in MongoDB.

1. `docker compose stop`, and check that the container is gone or stopped.
2. Give the MongoDB user the roles from step 3 back.
3. **Before the old version starts**, delete the installs that were waiting to be claimed:

   ```
   db.shopify_connections.deleteMany({ status: 'pending' })
   ```

   One of them may have been claimed since. The old version still sees it as unfinished and older than an hour, and
   uninstalls the app from that store within minutes. A merchant who really was in the middle installs again.
4. Set `EXTERNAL_SCHEDULER=off` in `data/.env`, put the old compose file back and start the previous image
   (`APP_IMAGE=...:<old commit>`).
5. Refresh the catalogue in the admin portal ("Catalogue Sync") and wait until it is done, so that no store gets the old
   stock and prices.
6. Look for stores in error. A store whose token the new version renewed must reconnect: Shopify no longer accepts the
   token in MongoDB. Products the new version created in a store are not in the old product map; check the stores that
   got new ones (`shopify_product_map` in PostgreSQL, rows with a newer `createdAt` than the copy) before they sync.
7. Remove `EXTERNAL_SCHEDULER=off` and restart, which switches the feeds on again.

A later second move starts at step 4 of the go-live, with a new, empty database.
