# Contributing

Thanks for helping. Bug reports, docs fixes and pull requests are welcome.

## Setup

```bash
git clone https://github.com/tao-clstr/sidecart.git
cd sidecart
npm install
npm test
```

Node 20 or newer. The project has no runtime dependencies; keep it that way unless there is a strong reason.

## Rules

- Tests: `npm test` must pass. Worker tests live in `test/worker/`, CLI tests in `test/cli/`.
- No network writes in tests: mock `fetch`, the process runner, the file system and prompts through the adapters.
- Never commit secrets, real shop domains, ids or payment data. Use `example.com`, `my-shop.myshopify.com`, `biz_XXXX`.
- The CLI must stay non-interactive-capable: every prompt has a flag or environment variable.
- Anything that changes a customer's money flow needs a test for the success, the wrong-amount and the duplicate-webhook case.

## Pull requests

1. Open an issue first for anything larger than a small fix.
2. Keep one change per pull request, with tests.
3. Update `README.md` and `CHANGELOG.md` when behavior changes.
4. Fill in the pull request template.

## Security

Do not open a public issue for a vulnerability: see [SECURITY.md](SECURITY.md).
