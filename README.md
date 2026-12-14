# NMP Knowledge Base content

Content for **kb.networkmarketerpro.com** (AI Studio project "NMP Knowledge Base" in the (SaaS) Network Marketer Pro account).
It is a word-for-word copy of the [LeadConnector Help Center](https://help.leadconnectorhq.com/support/solutions), refreshed weekly by Grace (NMP's support agent) so it's never more than a week out of date.

The site reads these files at runtime from `https://raw.githubusercontent.com/eriksande/nmp-kb-content/main/data/`, so updating them updates the live site. No AI Studio republish is needed.

- `data/index.json`: categories, folders, subfolders and article titles, in the source's order
- `data/articles/<id>.json`: one article (cleaned HTML; images and videos stay on HighLevel's servers)
- `data/search.json`: search index
- `data/changes.json`: new / edited / removed articles from the last 90 days
- `last-sync.txt`: what the last run changed

Run: `npm ci && node scripts/sync.mjs` (add `--dry-run` to preview, `--full` to re-download everything). The procedure lives in the nmp-brain repo, skill `kb-mirror-sync`.
