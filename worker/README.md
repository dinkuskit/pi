# Companion Cloudflare Worker

Deploy one Worker per store with a private `PI_WORKER_TOKEN` secret.
The EmDash plugin uses the matching bearer for `POST /pi`. Keep the
SQLite object binding and enable the checked-in Node compatibility flag
for Pi’s bundled authentication code. No local CLI or terminal is needed.

[NativePi](src/native.ts) uses Pi’s `models.login`, `getAvailable`,
`completeSimple` and `logout`. Each connection has one active provider.
Device approvals wait up to five minutes in memory. Expiry, cancellation
or a restart may require starting again. Only the initiating admin sees
the device prompt. The Worker stores the resulting Pi credential in the
object’s SQLite-backed key-value store under the connection’s random
binding. The Worker token authorizes requests for this store, so keep
it private. An editor can consume the selected account’s quota.

The plugin receives a list of compatible methods and models, status,
temporary sign-in instructions and text replies. The Worker never returns
stored credentials. Pi refreshes credentials on demand. A completed
refresh cannot overwrite a newer grant or undo sign-out. Signing out
removes the local grant. Manage provider-side revocation at the provider.

## Upgrading an existing object

The old `/auth/store`, `/auth/status` and `/turn` handlers remain for
compatibility. They use separate SQLite tables and cannot create a Pi
grant. The original provider table gains a `written_at` column. Existing
rows start at zero and keep their data. Authenticated legacy writes need
a newer version once a row is versioned. A legacy turn marked `running`
only confirms storage. Update the Worker before the plugin and connect
your provider again using the new admin page.

Run the [full local checks](../README.md#verification) to exercise the
bundled Worker using simulated providers. No account is required.

## Planned execution

Use [Pi Durable](https://earendil.com/posts/pi-durable-on-cloudflare/) to run
the agent and connect to the store through its permissioned EmDash tools.
Keep proposal reviews in the [store admin](../README.md#review-and-execution).
A model response alone cannot authorize a change. A draft edit needs its own
permission check, revision check and confirmed save.
