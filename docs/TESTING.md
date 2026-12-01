# Testing

ForgeBase ships an end-to-end test suite that exercises the backend over
real HTTP and WebSocket calls. No test framework is required: the suite is
a shell script plus a small Node helper.

## Running the suite

Prerequisites: PostgreSQL running with the `forgebase` database created
and the schema applied (see the root `README.md`, Quick start), and the
backend built and running on port 3000.

```bash
cd backend
npm run build
npm start            # in one terminal; serves http://localhost:3000
./test-e2e.sh        # in another terminal
```

The script creates its own admin account and test project, runs the
checks below, and deletes the test project when it finishes. A passing
run prints `E2E DONE` at the end.

## What the 30 checks cover

| Steps | Coverage |
|-------|----------|
| 0–4 | Health endpoint; admin signup, login, refresh token; wrong password is rejected (401) |
| 5–9 | Project creation and listing; table creation; invalid table name is rejected (400) |
| 10–15 | Row inserts (including a wrong-type insert rejected with 400), listing, filtering (`done=eq.true`), pagination and ordering, update (PATCH), delete |
| 16–19 | End-user signup, login, and `/me`; an end-user JWT can read project tables |
| 20–25 | Public and private storage buckets; file upload and download; listing; a private file returns 401 without a key and 200 with one |
| 26–28 | Edge function deploy and invoke; a function calling the project's own database API via `fetch` |
| 29 | Realtime: a WebSocket client subscribes to a table, a row is inserted via REST, and the client receives the `INSERT` change event |
| 30 | Cleanup: the test project is deleted and the project list is empty again |

## Files

- `backend/test-e2e.sh` — the suite. It logs progress to the terminal.
- `backend/test-ws.js` — WebSocket helper used by step 29. Run it
  standalone with `NODE_PATH=$PWD/node_modules FB_APIKEY=<project api key> node test-ws.js <project-ref>`.

## Expected result

All 30 steps pass. The negative checks (steps 4, 8, 11, and the
unauthenticated private download in step 25) are expected to return
`400`/`401` — those responses are the correct behaviour, not failures.
