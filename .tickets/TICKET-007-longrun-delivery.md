# Skip queued longrun exits after the agent reads the result

status: done
depends_on: []

## Completion Criteria

- [x] Confirm the order of log reads and exit wakes in the reported session.
- [x] Remove duplicate exit notifications for jobs already reported through a successful log read.
- [x] Verify running jobs and unread completions still wake the agent and run the repository checks.

## Notes

In the reported session, b8, b11 and the later b1 returned final logs 3–5 ms before their queued exit messages. Pi 1.12.0 with an offline provider made three requests both before and after the fix. The third request now carries the finished job's log result and reminder once. An unread exit still arrived once. `bun run verify` passed all 414 tests.
