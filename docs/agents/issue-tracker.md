# Issue Tracker: GitHub Issues (`youshuyuki/kokoro`)

This project tracks specs and vertical-slice implementation tickets in **GitHub Issues** on `youshuyuki/kokoro`, accessed via the GitHub CLI (`gh`).

## Triage Labels

- `ready-for-agent`: Spec or ticket is clearly specified and ready to be picked up and implemented.
- `in-progress`: Currently being worked on.
- `needs-human`: Waiting on an Owner decision, manual action, or review.

## Operations

### View an issue and its comments

```bash
gh issue view <number> --repo youshuyuki/kokoro --comments
```

### List open issues by label

```bash
gh issue list --repo youshuyuki/kokoro --label ready-for-agent
```

### Create an issue

```bash
gh issue create --repo youshuyuki/kokoro --title "<title>" --body-file <path> --label ready-for-agent
```

### Link a ticket as a sub-issue of a parent spec issue

Get the child issue's numeric database `id` (not `number`):

```bash
gh api /repos/youshuyuki/kokoro/issues/<child_number> --jq .id
```

Attach it to the parent issue:

```bash
gh api -X POST /repos/youshuyuki/kokoro/issues/<parent_number>/sub_issues -F sub_issue_id=<child_id>
```

List sub-issues of a parent issue:

```bash
gh api /repos/youshuyuki/kokoro/issues/<parent_number>/sub_issues --jq '.[] | {number, title, state}'
```

### Manage blocking dependencies (native GitHub issue dependencies)

Mark `<blocked_number>` as blocked by `<blocker_number>` (using the blocker's numeric database `id`):

```bash
gh api -X POST /repos/youshuyuki/kokoro/issues/<blocked_number>/dependencies/blocked_by -F issue_id=<blocker_id>
```

List issues blocking `<number>`:

```bash
gh api /repos/youshuyuki/kokoro/issues/<number>/dependencies/blocked_by --jq '.[] | {number, title, state}'
```
