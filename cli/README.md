# forgebase CLI

Command-line client for ForgeBase — login, projects, SQL, tables,
functions, users. Dependency-free: Node built-ins only (Node 20+).

## Install

```bash
cd cli
npm link   # makes `forgebase` available globally from this repo
```

Or run it directly without installing:

```bash
node bin/forgebase.mjs help
```

## Usage

```bash
# Log in as a console user (prompts for anything missing; password entry is hidden)
forgebase login --url http://localhost:3000 --email you@example.com

# Projects
forgebase projects list
forgebase projects create "My App"        # prints the ref + API keys
forgebase projects keys my-app
forgebase projects delete my-app          # asks for the ref as confirmation

# SQL (console user)
forgebase sql --project my-app --query "SELECT * FROM todos"
forgebase sql --project my-app --query "UPDATE todos SET done = true" --allow-write

# Tables
forgebase tables list --project my-app
forgebase tables rows --project my-app --table todos --limit 10

# Edge functions
forgebase functions deploy --project my-app --slug hello --file ./hello.js
forgebase functions list --project my-app
forgebase functions invoke --project my-app --slug hello --input '{"name":"Forge"}'

# Users
forgebase users list --project my-app

# Forget the saved session
forgebase logout
```

The session (URL + console JWT + refresh token) is stored in
`~/.forgebaserc` (mode 0600). The access token lives 15 minutes; the
CLI refreshes it automatically with the stored refresh token when it
expires, and asks you to log in again when the refresh token is gone.

## Test

`test-cli.sh` exercises the CLI against a live backend
(`FORGEBASE_URL`, default `http://localhost:3000`):

```bash
./test-cli.sh
```
