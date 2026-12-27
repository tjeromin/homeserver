# Agent instructions

Read [README.md](README.md) first. It describes the setup, the configuration and how to upgrade each container.

* Before upgrading, restarting or removing a container, follow [Upgrading the containers](README.md#upgrading-the-containers), including backup and checks.
* This is the live server, not a test environment. Ask before stopping services or changing data.
* Never use `docker compose ... --remove-orphans` (see README).
* Never print or commit the contents of `env_files/`.
* If a change makes README.md outdated, update it in the same change.
