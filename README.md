# sajj-backend

Accounts, interviews and recordings for Sajj. `sajj-admin` and `sajj-user` only talk to this server. It calls the Modal service (`/digest`, `/query`) for search and answers.

## Run everything on your computer

Needs Node 22 or newer. Three terminals:

```bash
# 1. backend, port 4000
cd sajj-backend && npm install && npm run setup && npm run dev

# 2. admin, port 3000
cd sajj-admin && npm install && npm run dev

# 3. user app, port 3001
cd sajj-user && npm install && npm run dev -- -p 3001
```

`npm run setup` creates `.env`. Your admin email and password are in it.

Without any other settings, the database and recordings are kept in `sajj-backend/data` on your computer. Digesting still sends the document to the real Modal service.

## Go live

1. **Database:** set `DATABASE_URL` to any Postgres. For Neon, paste the connection string from its dashboard. Tables are created when the server starts.
   **Audio:** set `KEEP_AUDIO=false` to store no recordings; both apps then say audio is coming soon. To store them, set `KEEP_AUDIO=true` with `SUPABASE_URL` and `SUPABASE_SERVICE_KEY`; the private bucket is created when the server starts. Interviews digested while it was off have no recording to bring back.
2. **Backend:** build with `npm ci --include=dev && npm run build`, start with `npm start`. Set `NODE_ENV=production` and everything in `.env.example`. It refuses to start if a required value is missing.
3. **Both sites:** set `BACKEND_URL` to the backend's address **before building**, because Next.js reads it at build time.
4. Set `CLIENT_ORIGIN` on the backend to the user app's address, since client links are made from it.

Keep `APP_SECRET` the same forever. If it changes, first-time passwords that nobody has used yet can't be shown any more; give those clients a new one from admin.

## How it fits together

- **Digest:** admin saves the interview, uploads a 32 kbps MP3 (about 15 MB an hour), then asks for a digest. The server builds a .docx with `Text`, `Facts` and `Questions` headings and sends it to `/digest`.
- **Facts:** `/query` only reads the facts of one document. So every new document carries all the family's facts, and questions always name the newest document.
- **Sources:** Modal returns temporary file names, so `findPassage` in `src/transcript.ts` finds each source by its words, which also gives the moment in the recording.
- **Passwords:** hashed with scrypt. First-time passwords are kept encrypted until used. Five wrong tries lock an account for a minute, then longer each time.

`npm test` runs the whole API against stand-ins for Modal and Supabase.

After changing `src/schema.ts`, run `npm run db:generate` and commit the new file in `drizzle/`.
