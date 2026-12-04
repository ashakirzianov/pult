# Pult and your data

Pult is an unofficial fork of T3 Code. This page says what Pult sends from your computer, and to whom. It changes with the code: when a release changes what Pult contacts, this page changes with it.

**Pult collects nothing about you.** It has no analytics, no crash reports and no account, and it sends no identifier of you or of your computer. Your threads, projects and settings stay on your computer and on the machines you connect it to.

**Your coding agents** (Claude, Codex and the others) send your prompts, and what they read and run, to their providers, under your accounts and those providers' terms. Pult starts them; it does not see or change what they send.

**What Pult itself contacts:**

- **GitHub, Pult's repository:** to check for updates, at launch and every four hours, and to download them.
- **GitHub, public data:** T3 Code's list of models, and a price table for usage costs, at most once a day.
- **Anthropic, OpenAI and npm:** to see whether your coding agents have newer versions. The setting for provider update checks turns this off.
- **Google's favicon service:** to draw the icon beside a link in a chat, which tells Google the link's domain.
- **Websites your agents open:** to draw a site's icon beside that step in a chat, Pult loads it from the site itself.
- **Open VSX:** when you browse extensions or themes, and to check the extensions you installed from it for updates, at launch and every 12 hours.
- **Google's storage:** to download the browser for previews, the first time one is needed.
- **The ACP registry:** when you search it to add an agent, and to refresh an agent you added from it, with its icon.
- **Services you set up yourself** (MCP servers, source-control hosts, monore, a usage hub): only those, with what you gave Pult for them.

**A machine you set up over SSH** runs T3 Code's own server, downloaded from npm. It follows T3 Code's defaults, which may send usage data to T3 under T3 Code's privacy policy.

**T3 Connect:** Pult does not use T3 Connect, T3's hosted relay, and does not use a link to it stored on this computer.
