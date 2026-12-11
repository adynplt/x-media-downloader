# X Media Downloader

A userscript that adds a download button to posts on [x.com](https://x.com). It saves photos, videos and GIFs in their original quality with one click.

<p align="center">
  <img src="docs/action-bar.png" width="598" alt="Download button at the end of a post's action bar, next to Bookmark and Share">
</p>

- **Download button in the action bar**, styled like X's own buttons (follows X's light/dark theme).
- **Per-photo button** downloads just that photo. Hover or focus to show it; on touchscreens it stays visible.
- **Original quality**: photos use `name=orig`. Videos and GIFs use the highest-bitrate MP4, preferring higher resolution when bitrates tie or are missing.
- **Only the post you're looking at**: media from a quoted post is never downloaded. If a post has no media of its own, it gets no button.
- **Works in replies too**: every reply that has its own photos, videos or GIFs gets its own button and downloads only that reply's media.
- **Configurable file names** with tokens and a live preview.
- **Local lookup first**: the script reads X's in-page data (Relay). It only requests public fallback data on click if media information is missing.

<p align="center">
  <img src="docs/photo-button.jpg" width="240" alt="Download button in the corner of a photo, shown on hover">
</p>

### Replies

In a thread, each reply with media gets its own button. Below, [@NASAHubble replies to its own post](https://x.com/NASAHubble/status/2130727748322607449) with a photo:

<p align="center">
  <img src="docs/reply.jpg" width="568" alt="A reply by @NASAHubble with a galaxy photo; the reply's own download button is highlighted at the right end of its action bar">
</p>

Clicking that reply's button with Tampermonkey requested only the reply's own photo, saved under the reply's ID, not the parent post's:

```text
twitter_media_harvest/2130727756824564091.jpg  <=  https://pbs.twimg.com/media/HZHdmdDWkAA0F2k?format=jpg&name=orig
```

The file was the original-quality JPEG, 2.0 MB.

## Install

1. Install [Tampermonkey](https://www.tampermonkey.net/) (Firefox, Chrome, Edge, Safari).
2. Open [`x-media-downloader.user.js`](https://raw.githubusercontent.com/adynplt/x-media-downloader/main/x-media-downloader.user.js). Tampermonkey shows an install page.
3. **Recommended:** Tampermonkey → Settings (Config mode: *Advanced*) → **Downloads BETA** → Download Mode: **Browser API**. Without it, subfolders in the file name are ignored, and every file is fetched in full before the browser shows the download (slow start for videos).

Tampermonkey checks this URL for updates automatically.

### Chrome / Edge

Chrome only lets extensions run userscripts after you allow it:

- Open `chrome://extensions` → Tampermonkey → **Details** → turn on **Allow User Scripts**.
- On older Chrome versions, turn on **Developer mode** at the top right of `chrome://extensions` instead.

The first time you download, Tampermonkey asks once for downloads permission. Click **Ok**, then **Allow** in Chrome's dialog.

## Settings

Tampermonkey menu → **Settings…**

<p align="center">
  <img src="docs/settings.png" width="481" alt="Settings panel: filename template field with live preview, clickable tokens, Default / Cancel / Save">
</p>

| Token | Value |
|---|---|
| `{handle}` | author's @handle |
| `{tweetId}` | post ID |
| `{tweetId64}` | post ID, Base64URL-encoded |
| `{index}` | media number in the post, starting at 0 |
| `{ext}` | `jpg`, `png`, `mp4`, … |
| `{kind}` | `image`, `video` or `gif` |
| `{date}` | post date in your local time zone, `YYYY-MM-DD` |
| `{time}` | post time in your local time zone, `HHMMSS` |

The default is `twitter_media_harvest/{tweetId}.{ext}`. Paths are relative to your Downloads folder, and `/` creates subfolders. Within a batch, repeated names get ` (1)`, ` (2)`, … in post order. Use `{tweetId}_{index}.{ext}` for consistent numbering even when downloading one photo at a time.

## How it works

| Source | When |
|---|---|
| X's Relay store: record `Tweet:<id>` → `media_entities2` → `video_info.variants` | everything rendered on the page |
| `cdn.syndication.twimg.com/tweet-result` | fallback for public posts |

The script uses the post's React ID (`tweet.permalink.restId`) or an unambiguous timestamp or permalink within that post. It skips nested quotes and does not use the page URL to identify replies. If the selected item is unavailable, the script reports an error instead of downloading the other items.

## Troubleshooting

Open the browser console on x.com and look for lines starting with `[XMD]`. On startup you should see `[XMD] X Media Downloader <version> loaded`. Amber means some files failed or were unavailable; red means none were downloaded. Hover the button for details.

X changes its frontend often. If buttons stop appearing, please [open an issue](https://github.com/adynplt/x-media-downloader/issues) with a link to the post and the `[XMD]` console lines.

## License

[MIT](LICENSE)
