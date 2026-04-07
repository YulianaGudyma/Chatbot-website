# AGENTS.md

## Cursor Cloud specific instructions

### Project overview

A simple Swedish chatbot web app ("Min Chattbot") with:
- **Frontend**: `index.html` + `style.css` + `script.js` (offline stub) / `chatbot.js` (OpenAI-connected)
- **Backend**: `server.js` — Express server on port 3000 proxying chat requests to OpenAI API

### Running the application

**Backend** (Express API server):
```
OPENAI_API_KEY=<key> node server.js
```
Starts on port 3000 (or `PORT` env var). Without a valid API key, the `/api/chat` endpoint will return 500 errors on requests — this is expected.

**Frontend** (static file server):
```
npx http-server -p 8080 -c-1 --cors
```
Serves `index.html` at http://localhost:8080. Note: `index.html` contains two concatenated HTML documents; the browser renders the first (`script.js` offline mode) but the second document's `<script src="chatbot.js">` also loads, so `chatbot.js` overrides `sendMessage()`.

### Key caveats

- **No `package.json` in the repo**: A `package.json` must be created (`npm init -y`) and dependencies installed (`npm install express axios cors`) before the backend can run.
- **`chatbot.js` hardcodes a Glitch URL** (`https://sugary-tangible-lemming.glitch.me/api/chat`) as the backend endpoint. For local development, this would need to point to `http://localhost:3000/api/chat`.
- **`OPENAI_API_KEY` env var is required** for the backend to return real AI responses. Without it, the backend returns 500 on `/api/chat` requests.
- **No lint, test, or build tooling** exists in the repository. There are no automated tests, no linter config, and no build step.
- The Express server does not serve static files — a separate static file server is needed for the frontend.
