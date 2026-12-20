# Cloud Export Runner

Isolated public GitHub Actions workflow runner (`cloud-video-export.yml` + `test-runner.yml`).

## Workflows
- `cloud-video-export.yml` — Renders MP4 / Combined Audio and delivers to YouTube or Telegram.
- `test-runner.yml` — Self-test diagnostics checking all secrets, FFmpeg, Playwright CloudRender MP4, YouTube OAuth, and Telegram MTProto delivery.
