# Social Media Scheduler

A local, Buffer-style scheduler for Facebook Pages and Instagram. The owner uses it to plan and publish posts for their businesses. It runs on this PC at **http://localhost:3123** (`npm start`). Data lives in `data/`, which is never committed.

## Creating posts for the owner

When asked to write, plan or schedule posts (for example "write next month's posts"), add them through the running app's HTTP API. **Never write to `data/app.db` directly**: the API applies the business, channel label and validation rules.

### Ground rules

- **Save new posts as drafts** (`mode: "draft"`) unless the owner explicitly asks you to schedule them. Scheduled posts go public automatically. Drafts wait on the **Drafts** page for the owner to review, then **Add to queue** or **Edit** to set a time.
- **Write in each business's voice.** Before writing, read the business's design kit (below) and follow its voice notes. Use its hashtag groups, and add its caption footer when it has one.
- **Don't repeat recent content.** Check that business's recent Sent posts and existing drafts first, and vary the topics.
- **Never post to a personal channel**, meaning one with `personal: true` in `GET /api/accounts`. The API refuses them anyway.
- **Tell the owner what you added:** how many drafts per channel, the planned dates, and anything that still needs them (for example Instagram drafts that need an image).
- If the app isn't reachable, ask the owner to start it (`npm start` in this folder). Don't start a second copy.

### Calling the API

Use Node (v24, with built-in `fetch`) scripts written to a temp or scratch folder, not into this project. Requests made without a browser `Origin` header are allowed from this PC. Send JSON with `Content-Type: application/json`. Errors come back as `{ "error": "..." }` with status 400 or 404.

```js
const api = async (method, path, body) => {
  const r = await fetch('http://localhost:3123' + path, {
    method, ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  const data = await r.json();
  if (!r.ok) throw new Error(`${method} ${path}: ${data.error}`);
  return data;
};
```

### Find the channels and businesses

- `GET /api/accounts` lists the channels: `{ id, platform: "facebook" | "instagram" | "test", name, username, label, business_id, active, personal }`. Use only channels where `personal` is false and `active` is true.
- `GET /api/businesses` lists the businesses, and `GET /api/businesses/:id` returns one: `{ id, name, voice, footer, hashtag_groups: [{ name, tags: "#a #b" }], channel_ids, assets: [{ id, file, type, name }] }`.
  - **voice:** free-text brand voice notes. Follow them.
  - **footer:** text to end captions with, when it isn't empty.
  - **assets:** the business's image and video library. An asset's `file` can be attached to a post directly.

### See what already exists

`GET /api/posts?status=<list>&business=<id>&account=<id>&from=<ISO>&to=<ISO>&limit=<n>` lists posts. Statuses are `draft`, `scheduled`, `published` and `failed`, comma-separated. Each post has `id, account_id, business_id, platform, channel_label, text, media, status, scheduled_at, published_at` and, for published posts, metrics (`reach, impressions, likes, comments, shares, engagements`). Look at the best-performing published posts for ideas.

### Create a post

`POST /api/posts` creates one post per channel in `account_ids`:

```json
{
  "account_ids": [1, 3],
  "text": "Caption text…",
  "link": "https://optional.example",
  "media": [{ "file": "<uploaded or asset file name>", "type": "image" }],
  "mode": "draft",
  "scheduled_at": "2026-12-14T18:00:00.000Z"
}
```

- **mode:**
  - `draft`: saved for review, and the default for this workflow. `scheduled_at` is optional. When set, it's the planned date, and the draft is listed under that date on the Drafts page.
  - `schedule`: goes out at `scheduled_at`, which must be in the future.
  - `queue`: goes out in the channel's next free time slot.
  - `now`: publishes immediately. Never use it unless the owner asks for that exact post to go out now.
- **Times** are ISO 8601 in UTC. The owner is in **America/New_York**, so convert local times. For example, 1:00 PM EST is `18:00Z`.
- **One caption, several channels.** Posting the same caption to a business's Facebook and Instagram is fine. To use different captions per network, make separate calls.
- **The response** is an array of the created posts.

To change a post, use `PUT /api/posts/:id` with any of `text, link, media, account_id, mode, scheduled_at`. To delete one, use `DELETE /api/posts/:id`.

### Images and video

- **Instagram needs at least one image or video per post.** Drafts are saved without one, but they can't be scheduled until one is added. Either attach an asset from the business's library or upload a file.
- **Upload** with `POST /api/media` as `multipart/form-data`, using field name `files` (up to 10 files, images or video). It returns `[{ file, type, name, size }]`. Pass `{ file, type }` into `media`.
  ```js
  const fd = new FormData();
  fd.append('files', new Blob([fs.readFileSync(p)], { type: 'image/png' }), 'post.png');
  const [m] = await (await fetch('http://localhost:3123/api/media', { method: 'POST', body: fd })).json();
  ```
- **Viewing:** uploaded files are served at `/uploads/<file>`.
- **Limits:**
  - Instagram: up to 10 media items (a carousel), 2,200 characters and 30 hashtags.
  - Facebook: several images, or a single video. Multi-item Facebook posts can't include video.

### Posting schedule

`GET /api/accounts/:id/slots` returns a channel's weekly queue slots, `[{ weekday: 0-6 (Sun=0), time: "HH:MM" }]` in local time. Use these slots when choosing planned dates for drafts, so the owner's queue stays consistent.

## Newsletter → social posts (Intelligent Aging)

The owner's newsletter **Intelligent Aging** is on beehiiv (publication `pub_dca0a640-ce49-4531-be3c-0348cb6d3628`, https://intelligent-aging.beehiiv.com). Issues send **Thursdays at 1:00 PM Eastern**. When asked to "make posts for my scheduled newsletters" (or similar), use the beehiiv connector to read the issues and create social drafts for the **Intelligent Aging** business: its Facebook Page and its Instagram account (`@intelligentagingnewsletter`). If the beehiiv tools aren't available in the session, say so. Don't guess at issue content.

### Steps

1. **List the issues.** `list_posts` with `status: "scheduled"` gives the upcoming issues. Read each with `get_post` (title, subtitle, `url`, `thumbnail_url`, `scheduled_at`) and `get_post_content` (`format: "text"`).
2. **Skip issues that already have posts.** Search the business's drafts, scheduled and published posts for the issue's URL slug (`/p/<slug>`) or its topic. When posts already exist, don't write new ones. Give the existing drafts planned dates on the rhythm below (question or teaser on Tuesday, the post with the issue link on Thursday, a tip on Monday), write only the missing slots, and make sure the Thursday post contains the issue URL. Tell the owner what you dated and what you wrote.
3. **Write three posts per issue.** Each post is a Facebook draft plus an Instagram draft with the same body (two `POST /api/posts` calls, because the endings differ; see Voice):

   | Post | Planned time (Eastern) | What it does |
   |---|---|---|
   | **Teaser** | **Tuesday** before the issue, 12:30 PM | Hooks people on the topic or asks a question about it. Ends with "This Thursday's free issue covers it. Subscribe: https://intelligent-aging.beehiiv.com". Don't link the issue itself, because it isn't public yet. |
   | **Out now** | **Thursday** of the issue, **1:00 PM**, the same time the issue sends | Leads with the issue's "Try this in 2 minutes" prompt or its best tip. **It must always contain the issue's URL.** |
   | **Follow-up tip** | **Monday** after the issue, 12:30 PM | Gives one different practical tip from the issue, written to stand alone, then says "More in last week's issue:" plus the issue URL. |

4. **Image:** attach the issue's `thumbnail_url` to every post. Download it, then upload it with `POST /api/media`. Instagram can't take a post without one. If an issue has no thumbnail, save the drafts anyway and tell the owner which ones need an image.
5. **Save everything as drafts**, with `scheduled_at` set to the planned time (converted to UTC). The owner reviews them and schedules them.

### Voice (match the existing Intelligent Aging posts)

- Plain, warm, practical English for adults 50+. Short paragraphs. No jargon, no hype, no emoji walls.
- Lead with a relatable situation or a question, then one concrete thing to try, usually an exact prompt in quotes for ChatGPT or Claude.
- Captions run about 60–150 words.
- **Facebook:** links go in the text, with no hashtags.
- **Instagram:** use the same body, then end with three relevant hashtags (for example `#AITips #Over50 #MealPlanning`).
  - Teaser and tip posts say "Link in bio." instead of a URL.
  - **Thursday posts always include the full issue URL**, by the owner's rule, before the hashtags.
- Keep the issue's safety notes. For health or money topics, end with "Not medical advice. Talk with your doctor or a licensed professional." or the equivalent the issue uses.
- Never invent facts, features or reader stories that aren't in the issue.

## Working on the code

- **Stack:** Node 24 (ESM), Express 5, built-in `node:sqlite`, and a plain HTML/JS front end in `public/`.
- **Layout:**
  - `src/app.js`: routes and the local-only guard.
  - `src/engine.js`: publishing, metrics and history sync.
  - `src/meta.js`: the Graph API client.
  - `src/businesses.js`, `src/reports.js`, `src/importer.js`, `src/queue.js`: the other features.
  - `src/secrets.js`: encryption at rest, with a DPAPI-locked key.
  - `src/tls.js`: the localhost HTTPS certificate for the Facebook login callback.
- **Tests:** run `npm test`. The tests use throwaway databases and a mocked Meta API, so they never touch `data/` or real accounts.
- **Restart** the app (Ctrl+C, then `npm start`) after changing `src/`. Changes in `public/` only need a browser refresh.
