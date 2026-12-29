# DinkusKit Pi

Ask for a better headline or review a proposed edit inside [EmDash](https://github.com/emdash-cms/emdash).
You can use Pi on a site without a store, Workspace or Canvas.

## Try a headline

With a model connected, open **Pi Assistant** and try this request.

> Shorten “Learn to photograph autumn landscapes in one weekend” to five words.
> Keep the focus on beginners.

Check the suggestion before adding it to your page. Sending a prompt leaves
the page untouched. Other editors can see the shared task, including your
prompt and the reply. Keep sensitive details out of it.

[Walk through the example](https://dinkuskit.com/docs/developers/pi)

## Review and execution

The experimental `@dinkuskit/pi` plugin’s review queue works on its own.
[Approving a suggestion](https://github.com/dinkuskit/pi/blob/main/docs/guide.md#review-and-execution) records a
decision. Saving a draft and publishing are separate actions.

## How the provider list works

To ask a model, connect a [companion Worker](https://github.com/dinkuskit/pi/blob/main/worker/README.md). Its
[provider catalog](https://github.com/dinkuskit/pi/blob/main/docs/guide.md#how-the-provider-list-works) determines
which connections appear. In **Providers → Personal connection**, sign in,
pick a model and choose **Use this model**. Use a site you trust. The Worker
stores provider credentials and your provider’s billing terms apply.

Pin both `emdash` and `@emdash-cms/cloudflare` to **1.8.0** and keep the
30-subrequest sandbox limit. See [host requirements](https://github.com/dinkuskit/pi/blob/main/docs/guide.md#host-requirements)
and [provider setup](https://github.com/dinkuskit/pi/blob/main/docs/guide.md#connect-a-provider).

## Reconnecting an experimental installation

[Follow the reconnection steps](https://github.com/dinkuskit/pi/blob/main/docs/guide.md#reconnecting-an-experimental-installation)
before switching an existing site. Downgrading in place can disconnect other users.

## Verification

A regular prompt gets one text reply. The separate [Pi Durable experiment](https://github.com/dinkuskit/pi/blob/main/worker/README.md#opt-in-durable-read-task-post-durableread-task)
can read a selected field through a trusted site integration. Persistent chat
sessions remain planned.

[Integration guide](https://github.com/dinkuskit/pi/blob/main/docs/guide.md) · [Run the checks](https://github.com/dinkuskit/pi/blob/main/docs/guide.md#verification) · [MIT license](LICENSE)
