# dumpspace-uploader

Lets UEDumper upload a dump to [Dumpspace](https://dumpspace.spuckwaffel.com) without the uploader needing a GitHub account.

UEDumper gzips the files and sends them to a Cloudflare Worker, which keeps them in Workers KV. The gzip is only there to get them under Cloudflare's upload limit. A GitHub Action in this repo then unpacks them, pushes the plain files (the `.json` files, `image.jpg` and any extras) to the bot's fork of dumpspace and opens a pull request. From there it's the normal Dumpspace checks, which make the `.json.gz` copies like they always do. The Action keeps an eye on the pull request and reports back whether it was merged, so UEDumper can show the result.

## The API

Everything lives at `https://dumpspace-uploader.voidie-dumpspace.workers.dev`.

**1. Start an upload**

```
POST /uploads
{
  "game": "One Armed Robber",
  "engine": "Unreal-Engine-4",
  "platform": "Steam",
  "uploader": "voidie",
  "files": [
    { "name": "ClassesInfo.json", "size": 1234567 },
    ...
  ]
}
```

`size` is the gzipped size. Spaces in the game name become dashes, like every other game folder. You get back an `id`, an upload URL for every file and a `submit` URL.

Files: whatever the engine needs (`ClassesInfo.json`, `EnumsInfo.json`, `OffsetsInfo.json`, `StructsInfo.json`, plus `FunctionsInfo.json` if you have it), `image.jpg` for a new game, and optionally `UEDumper.toml` and `UEDumper.lua`. Each file can be up to 25 MB gzipped (KV's limit, the biggest dump on Dumpspace is under 5 MB), 90 MB for the whole upload, and 95 MB once unpacked.

**2. Upload each file**

`PUT` the gzipped bytes to its URL, with a `Content-Length` that matches the size you listed.

**3. Submit**

`POST` to the `submit` URL once all files are up.

**4. Check on it**

`GET /uploads/<id>` returns the status and a message to show:

| Status | Means |
|---|---|
| `waiting-for-files` | Not submitted yet |
| `queued`, `processing` | The Action is on it |
| `opened` | The pull request is open (`pullRequest` has the link) |
| `merged` | It's on Dumpspace |
| `rejected` | The Dumpspace checks turned it down, `message` says why |
| `failed` | Something went wrong before the pull request was opened |

Starting and submitting uploads is limited to 3 per minute per IP, everything else to 60. The Action deletes the files from KV as soon as it's done with them, whether the pull request got opened or not. Anything left over (uploads that never got submitted, plus the small status records) expires after a day.

KV can take up to a minute to show a new upload in other parts of the world, so the Action retries for a bit if the files aren't there yet, and the status UEDumper sees can lag by up to a minute.

## Setting it up

**The bot account.** Make a GitHub account for the bot, fork `Spuckwaffel/dumpspace` with it, and push this repo to it as `dumpspace-uploader`. Then make a classic personal access token on the bot account with the `repo` and `workflow` scopes. Fine-grained tokens can't open pull requests on a repo the bot doesn't own, and `workflow` is needed to sync the fork when upstream changes a workflow file.

**This repo's settings** (Settings → Secrets and variables → Actions):

- secret `BOT_TOKEN`: the token from above
- secret `ACTION_SECRET`: a long random string, the same one the Worker gets
- variable `UPLOADER_URL`: the Worker's URL

**The Worker.** Create a KV namespace, put its id and `<bot>/dumpspace-uploader` (as `UPLOADER_REPOSITORY`) in `wrangler.jsonc`, then:

```sh
bunx wrangler deploy
bunx wrangler secret put GITHUB_TOKEN    # the bot token
bunx wrangler secret put ACTION_SECRET   # the same random string
```

**Dumpspace.** `Spuckwaffel/dumpspace`'s Game Check workflow sets `UPLOAD_BOT: DumpspaceWorker`. That's how the checks know to credit the name from the pull request instead of the bot, so change it there if the bot account ever changes.
