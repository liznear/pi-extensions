# Avoid a second turn for subagent results already read through status

status: done
depends_on: []

## Completion Criteria

- [x] Confirm the delivery sequence in the reported session.
- [x] Prevent a redundant completion turn when subagent_status returns the full result.
- [x] Verify unread results still reach the parent and run the repository checks.

## Notes

Pi 1.12.0 with an offline provider and two headless children made four parent requests before the fix and three after it. Without a status query, the third request received the results alongside the tool output. `bun run verify` passed all 410 tests.
