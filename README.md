# DinkusKit Pi

Meet Pi — your site assistant for any [EmDash](https://github.com/emdash-cms/emdash) CMS site (blogs, magazines, portfolios, docs, or stores). Ask about your content, draft copy, or explore visual designs. Nothing goes live without your approval.
Pi is experimental. You can use it without a store, Workspace or Canvas.

## Get Pi

In EmDash **Plugins**, an administrator can install **DinkusKit Pi**
(`dinkus-pi`) from the Registry. The [0.1.2 setup guide](https://dinkuskit.com/docs/developers/pi)
covers installation, a first headline and a local test with a simulated reply.

- **Review proposals** with the plugin alone. The shared queue works without a model.
- **Ask Pi for wording** after an administrator deploys a dedicated companion
  [Cloudflare Worker](https://github.com/dinkuskit/pi/blob/main/worker/README.md)
  with Wrangler (`npx wrangler secret put PI_WORKER_TOKEN && npx wrangler deploy` inside `worker/`),
  connects it on the **Pi Assistant** page, and you
  [connect your AI account](https://github.com/dinkuskit/pi/blob/main/docs/guide.md#connect-a-provider).
  The companion Worker runs separately on your Cloudflare account so it never affects your site's uptime or checkout. It stores provider credentials, and your provider may charge for requests.

Pin both `emdash` and `@emdash-cms/cloudflare` to **1.8.0** and keep the
[30-subrequest sandbox limit](https://github.com/dinkuskit/pi/blob/main/docs/guide.md#host-requirements).

## Try a headline

Open **Pi Assistant → Assistant & Live Steer**. Ordinary prompts and replies
stay private to your EmDash account on this site and Worker connection, while
proposals submitted for review are shared in the approval queue.

> Shorten “Learn to photograph autumn landscapes in one weekend” to five words.
> Keep the focus on beginners.

With a personal connection, choose **Send to Pi**. Check the reply before
using it. Sending a prompt leaves the page untouched.

## Change a Page title

In a saved Page’s editor sidebar, open **Change this… · Page title** and
choose **Use current title**. Review the title and instruction, then **Send**.
Compare the suggestion or **Discard** it. This panel cannot apply, save or
publish. Keep typing while EmDash autosaves. Your instruction stays in this
tab until Send; a reload loses it. If the title changes, choose **Use current
title** again, review it, then **Send**. If delivery is uncertain, check your
provider before you acknowledge the warning and send another request. See [access, data shared and the offline
walkthrough](https://github.com/dinkuskit/pi/blob/main/proof/spring/PROOF.md).

## Review and execution

[Approving a suggestion](https://github.com/dinkuskit/pi/blob/main/docs/guide.md#review-and-execution)
records a decision. Saving a draft and publishing are separate actions.

## How the provider list works

The Worker’s [provider catalog](https://github.com/dinkuskit/pi/blob/main/docs/guide.md#how-the-provider-list-works)
determines which connections appear. In **Providers → Personal connection**,
sign in on a site you trust, pick a model and choose **Use this model**.

## Reconnecting an experimental installation

[Follow the reconnection steps](https://github.com/dinkuskit/pi/blob/main/docs/guide.md#reconnecting-an-experimental-installation)
before switching an existing site. Downgrading in place can disconnect other users.

## Verification

A regular prompt gets one text reply. An administrator's prompt can also
[look things up](https://github.com/dinkuskit/pi/blob/main/docs/guide.md#let-pi-look-things-up) with the read-only tools the site allows. The separate [Pi Durable experiment](https://github.com/dinkuskit/pi/blob/main/worker/README.md#opt-in-durable-read-task-post-durableread-task)
can read a selected field through a trusted site integration.

Repository guides follow `main`. For an installed release, use its [matching tag](https://github.com/dinkuskit/pi/tags).

[Integration guide](https://github.com/dinkuskit/pi/blob/main/docs/guide.md) · [Try `@dinkuskit/pi` locally](https://github.com/dinkuskit/pi/blob/main/docs/guide.md#try-the-npm-package-locally) · [Run the checks](https://github.com/dinkuskit/pi/blob/main/docs/guide.md#verification) · [MIT license](LICENSE)
