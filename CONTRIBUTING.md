# Contributing

## Development

1. Use Node.js 22+ and npm 10+.
2. Install dependencies with `npm install`.
3. Run `npm run typecheck`, `npm test`, and `npm run build` before submitting.
4. Keep changes scoped to a workspace and add tests for behavior changes.

## Security rules

- Never commit secrets or real user data.
- Do not execute untrusted skill code in the API process.
- Do not add a tool that can perform consequential actions without server-side authorization.
- Do not add paid services or paid model routes as implicit defaults.
- Document permission changes and security-sensitive design decisions.

## Pull requests

Describe the problem, implementation, tests run, limitations, and any security implications. Mark unverified behavior clearly.
