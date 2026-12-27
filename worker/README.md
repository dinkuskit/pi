# Companion Cloudflare Worker

Deploy one Worker per store with a private `PI_WORKER_TOKEN` secret.
The EmDash plugin uses the matching bearer for `POST /pi`. Keep the
SQLite object binding and enable the checked-in Node compatibility flag
for Pi’s bundled authentication code. No local CLI or terminal is needed.

[NativePi](src/native.ts) registers Pi’s built-in providers and delegates
login, model discovery, refresh, text generation and logout to `pi-ai`.
After a Pi upgrade, run the bundled tests to check the new catalog and
any changes to Pi’s interactive prompts. See the
[provider guide](../README.md#how-the-provider-list-works).

Wrangler runs [prepare-pi.mjs](src/prepare-pi.mjs) to stage the pinned
package under .wrangler and use it for the three runtime imports. Until
[Pi #12912](https://github.com/earendil-works/pi/issues/12912) is fixed,
the build corrects the two Codex payload decoders in that copy. A Pi version
change stops the build for review. Once Pi handles Base64url on both paths,
remove the build command, aliases and script together. Keep the bundled
login and model request test.

EmDash starts a 25-second deadline at route entry. Provider discovery and
generation share the remaining time, leaving a margin in the default
30-second route for saving replies. Expiry before sending is safe to retry.
If a stream stops after sending, check for a partial reply before retrying.

The plugin derives the editor ID and administrator role from the EmDash
route. Keep the Worker bearer private. It authorizes these assertions for
the whole store. Anyone who controls the Worker or the bearer is trusted.
Use stable EmDash IDs and sign out before retiring an account.

The Durable Object keeps one personal grant per store binding and editor
in SQLite-backed storage. Administrators can also configure one store API
key. Store access excludes OAuth and known plan or seat key methods.
Check Pi’s subscription documentation when upgrading, since Pi 1.11
marks subscription OAuth but lacks this field for API keys. The
administrator must verify ownership and sharing rights for the supplied
key. Each editor chooses which
connection and model to use. The shared workspace still displays prompts
and replies. Older site-wide grants remain separate and require a new
sign-in. The plugin stores selections, not provider credentials.

Device and copy-code approvals wait up to five minutes in memory. Only the
initiating editor sees the prompt. Pi handles the exchange. Each answer
must match the pending attempt and prompt and can be used only once.
Expiry, cancellation or restart may require starting
again. A late refresh cannot replace a newer grant or undo sign-out.
Signing out removes the local grant. Manage provider-side revocation at
the provider.

For Azure, set `AZURE_OPENAI_RESOURCE_NAME` on the companion and confirm
that the selected model has a corresponding deployment. Pi’s Bedrock
adapter rejects custom fetch. The Worker keeps its grant checks in
place and leaves Bedrock unavailable for chat.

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
