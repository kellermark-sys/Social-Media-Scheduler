# Social Media Scheduler

A Buffer-style scheduler that runs on your own computer. It publishes to **Facebook Pages** and **Instagram** (Business/Creator) accounts and includes reporting. There is no limit on posts or channels, and everything is stored locally in `data/`.

## Set it up on your own computer

Everyone runs their own copy. Your posts, channels and keys stay on your computer and are never shared with whoever gave you the code. The app is made for Windows. It should also run on a Mac, but that hasn't been tested.

1. Install **Node.js 24** (the LTS version) from <https://nodejs.org>, and **Git** from <https://git-scm.com>. Accept the defaults.
2. Get the code. In PowerShell:

   ```powershell
   git clone https://github.com/kellermark-sys/Social-Media-Scheduler.git
   cd Social-Media-Scheduler
   npm install
   ```

3. Start it by double-clicking **`start.bat`**, or by running `npm start`. Then open <http://localhost:3123>.
4. Connect your Facebook Pages and Instagram accounts. Follow **Connect your accounts** below to create your **own** Meta app. Don't borrow someone else's App ID and Secret.

To get updates later, stop the app (Ctrl+C), then run `git pull` and `npm install`, and start it again. Updates never touch your posts or accounts.

The `CLAUDE.md` file holds instructions for Claude Code, including a newsletter workflow written for the original owner's businesses. If you use Claude Code with this app, replace that section with your own, or delete it.

## Run it

Double-click **`start.bat`**, or run:

```powershell
npm install
npm start
```

Then open <http://localhost:3123>.

> Posts only go out while the app is running. To have it start automatically when you log in to Windows, run `powershell -ExecutionPolicy Bypass -File .\install-startup.ps1` (add `-Remove` to undo). If the computer was off at a post's scheduled time, the post still goes out when the app starts, as long as it is less than 12 hours late (configurable). After that it's moved to **Failed** so you can reschedule it.

## Connect your accounts (one-time)

The full steps are on the **Settings** page. In short:

1. Your Instagram account must be Business or Creator and linked to a Facebook Page.
2. Create a Meta app at <https://developers.facebook.com/apps>: choose **Other**, then type **Business**. A "Consumer" app can't post to Pages, and the type can't be changed later.
3. Under **Use cases → Add use cases**, add **Manage everything on your Page** and **Manage messaging & content on Instagram** (the Instagram API with Facebook Login). Click **Customize** on each one and add the permissions:
   - Page: `pages_show_list`, `pages_read_engagement`, `pages_manage_posts`, `read_insights`, `business_management`
   - Instagram: `instagram_basic`, `instagram_content_publish`, `instagram_manage_insights`

   Without this, the login fails with "Invalid Scopes".
4. In **App settings → Basic**, put `localhost` in **App Domains**, then **Add platform → Website** with Site URL `https://localhost:3443/`. Without this, the login fails with "The domain of this URL isn't included in the app's domains".
5. In **Facebook Login → Settings**, add `https://localhost:3443/auth/meta/callback` to **Valid OAuth Redirect URIs**.
   - Facebook only accepts `https` redirect URLs. So the app also serves HTTPS on port 3443, using a certificate it creates for this computer the first time it starts.
   - Open <https://localhost:3443> once and accept the browser's "not private" warning (Advanced → Continue). To get rid of the warning for good, run `powershell -ExecutionPolicy Bypass -File .\install-cert.ps1`.
6. Paste the App ID and App Secret into **Settings**, then go to **Channels** and click **Log in with Facebook**.

The app can stay in Development mode because only you use it, so no App Review is needed. To try the app without connecting anything, use **Accounts → Add a test account**.

## Features

- **Businesses** group your channels. Each business has up to one Facebook Page and one Instagram account. When you connect Meta, each Page and its linked Instagram account become a business automatically. The sidebar, queue, calendar and reports can show one business or all of them.
- **Design kit** for each business: hashtag groups you insert with one click, a caption footer, brand voice notes, and a library of images and videos you can attach from the composer.
- **Compose** a post once and send it to several accounts. You get live per-network previews, character and hashtag limits, and up to 10 images or videos per post (Instagram carousels and Reels, Facebook photo albums and video).
- **Queue** with Buffer-style weekly time slots for each account. You can also pick an exact time, post now, or save drafts.
- **Calendar** month view. Click a day to schedule a post on it.
- **Failed** view shows the exact error from Meta and has one-click retry.
- **Reports**:
  - KPIs with change against the previous period
  - Reach and engagement over time
  - Follower growth
  - Breakdowns by channel and by post type
  - A best-time-to-post heatmap
  - Top posts
  - CSV export
- **Sync history** pulls in posts you published elsewhere, so reports are complete.
- **Light, Dark and System themes**: switch them under **Settings → Appearance**. System follows your Windows setting, and your choice is remembered.

## Security

- **Secrets are encrypted.** The Meta App Secret, Page access tokens and the HTTPS certificate password are encrypted (AES-256-GCM) in `data/`. The encryption key is locked to your Windows user account with Windows' built-in encryption (DPAPI). A copy of the `data/` folder is unreadable on another computer or under another Windows user. If you move the app to a new PC, reconnect your channels and re-enter the App Secret.
- **Other websites are blocked.** The app only answers requests addressed to `localhost`. It refuses changes (posting, deleting, saving) that come from any page other than its own, and other sites can't embed it in a hidden frame.
- **Nothing is reachable from your network.** The app listens only on this computer (`127.0.0.1`), and `data/` is never committed to git.

## Tests

```powershell
npm test
```

The tests use throwaway databases and a mocked Meta API, so they never touch your data or your real accounts.
