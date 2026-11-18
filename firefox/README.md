# Bookmark Git Sync

A Firefox extension (Manifest V3) that watches your bookmarks and commits every change to a GitHub repository.

## What gets committed

- `bookmarks.json`: the full bookmark tree (titles, URLs, date added).
- `bookmarks.md`: the same tree as a readable Markdown outline, which gives clean diffs on GitHub.

Each commit message says what changed, for example:

```
Update bookmarks: 2 added, 1 changed

- Added "Rust Book" <https://doc.rust-lang.org/book/> in Bookmarks Toolbar / Learning
- Added folder "Recipes" in Other Bookmarks
- Moved "HN" <https://news.ycombinator.com/> from Bookmarks Toolbar to Bookmarks Toolbar / News
```

Changes made close together are grouped into one commit. The default wait is 1 minute, and you can change it.

## Rolling back

Open the settings page (click the toolbar icon). The **History** section lists every committed version.

- **Undo this change** (on the newest entry) puts your bookmarks back the way they were just before the last change.
- **Restore this version** (on any older entry) puts your bookmarks back exactly as they were at that point. Any changes made after that point are undone too.

Before anything is changed, a confirmation shows what will happen (e.g. "add 3, remove 1, move 2 item(s)"). The rollback then works like this:

1. Your current bookmarks are committed first, so nothing is lost.
2. Your bookmarks are edited in place. Bookmarks are matched by URL and folders by name, so unchanged bookmarks are kept as they are, including their "date added." Only the actual differences are added, removed, moved or renamed.
3. The rollback is committed as `Roll back bookmarks to <commit> (...)`, with the list of changes. To reverse a rollback, click **Undo this change** on it.

Managed bookmark folders (set by an administrator) are never touched.

## Setup

1. Create a GitHub repository (it can be private and empty).
2. Create a **fine-grained personal access token** at https://github.com/settings/personal-access-tokens:
   - Repository access: only that repository
   - Permissions → Contents: **Read and write**
3. In Firefox, open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on…**, and select `manifest.json` in this folder. (Temporary add-ons are removed when Firefox restarts. To install permanently, sign it on addons.mozilla.org, or use Firefox Developer Edition/Nightly with `xpinstall.signatures.required` set to `false`.)
4. Click the extension's toolbar icon to open the settings. Enter the token, owner, repository and branch, then click **Test connection** and **Commit now** to make the first snapshot. If Firefox asks for permission to access `api.github.com`, allow it.

## Notes

- The token is kept in `browser.storage.local`, which means only on this device. It is never synced.
- If you run the extension on several computers, give each one its own **Folder in repo** (e.g. `laptop`, `desktop`) so their snapshots don't overwrite each other.
- If a commit fails (for example, you're offline), the extension shows a red `!` badge and retries every 5 minutes. Edits made in the meantime go into the next commit, so nothing is lost.
- Volatile fields such as `dateGroupModified` are left out, so they don't create commits on their own.
- Bookmark separators are recorded (`"type": "separator"` in `bookmarks.json`) and restored.
- Snapshots use the same format as the Chrome version: the Firefox toolbar, Other Bookmarks and Mobile folders are tagged like their Chrome counterparts, so a snapshot made in one browser can be restored in the other. The Bookmarks Menu has no Chrome counterpart.
- Firefox has no bookmark import events, so a large import may be split over more than one commit if it takes longer than the wait time.
- Browser extensions can't run the `git` command directly. That's why this extension uses the GitHub API. To use a local repository or another Git host, you would need a small native-messaging helper program.
