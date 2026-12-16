# Budget

A private monthly budget app served at `/budget/`: fixed charges, variable charges, one-off
expenses, per-category and per-bank breakdowns, and a 12-month trend.

Plain HTML, CSS and vanilla JS, no build step and no dependencies. Installable as a web app
(manifest and icons), and usable offline: `sw.js` caches the app's own files, network first.

## Where the data lives

Nothing personal is stored in this repository. Every line is encrypted in the browser
(AES-256-GCM, key derived from an access code with PBKDF2) before it is saved to the
browser's local storage.

Optional sync between devices: the encrypted vault is mirrored as `vault.json` in a
separate **private** repository through the GitHub API, using a fine-grained token limited
to that repository (Contents: read and write). The token is kept encrypted in the browser.

The page ships a content security policy that only allows its own script and requests to
`api.github.com`.
