# bloom-parse-server

This is the database backend for bloomlibrary.org, using the [parse-server](https://github.com/parse-community/parse-server) module.

Here is the full [Parse Server guide](http://docs.parseplatform.org/parse-server/guide/).

### Set Up For Local Development

1. Make sure you have Node 22 (or 24; see the engines field in package.json).

   `node --version`

1. Clone this repo and go into its directory, and install or update the dependencies (use npm, _not_ yarn):

   `npm install`

1. Install mongodb server (version 8.0.x, to match the live clusters)

1. Give mongodb a blank directory to work with (create it first if it doesn't exist), and run it:

   `path/to/mongod.exe --dbpath c:\temp\mongodata`

1. Start up this server:

   `npm start`

   Or, to debug, open bloom-parse-server in vscode, F5 (Debug: Launch via NPM). Note that this sets the masterKey to "123", via an environment variable.

1. Setup or update the schema:

   ```
   curl -X POST -H "X-Parse-Application-Id: myAppId" -H "X-Parse-Master-Key: 123" -d "{}" http://localhost:1337/parse/functions/setupTables
   ```

   You should get

   `{"result":"SetupTables ran to completion."}`

   and see the tables in the dashboard.

   But see notes on the `setupTables` function in `cloud/main.js` before running on a live database.

1. Run Parse Dashboard:

   Go to [http://localhost:1337/dashboard](http://localhost:1337/dashboard)

   You will be required to log in.

   For write access:

   - username = "master"
   - password = the master key ("123")

   For read-only access:

   - username = "readonly"
   - password = the read-only master key ("ro")

### Dashboard

See above for setting up the dashboard locally.

Public dashboards:

- Production: [https://parsedashboard.bloomlibrary.org](https://parsedashboard.bloomlibrary.org)
- Development: [https://dev-parsedashboard.bloomlibrary.org](https://dev-parsedashboard.bloomlibrary.org)

You will be required to log in.

For write access:

- username = "master"
- password = the master key

For read-only access:

- username = "readonly"
- password = the read-only master key

### Sample Queries

```
curl -X POST \
  -H "X-Parse-Application-Id: myAppId" \
  -H "Content-Type: application/json" \
  -d '{}' \
  http://localhost:1337/parse/functions/hello
```

### Deployment

Notes below on Azure Setup are relevant to deployment, but I wanted to separate out the exact steps a developer would go through to deploy changes.

Deployments are built by GitHub Actions (`.github/workflows/deploy.yml`): the workflow runs
`npm ci` + lint on a Windows runner, packages the app **with node_modules included**, and pushes
the prebuilt zip to the app service, which extracts it into `C:\home\site\wwwroot`. The app
service never runs npm, so there is no on-box install to fail or corrupt.

Requirements for the pipeline (one-time setup):

- Secrets holding each service's publish profile (portal → app service →
  "Download publish profile"): `AZURE_WEBAPP_PUBLISH_PROFILE_UNITTEST`,
  `AZURE_WEBAPP_PUBLISH_PROFILE_DEVELOP`, and `AZURE_WEBAPP_PUBLISH_PROFILE_PRODUCTION_STAGING`
  (that last one is the **staging slot's** profile, not the production app's).
- The App Service's Deployment Center must not be connected to the repository (portal → app
  service → Deployment Center → Disconnect). While it is connected, Kudu keeps a "deployment
  branch" setting that makes every zip deploy fail with `ChangeSetId(develop) does not match ...`,
  and it would double-deploy on each push besides.
- `WEBSITE_RUN_FROM_PACKAGE` must be absent or `0` on every service and on the production
  staging slot, so that the zip is extracted. With it set to `1`, the zip is mounted read-only
  instead, which the app is not set up for: it answers every request with an empty 500.
  - When the pipeline was set up in July 2026, this README said the opposite: set
    `WEBSITE_RUN_FROM_PACKAGE` = `1` on every service, with `PARSE_SERVER_LOGS_FOLDER` pointing
    parse-server's logs out of the read-only app folder. In December 2026, at the production
    cutover, we found that develop and unittest had only ever run with the zip extracted (develop
    has no such setting, unittest has `0`), and the staging slot answered empty 500s until the
    setting was removed.
  - We would still prefer to run from a package: no slow extract (extracting has failed outright
    on our small instances), an atomic cutover, and no leftover files in wwwroot (see
    "troubleshooting a failed deployment" below). We haven't got it working yet, and the cause
    of the 500s is not known.
- `iisnode.yml` (in the repo) pins the node.exe the app runs under; keep it in sync with the
  `WEBSITE_NODE_DEFAULT_VERSION` app setting when upgrading Node. Notes on this file:
  - It is deliberately minimal and comment-free: iisnode's parser is line-based (not real
    YAML), and Kudu's generated format — double quotes, backslashes — is the known-good shape.
    YAML linters flag the backslashes as invalid escapes; ignore them and don't "fix" the quoting.
  - `loggingEnabled: false`, so iisnode keeps no stdout/stderr log. parse-server's own logs, in
    `C:\home\site\wwwroot\logs`, are the useful ones.
- Before a service's first pipeline deploy, empty its `node_modules` (see "troubleshooting a
  failed deployment" below). The extract writes the new files over whatever is in wwwroot and does
  not delete the rest, so packages left by an earlier `npm install` on the box (the Deployment
  Center sync, or one run in the Kudu console) stay. Node loads a leftover nested package in
  preference to the new top-level one.

A one-off deploy of any single service can be run from the GitHub Actions tab
("build-and-deploy" → Run workflow → pick the target).

#### develop branch

Changes pushed to the `develop` branch are deployed automatically by the workflow to
**bloom-parse-server-develop** (no staging slot; it goes live when the deploy job finishes).

**bloom-parse-server-unittest** deploys only when triggered manually (GitHub Actions tab →
"build-and-deploy" → Run workflow → target `unittest`). The two services share slow hardware,
so they deliberately do not deploy together — and unittest updates should be a conscious choice.

To monitor: the workflow run in the GitHub Actions tab. Downtime during a deploy is the
extract + restart window, during which the dashboard and the library part of the website are
down or stale.

#### troubleshooting a failed deployment

Symptom: the deploy job succeeds, but `/parse/health` answers 500 with an empty body for more
than a few minutes, and nothing new appears in `C:\home\site\wwwroot\logs`. With "Detailed error
messages" turned on (App Service logs), `C:\home\LogFiles\DetailedErrors` shows
`HTTP Error 500.1002`, module iisnode, error code `0x00000002`. That means node.exe started but the
app exited before it began listening, so iisnode found no named pipe to connect to.

To see why the app exits, run it by hand in the Kudu console
(`https://<app-service>.scm.azurewebsites.net` → Debug console → CMD). The console has the
service's app settings, so a successful start connects to that service's database:

```
cd C:\home\site\wwwroot
"C:\Program Files (x86)\nodejs\22.22.2\node.exe" index.js
```

(use the node.exe path from `iisnode.yml`). A healthy start prints
`bloom-parse-server running on port 1337.`

If the error comes from a package under `node_modules` — for example `pathRegexp is not a
function` from `node_modules\parse-dashboard\node_modules\express`, or `Cannot find module` for a
package whose folder exists — wwwroot holds packages that the deployed zip did not bring. Recover:

1. In the Kudu console: `cd C:\home\site\wwwroot` then `move node_modules node_modules.old`
   (renaming is instant; deleting takes ages on these instances).
2. Re-run the deploy job for that service from the GitHub Actions tab.
3. Verify the site works, then delete `node_modules.old` whenever convenient.

#### master branch

Production uses a staging slot with a manual swap. Once changes have been merged to the
`master` branch, the workflow deploys them to the staging slot; then:

1. Go to the Azure portal (portal.azure.com). Access must be granted by LTOps.
2. Wait for the "build-and-deploy" workflow run on `master` to finish (GitHub Actions tab).
3. Check the staging slot at https://bloom-parse-server-production-staging.azurewebsites.net:
   `/parse/health` answers `{"status":"ok"}`, and the dashboard and a sign-in work.
4. Open the bloom-parse-server-production app service and click Swap.
5. Review settings changes to make sure no app service settings are getting changed accidentally.
   Settings that are not marked as deployment-slot settings (such as
   `WEBSITE_NODE_DEFAULT_VERSION`) travel with the code, so the preview lists each such setting
   whose value differs between the slots.
6. Click Swap.
7. The swap takes a couple of minutes; the site stays up (that is the point of the slot).
   Afterwards the staging slot holds the previous production code, and a swap back restores it.

#### modifying the schema

Once the changes have been deployed, you can run the setupTables function in main.js to modify the schema. See notes there.

### Azure Setup

We are running three different services:

- bloom-parse-server-unittest
- bloom-parse-server-develop
- bloom-parse-server-production

Each is backed by a single mongodb at mongodb.com. This is how they were made:

1. Create the mongodb on mongodb.com, making sure to select Azure and the same data center. Failing to do this increases response times.
2. In Azure, create a new "Web App" App Service
3. In Azure:App Service:Application Settings:App Settings, create these settings:

   - DATABASE_URI

     - mongodb+srv://account:password@something.mongodb.net/database?retryWrites=true&w=majority

   - APP_ID

     - you make this up.

   - MASTER_KEY

     - you make this up

   - SERVER_URL

     - https://[azure app service name].azurewebsites.net/parse

       - Note: Don't leave off that /parse in the SERVER_URL!

   - MAILGUN_API_KEY

     - mailgun.com "Sending API key" with description "parse-server"

   - EMAIL_BOOK_EVENT_RECIPIENT

     - the email address to receive new book notifications

   - EMAIL_REPORT_BOOK_RECIPIENT

     - the email address to receive book concern reports from bloomlibrary.org users

   - publicServerURL

     - probably obsolete now that we don't use the built-in email feature; currently the same as SERVER_URL

   - PARSE_SERVER_MASTER_KEY_IPS

     - "0.0.0.0/0,::/0" to allow master-key use from anywhere.
     - Note: it must be `::/0`, not `::0`; parse-server does not recognize `::0` as allow-all
       (see UPGRADE-PLAN.md 5.1 — this once broke master-key access entirely).

   - WEBSITE_NODE_DEFAULT_VERSION

     - the Node version the app service runs (22.22.2 as of July 2026).
     - Not marked as a deployment-slot setting, so it travels with a slot swap.

4. Deployments come from the GitHub Actions workflow (see the Deployment section above): download
   the service's publish profile, add it as the corresponding repository secret, and add the
   service to `.github/workflows/deploy.yml`. Do NOT connect the App Service's Deployment Center
   to the repository — that legacy path builds on the app service itself and conflicts with the
   workflow. For production only, the workflow targets a staging slot
   (bloom-parse-server-production-staging), which is then swapped with the live one; unittest and
   develop deploy directly with no slot.

5. We never touch the schema using the Parse Dashboard or letting queries automagically add classes or fields.
   Instead, we set up the schema using a Cloud Code function `setupTables`.
   If you haven't set up the database already, follow instructions shown above under "Setup or update the mongodb Schema".
   Use Azure:App Service:Log stream to monitor progress.
   Note: During one setup, I found this can be flaky, perhaps because I jumped the gun.
   So instead I did the curl post for `functions/testDB`, which worked.
   Then I tried `functions/setupTables` again, and this time it worked.

6. TODO: Backup, Logging setup.
