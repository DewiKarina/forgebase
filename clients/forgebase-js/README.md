# forgebase-js

The JavaScript client for ForgeBase — auth, database, storage, realtime,
edge functions. Dependency-free: it uses the global `fetch` and
`WebSocket`, so it works in Node 20+ and in browsers. Every method
returns `{ data, error }` (supabase-js style) — `error` is `null` on
success.

## Install

This package lives in the ForgeBase repo (`clients/forgebase-js`). Copy
the folder into your project, or build it and import the output:

```bash
cd clients/forgebase-js
npm install   # only installs TypeScript for the build
npm run build
```

```ts
import { createClient } from './dist/index.js';
```

## Quick start

```ts
import { createClient } from 'forgebase-js';

const fb = createClient('http://localhost:3000', 'my-project-ref', 'fbk_...');

// Auth
const { data: session, error } = await fb.auth.signUp({
  email: 'user@example.com',
  password: 'secret123',
});

// Database — PostgREST-style query builder
const { data: todos } = await fb
  .from('todos')
  .select()
  .eq('done', false)
  .order('created_at', { ascending: false })
  .limit(10);

await fb.from('todos').insert({ title: 'Buy milk', done: false });
await fb.from('todos').update({ done: true }).eq('id', todoId);
await fb.from('todos').delete().eq('id', todoId);

// Storage
await fb.storage.from('docs').upload('hello.txt', 'hello forgebase');
const { data: text } = await fb.storage.from('docs').download('hello.txt');

// Edge functions
const { data } = await fb.functions.invoke('hello', { name: 'ForgeBase' });

// Realtime — live INSERT/UPDATE/DELETE events over WebSocket
const channel = fb
  .channel('todos')
  .on('INSERT', (payload) => console.log('new row:', payload.row))
  .subscribe();
// later: channel.unsubscribe();
```

## Auth extras

```ts
// Password recovery (email with a reset link)
await fb.auth.resetPasswordForEmail('user@example.com');
await fb.auth.resetPassword(tokenFromEmail, 'new-password-123');

// Magic link (passwordless)
await fb.auth.signInWithMagicLink('user@example.com');
await fb.auth.verifyMagicLink(tokenFromEmail);

// MFA (TOTP) — enrol, then log in with a challenge
const { data } = await fb.auth.mfaEnroll(); // { secret, otpauth_url }
await fb.auth.mfaVerify('123456'); // code from the authenticator app
const login = await fb.auth.signIn({ email, password });
// if login.data.mfa_required: 
await fb.auth.mfaChallenge(login.data.mfa_token, '123456');

// Listen for session changes
fb.onAuthStateChange((session) => console.log(session?.user.email ?? 'signed out'));
```

## Console client

```ts
import { createConsoleClient } from 'forgebase-js';

const client = createConsoleClient('http://localhost:3000', 'my-project-ref', '<CONSOLE_JWT>', 'fbk_...');
await client.console.createProject('My App');
await client.console.sql('SELECT * FROM todos', { projectRef: 'my-project-ref' });
await client.console.listUsers('my-project-ref');
await client.console.getAuditLog('my-project-ref');
```

## Test

`test-client.mjs` runs the client against a live backend
(`FORGEBASE_URL`, default `http://localhost:3000`):

```bash
npm test
```
