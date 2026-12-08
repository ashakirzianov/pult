---
description: Serves every channel, one thread each, launched in `roles/channel` (in `main` until onboarding is done, `roles/onboarding`); gives the thread its tools, launches its workers, writes its reminders, tells a channel of a worker that left no report or a thread waiting on the user, and asks a thread for a handoff before its prompt cache expires.
---
