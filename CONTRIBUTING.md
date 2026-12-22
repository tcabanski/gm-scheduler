# Contributing

Bug reports and improvements are welcome. Describe the problem, expected behavior and reproduction steps using synthetic campaign and Discord data. For security issues, follow [SECURITY.md](SECURITY.md).

Use the pinned Node version in `.nvmrc`, run `npm ci`, and follow the [README test instructions](README.md#tests). Use a disposable PostgreSQL database and Chromium; never point tests at a live installation. Run `npm run test:all` before submitting a pull request. Keep changes focused and include tests for behavior changes.

Do not commit credentials, real player records, logs or private deployment configuration. Submit only material you have the right to contribute under the project's GPL-3.0-or-later license. Preserve third-party copyright and license notices.
