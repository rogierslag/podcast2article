# Service flows

Podcast2Article turns public recordings into articles through a persisted job queue.
These diagrams describe the current implementation, including the paths that stop processing or restrict access.
They render in GitHub's Markdown viewer.
For user outcomes, see [user journeys](USER-JOURNEYS.md); for configuration and recovery procedures, see the [README](../README.md) and [operations guide](OPERATIONS.md).

## Submit and process a recording

The owner submits a source URL, article language, and article length.
A job is saved before it enters the queue, so an accepted request survives a restart.
The browser polls job and library endpoints while processing continues.
Duplicate detection matches source, language, and length within the account and ignores failed or deleted jobs.

```mermaid
flowchart TD
    Submit["POST /api/jobs"] --> Auth{"Owner session valid<br/>or auth disabled?"}
    Auth -->|No| Unauthorized["401: sign in"]
    Auth -->|Yes| Validate{"Valid request<br/>and API key available?"}
    Validate -->|Invalid input| Invalid["400: correct input"]
    Validate -->|Missing API key| Unavailable["503: processing unavailable"]
    Validate -->|Yes| Duplicate{"Matching job exists?"}
    Duplicate -->|Yes| Existing["409: return existing job ID"]
    Duplicate -->|No| Budget{"Account budget available?"}
    Budget -->|No| Limited["429: processing limit reached"]
    Budget -->|Yes| Persist["Persist queued job<br/>202: accepted"]
    Persist --> Resolve["Resolve metadata<br/>3 lookup slots"]
    Resolve --> Wait["Save metadata<br/>Wait for slots"]
    Wait --> Download["Download media"]
    Download --> Prepare["Normalize and publish playback<br/>Split audio and save manifest"]
    Prepare --> Transcribe["Transcribe chunks<br/>Save each response"]
    Transcribe --> SaveTranscript["Save complete transcript<br/>Release processing slot"]
    SaveTranscript --> Write["Acquire article slot<br/>Submit background response and save ID<br/>Poll, save answer and validate"]
    Write --> Complete["Save article<br/>in owner library"]
```

Spotify resolution matches episode metadata against the Apple Podcasts index and uses the matched public audio URL; it does not download Spotify audio.
YouTube and Fathom use yt-dlp.
Drive uses public file metadata and downloads.
RSS subscription jobs already carry server-resolved episode metadata.

There are three media/transcription slots and three separate article slots.
Downloads and FFmpeg share a single media slot.
Metadata resolution happens before acquiring a processing slot, allowing queued titles and images to appear while other jobs transcribe or generate articles.
Intermediate files are removed after their durable replacement is saved; interrupted transcription retains its checkpoints.
Playback audio and job JSON live under `data/users/<username>/`.

Sources: [request routes](../src/server.ts), [job processing](../src/services/jobs.ts), [source resolution](../src/services/resolver.ts), and [OpenAI processing](../src/services/openai.ts).

## Final article backups

When S3 backups are configured, successful local completion requests a background scan, including after an article-only retry.
Startup and a one-minute timer also scan existing completed articles, including soft-deleted articles.
Incomplete and failed jobs are skipped.
Uploads use `.json.gz` keys and contain gzip-compressed JSON with only the final article and identifying metadata; destination/content receipts skip unchanged objects.
The first failed upload stops the scan and pauses all uploads for 15 minutes, including requests from new completions.
Each upload makes one SDK attempt with a SHA-256 checksum of the compressed bytes; a further failure starts another cooldown.
Failed uploads leave local jobs complete and retry from persisted files after the cooldown or restart.
The restore command verifies a returned SHA-256 checksum before decoding and falls back to legacy `.json` keys only when the `.json.gz` key is missing.
An uncertain upload is retried even if that may create a duplicate S3 version; receipts are saved only after upload acknowledgement.

See [article backups](ARTICLE-BACKUPS.md) for payload exclusions, access controls, backfill, retention, restore limitations and cost estimates.

## Failures, retries, and server restarts

Both article retry and restart recovery reuse complete saved transcripts.
Restart recovery also reuses individually saved chunks and resumes retrieval of existing background article responses.
An explicit owner retry starts a new article generation.

```mermaid
flowchart TD
    Run["Full processing or article retry"] --> Outcome{"Run outcome"}
    Outcome -->|Success| Complete["complete"]
    Outcome -->|Processing error, status saved| Failed["failed<br/>Persist error and last progress"]
    Outcome -->|Shutdown abort, status saved| Queued["queued<br/>Persist as resumable"]
    Outcome -->|Status write fails| Interrupted
    Failed --> Retry["Owner requests<br/>article retry"]
    Retry --> Eligible{"Eligible for<br/>article retry?"}
    Eligible -->|No| Reject["Reject retry"]
    Eligible -->|Yes| Budget{"Account budget available?"}
    Budget -->|No| Reject
    Budget -->|Yes| Save["Save retry count<br/>and writing stage"]
    Save --> Article["Use saved transcript<br/>in article slot"]
    Article --> Outcome
    Queued --> Startup["Server startup validates stored jobs"]
    Interrupted["Last saved nonterminal stage"] --> Startup
    Startup --> History{"Account job history readable<br/>and valid?"}
    History -->|No| Pause["Keep valid jobs readable<br/>and pause paid processing"]
    History -->|Yes| Recover{"Neither complete nor failed<br/>and not deleted?"}
    Recover -->|Yes| Full["Resume saved results<br/>with same ID"]
    Recover -->|No| Retain["Load without scheduling work"]
```

Retry eligibility requires a failed, inactive job with episode metadata and a complete transcript, no saved-copy marker, and fewer than two accepted retries.
The retry count is saved before paid work starts, and failed attempts count towards the two-retry limit.
Automatic API retries within an operation are separate from this owner-triggered allowance.
Deployments first pause admission and drain active transcription requests and article submissions through persistence.
Shutdown aborts the remaining HTTP connections and waits for pending job writes within its deadline.
Saved chunks and background article response IDs survive restart.
A hard stop can still leave pending usage records with unknown costs.
See [deployment recovery](DEPLOYMENT-RECOVERY.md) for the file handshake and rollout requirements.

Sources: [retry, shutdown, and recovery helpers](../src/services/jobs.ts) and [server shutdown](../src/server.ts).

## Follow a podcast series

Following a series stores the selected language and length, plus either no backlog or the latest three episodes.
Checks run at startup and hourly, and can also be requested through the subscription API.
Operations are serialized per user so overlapping checks cannot overwrite subscription state.

```mermaid
flowchart TD
    Follow["Follow feed<br/>with backlog choice"] --> Store["Save subscription<br/>and episode keys"]
    Store --> Check["Startup, hourly or manual check"]
    Check --> Paused{"Manually paused or stopping?"}
    Paused -->|Yes| Skip["Skip automatic processing"]
    Paused -->|No| AutoLimit{"Limit-paused?"}
    AutoLimit -->|Yes| Capacity{"Below 15 outstanding?"}
    Capacity -->|No| Available
    Capacity -->|Yes| Resume["Persist resumed subscription"]
    Resume --> Available
    AutoLimit -->|No| Available{"Processing available?"}
    Available -->|No| Error["Save error<br/>Keep pending episodes"]
    Available -->|Yes| Limit{"15 outstanding articles?"}
    Limit -->|Yes| Pause["Persist pause with limit reason"]
    Pause --> Feed
    Limit -->|No| Pending["Drain saved backlog<br/>within limit"]
    Pending --> Room{"Still unpaused<br/>and check has room?"}
    Room -->|No| Feed
    Room -->|Yes| Feed["Fetch feed<br/>Find new episodes"]
    Feed --> Save["Append unseen episodes<br/>Keep saved backlog and check time"]
    Save --> Scheduling{"Unpaused and check has room?"}
    Scheduling -->|Yes| Enqueue["Enqueue within<br/>remaining allowance"]
    Scheduling -->|No| Done["Wait for next check or owner action"]
    Enqueue --> Commit["Save each job ID<br/>and seen episode key"]
    Commit --> EndLimit{"15 outstanding articles?"}
    EndLimit -->|Yes| Done
    EndLimit -->|No| Done
    Feed -.->|Fetch failure| Error
    Pending -.->|Enqueue failure or budget exhausted| Error
    Enqueue -.->|Enqueue failure or budget exhausted| Error
```

Outstanding means active jobs plus unread completed articles for the series; failed and deleted jobs do not count.
When capacity drops below fifteen, a series paused at the limit resumes automatically on the next startup, hourly, or API-requested check.
Manual pauses remain in effect until the owner explicitly resumes.
Limit-paused series continue checking the feed and saving newly discovered episodes, without scheduling paid processing while capacity is full.
The series page warns when saved waiting episodes exceed available capacity and links to articles so the reader can make room.
The waiting count reflects the last successful check; manually paused series with saved waiting episodes also show a warning but do not fetch new entries.
Episode identity deduplication prevents a crash between job creation and subscription persistence from creating the same job again.
New-episode selection checks publication time against the follow date, or feed order relative to known episodes when dates are missing.
Newly detected episodes are scheduled oldest first, reversing the feed's newest-first order.
Detected episodes beyond the available capacity remain persisted and are scheduled before newly discovered entries, even if they have since left the feed.
Explicit catch-up can process selected archive entries without clearing a manual pause.
The episode quick-link inventory explicitly reads the current feed and merges unscheduled releases since following began with saved pending selections; it does not mutate subscription state or enqueue work.
Completed and active matching episode sources are excluded within the owner's account, and feed outages leave saved waiting entries available with a warning that the inventory is incomplete.
Quick links prefill the source and saved series options in **New article**, including through sign-in.
Only explicit submission schedules the selected episode, using server-resolved metadata and the same serialized capacity checks; it removes that entry from pending, records its key and job ID, and preserves a manual pause.

Sources: [subscription store](../src/services/subscriptions.ts), [subscription routes](../src/services/subscription-routes.ts), and [podcast job creation and outstanding counts](../src/services/jobs.ts).

## Read, share, and save an article

Owner routes use the signed-in account's storage.
Public routes resolve a high-entropy capability token and are registered before authentication middleware.
A token grants read access only to its article and audio.
It also allows anonymous load/read events for that article; those events never change owner reading state, grant access to the owner's library, or reveal private statistics.

```mermaid
sequenceDiagram
    actor Owner
    participant Private as Owner API (session required)
    participant Store as Per-user job and media storage
    actor Reader
    participant Public as Public share routes
    Owner->>Private: Read article, transcript and source audio
    Private->>Store: Look up job within owner's account
    Store-->>Owner: Article and private reading context
    Owner->>Private: POST /api/jobs/:id/share
    Private->>Store: Require completed article, persist token if missing
    Private-->>Owner: Stable /s/:token URL
    Owner-->>Reader: Share permalink
    Reader->>Public: GET /s/:token
    Public->>Store: Resolve token to completed, nondeleted article
    alt Token does not resolve
        Public-->>Reader: Public 404, without login redirect
    else Valid token
        Public-->>Reader: Reader HTML with social metadata and save space for signed-in readers
        Reader->>Public: GET /api/shared/:token
        Public-->>Reader: Article, selected episode fields, source IDs and start times
        Reader->>Public: GET /api/shared/:token/audio
        Public-->>Reader: This article's retained audio, or 404 if missing
        opt No declared WebDriver automation and two consecutive visible seconds
            Reader->>Public: POST /api/shared/:token/events (load)
            Public->>Store: Deduplicate visit and persist load count
            Public-->>Reader: 204, no statistics in response
            opt 30 seconds of active visible reading and 90 percent progress
                Reader->>Public: POST /api/shared/:token/events (estimated read)
                Public->>Store: Require recent load and 30 elapsed seconds, persist once
                Public-->>Reader: 204, no owner read-state change
            end
        end
        opt Reader signs in and saves a personal copy
            Reader->>Private: POST /api/saved-shares/:token
            Private->>Store: Reuse existing copy or save article and available audio
            Private-->>Reader: Own copy with independent reading state
        end
    end
    Owner->>Private: GET /api/jobs/:id/share-stats
    Private->>Store: Read only this owner's aggregate counts
    Private-->>Owner: Shared loads and estimated shared reads in article footer
```

Public API payloads omit the username, internal job ID, token, reading state, usage ledger, monitoring statistics, and transcript text.
The signed-in HTML uses private, no-store caching and leaves the saved copy link to the authenticated saved-share API.
Saved copies retain only source IDs and timestamps, not the private transcript, original owner's costs, or analytics.
Owner-only actions include marking read, saving reading position, PDF export, and soft deletion.
Soft deletion hides the original from token lookup; public responses already cached may remain available until their cache lifetime expires.
The owner footer loads counts when opening or returning to the article.
A failed request shows a retry action rather than zero.
Reading through the owner's library does not count; opening the public permalink can count even for its owner.
The two-second load delay is enforced by the browser, and `navigator.webdriver === true` disables both events without blocking reading.
These checks filter some previews, but a capable crawler or direct event POST can still affect totals.
Load/read counters measure visits, not unique readers or comprehension.
Their deduplication window and client/server checks are described in [shared article monitoring](SHARED-ARTICLE-MONITORING.md).

Sources: [public and owner routes](../src/server.ts), [share tokens and copy persistence](../src/services/jobs.ts), and [public reader](../public/share.ts).

## Reserve and record API costs

Accepting a job does not reserve its entire future cost.
Each transcription or article API attempt must persist its own reservation before the request is sent.
This also applies to automatic API retries.
Article requests default to Flex, with three attempts before switching to explicit standard processing for up to three more attempts.
Both tiers share one operation ID.
HTTP failures, recognized transient background failures, and confirmed queue-timeout cancellations count toward the same limit for article generation and quote repair.
If OpenAI still reports a response as queued at the configured age, the application uses its existing ID to cancel it and waits for confirmation before submitting a replacement.
`ARTICLE_SERVICE_TIER=default` skips Flex and keeps three standard attempts.

```mermaid
flowchart TD
    Attempt["Next OpenAI request attempt"] --> Estimate["Estimate maximum request cost"]
    Estimate --> History{"Account job history readable<br/>and valid?"}
    History -->|No| Pause["Block request<br/>with storage error"]
    History -->|Yes| Allowed{"Exempt or within<br/>verified allowance?"}
    Allowed -->|No| Block["Block request<br/>with budget error"]
    Allowed -->|Yes| Persist["Save pending usage<br/>and reservation"]
    Persist --> Send["Send OpenAI request"]
    Send --> Result["Record outcome<br/>and usage"]
    Result --> Known{"Cost known?"}
    Known -->|Yes| Cost["Count known cost"]
    Known -->|No| Reserve["Keep reservation"]
    Cost --> Summary["Owner account-budget summary"]
    Reserve --> Summary
```

The allowance is USD 5 over the preceding 30 days unless the operator exempts the account.
Historical requests without reservations do not consume this allowance.
Failed and deleted jobs still contribute their counted costs; saving a shared article does not transfer costs.
Estimates are stored with their pricing basis and are not invoice amounts.
See the [budget runbook](OPERATIONS.md#account-processing-budget) for operational details.

Sources: [usage persistence](../src/services/jobs.ts), [request tracking and pricing](../src/services/api-usage.ts), and [account budget calculation](../src/services/account-budget.ts).

## Deploy a release and recover from failure

A signed push to `main` triggers the installed updater through an isolated webhook receiver and systemd.
Five-minute reconciliation invokes the same updater.
GitHub Actions runs formatting, lint, full type checks, and tests separately; the updater builds the release without repeating those checks.
The updater does not wait for CI, so passing CI must be checked before merging.

```mermaid
flowchart TD
    Push["GitHub push webhook"] --> Verify{"Valid signed<br/>main push?"}
    Verify -->|No| Ignore["Reject or ignore"]
    Verify -->|Yes| Trigger["Write trigger<br/>systemd starts updater"]
    Daily["Five-minute cron or manual systemd start"] --> Lock
    Trigger --> Lock{"Acquire updater lock?"}
    Lock -->|No| Skip["Skip update"]
    Lock -->|Yes| Revision{"Already current?"}
    Revision -->|Yes| Existing{"Service and HTTP health pass?"}
    Existing -->|Yes| Clear["Clear failure marker<br/>Keep current release"]
    Existing -->|No| Mark["Set deployment failure marker"]
    Revision -->|No| Build["Fetch and install<br/>Run yarn build"]
    Build --> Release["Prepare release<br/>and link shared data"]
    Release --> Media["Media preflight<br/>as app user"]
    Build -.->|Failure| Mark
    Release -.->|Failure| Mark
    Media -->|Failure| Mark
    Media -->|Success| Running{"Service running?"}
    Running -->|No| Activate["Switch current symlink<br/>Restart application"]
    Running -->|Yes| Drain{"Pause new paid requests<br/>Drain saved results within 15 minutes?"}
    Drain -->|Yes| Activate
    Drain -->|No or unsupported| Mark
    Activate --> Health{"Restart and<br/>health checks pass?"}
    Health -->|Yes| Success["Clear failure marker<br/>Prune old releases"]
    Health -->|No| Rollback["Restore and restart<br/>previous release if any"]
    Rollback --> Mark
    Success --> Resume["Remove own pause marker if present<br/>Resume admission"]
    Mark --> Resume
```

Failures before activation leave the old process and symlink in place.
A failed first deployment has no earlier release to restore.
The application updater, systemd units, Caddy configuration, and FFmpeg selection are host infrastructure: merging application changes does not reinstall them.
Confirm the installed updater includes the media gate and drain handshake before relying on them.
Draining is capped at 15 minutes; the full updater has a separate 45-minute timeout.
For an older running release, follow the [first-rollout procedure](DEPLOYMENT-RECOVERY.md#first-rollout-and-limitations).
Historical rollout and runtime-download limitations remain documented in the [operations guide](OPERATIONS.md) and [FFmpeg runbook](FFMPEG.md).

Sources: [updater](../scripts/update-production.sh), [webhook receiver](../scripts/github-webhook-server.mjs), [update path](../deploy/podcast2article-update.path), and [infrastructure installer](../deploy/install-infrastructure.sh).
