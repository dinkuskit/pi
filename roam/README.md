# Optional Pi Roam client

This directory is reserved for a [Pi Roam plugin](https://docs.earendil.com/pi/latest/roam)
that can open a merchant's existing work. There is no installable Roam plugin yet.
The store admin must work on its own, including in a phone browser.

## First connection

Start with a link to an existing proposal in the store admin. The store must
first support reopening that proposal by a stable identifier. Sign in at the
store, check current permissions and load the latest record there. A link
identifies a proposal and grants no access. Keep credentials, proposal text
and approval decisions out of the URL.

If an embedded view follows, give it a separate build and dependencies here.
Use the store's permissioned interface. Keep the proposal and its review in
the store. Roam must never write directly to plugin storage, start a second
agent for the same request or depend on a merchant sharing a terminal.

## Acceptance example

1. Start a homepage proposal from the phone and close the browser.
2. Open it from Roam on the laptop. Confirm the store, entry and proposal ID
   match the original. Signing into another store must reveal nothing.
3. Record a decision in EmDash. Reopen the link and show the existing result
   without resubmitting the request. A review decision cannot publish a page.
4. Disconnect Roam. A merchant can still inspect the decision in EmDash.
