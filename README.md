# NodeAdmin

Web UI to start, stop, restart, add and remove Node.js programs on an Ubuntu server.
Each program is registered as a **systemd user service** (`nodeadmin-<name>.service`), so
processes keep running independently of NodeAdmin, restart on failure, and can start on boot.
Logs are read from the journal.

## Install (Ubuntu 26.04)

Run NodeAdmin as the Linux user that owns your Node.js apps (managed services run as that user).

```bash
sudo apt install nodejs npm git
# Keep this user's services running without an active login session, and start them on boot
sudo loginctl enable-linger "$USER"
sudo systemctl start "user@$(id -u).service"

git clone <repo> ~/nodeadmin && cd ~/nodeadmin
npm ci --omit=dev

npm run hash-password            # copy the printed line
cp .env.example .env && chmod 600 .env
nano .env                        # paste ADMIN_PASSWORD_HASH=...

mkdir -p ~/.config/systemd/user
cp deploy/nodeadmin.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now nodeadmin
```

The `loginctl` and `systemctl start user@...` commands above ensure the user manager and its
`/run/user/<uid>/bus` socket exist, even before the user logs in. If starting NodeAdmin under a
different account, run them for that account. To check the manager, use
`sudo -u <user> XDG_RUNTIME_DIR=/run/user/<uid> systemctl --user status`.

## Access

NodeAdmin listens on `127.0.0.1:3000` by default. Either:

- use an SSH tunnel: `ssh -L 3000:127.0.0.1:3000 user@server`, then open http://localhost:3000, or
- put it behind a TLS reverse proxy (nginx/Caddy) and set `COOKIE_SECURE=true` and `TRUST_PROXY=loopback`.

Do not expose it over plain HTTP on a public interface: it can run arbitrary programs as its user.

## Managing multiple instances

One NodeAdmin console can show and manage services from multiple NodeAdmin installations.
Install and update NodeAdmin on each server. On each remote server, generate a unique key:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

Set `NODEADMIN_API_KEY` to that value in the remote server's `.env`, protect the file with
`chmod 600 .env`, and restart NodeAdmin. The configured key is visible to logged-in users in
that instance's **Instances** dialog. Expose that server through a TLS reverse proxy with
a trusted certificate reachable by the main server. Use an HTTPS origin such as
`https://nodeadmin.example.com` (no path); private certificate authorities must be trusted by
Node.js on the main server. Configure the proxy to forward the `Authorization` header and allow
long-running requests for pull/build operations.

On the main console, open **Instances** and add the remote server's name, HTTPS URL and API key.
All services appear together, labeled by instance. Add and import dialogs select the destination;
actions, logs and deployment settings apply to the instance shown on the row. Remote GitHub
credentials and mail alerts remain configured independently on each server. Remote READMEs are
shown as plain text. An unreachable instance is reported without hiding other services.

The server resources section shows each instance's host-wide CPU and RAM usage averaged over
up to the last minute, sampled every five seconds. CPU is averaged across all cores; RAM uses
available memory (including reclaimable cache) on Linux. The RAM byte figures are the latest
sample. Disk usage is the current used and total space on the root filesystem, not other mounts.
Statistics appear even when an instance has no services. Update remote instances to see them.

The API key grants service-management access, including the ability to run programs as the remote
NodeAdmin user, and OS update access when explicitly enabled below. It does not grant access to
instance or GitHub credential settings. Keep keys
private, use a different key for each remote, and restrict network access to trusted hosts. The
main instance stores remote keys in plaintext in `data/instances.json` (or under `DATA_DIR`),
with file mode `600` on Linux. Protect that directory and its backups. Saved remote keys are never
returned to the browser. Removing an instance only removes it from the main console; it does
not revoke the key or alter remote services. To revoke or rotate a key, change or remove
`NODEADMIN_API_KEY` on the remote, restart it, and remove and re-add the instance with the new key.
The main console must itself be accessed over HTTPS or an SSH tunnel when entering keys.

## Server package updates

The **Server package updates** dialog can upgrade installed Ubuntu packages on selected
instances, one server at a time (remote servers first). This is separate from service Git
updates. Each server must run a NodeAdmin version with this feature and explicitly enable it.
On that server, set `NODEADMIN_OS_UPDATES=1` in NodeAdmin's `.env`, restart NodeAdmin, and
use `sudo visudo` to grant the NodeAdmin Linux user only the following exact commands.
Replace `nodeadminuser` with the actual account name:

```sudoers
nodeadminuser ALL=(root) NOPASSWD: NOSETENV: /usr/bin/env DEBIAN_FRONTEND=noninteractive /usr/bin/apt-get -o APT::Update::Error-Mode=any update
nodeadminuser ALL=(root) NOPASSWD: NOSETENV: /usr/bin/env DEBIAN_FRONTEND=noninteractive /usr/bin/apt-get -y -o Dpkg::Options::=--force-confold upgrade
nodeadminuser ALL=(root) NOPASSWD: NOSETENV: /usr/bin/systemctl reboot
```

Omit the reboot rule if rebooting from NodeAdmin is not wanted; automatic reboot attempts
will then fail. Do not grant unrestricted
`sudo`, unrestricted `apt-get`, or wildcard arguments. With this feature enabled, anyone
holding that instance's API key can install system packages and, if permitted by sudo,
reboot the server. Treat that key and the NodeAdmin login as privileged system administrator
credentials and restrict access accordingly.

The action runs `apt-get update` followed by `apt-get upgrade`, non-interactively, keeping
existing configuration files on conflicts. It does not perform a distribution upgrade or
remove packages; packages requiring new dependencies can be held back. Review the package
manager output (limited to the last 16,000 characters) and check the server afterward. Package scripts may restart services or
otherwise disrupt workloads. There is no rollback. A failed operation may still have changed
packages; resolve package-manager errors before retrying.

Enabling OS updates also schedules an automatic update on that instance every day at 02:00,
and an automatic reboot at 03:00 on Monday (after Sunday night) if Ubuntu's
`/var/run/reboot-required` marker is present. Times use each server's local time zone.
Enabled instances run independently and may update or reboot simultaneously. NodeAdmin must
be running at the scheduled minute; missed runs are not made up later. If a manual OS
operation is already in progress, the scheduled operation fails without retrying. An
ongoing scheduled operation delays the next one until it finishes, but only within its
scheduled minute. Each scheduled operation is
attempted at most once per local date, including across NodeAdmin restarts. Failures are
logged to NodeAdmin's journal and are not retried automatically that day; inspect it with
`journalctl --user -u nodeadmin`. The schedule state is stored in
`data/os-update-schedule.json` (or under `DATA_DIR`); do not remove it during a scheduled
minute. Run only one NodeAdmin process per server with OS updates enabled.

A separate, individually confirmed **Reboot** button also appears when the marker is present.
The marker may not reflect every reason to reboot. The browser coordinates manual bulk updates, so keep the page
open. Configure reverse proxies to allow long-running requests; the NodeAdmin instance proxy
times out after 24 hours. If the connection or NodeAdmin is interrupted, the operation's outcome may be unknown;
check the host and package manager before retrying. Restarting NodeAdmin can interrupt an
upgrade. The in-process operation lock is lost on restart; apt's own locks still apply.

## Adding a service

- **GitHub repository** (optional): HTTPS or SSH URL, e.g. `https://github.com/owner/repo.git`.
  NodeAdmin clones the repository's default branch before registering or starting the service.
  Use the GitHub credentials described below for private repositories.
- **Working directory**: absolute path of the app, e.g. `/home/app/my-api`. With a repository
  supplied, this must be a new or empty directory; missing parent directories are created.
  Without a repository, the directory must already exist.
- **Script**: entry file relative to it, e.g. `server.js` (or `dist/index.js`)
- **Arguments**: space-separated
- **Environment**: `KEY=value` per line

For an OnNuviStock node, set `PLATFORM_NODE_ID` to the canonical UUID shown by
HQ under **Administration > Nodes**. It is independent of `BACKUP_NODE_ID`;
when updating an existing node, preserve its backup identity and encryption
key. Restart the managed service after changing its environment so the new
identity takes effect.

Cloning does not install dependencies or run build steps. Prepare those separately before
starting apps that require them (uncheck **Start now**). A clone failure does not register
or start the service. If a later registration or start step fails, the cloned files remain;
leave the repository field blank when retrying with that existing checkout.
If the service already appears in the panel, retry starting it there instead of creating it again.

## Pulling updates from GitHub

The service list shows the current checkout commit, the commit recorded when NodeAdmin started
or restarted the service, and the latest commit on its selected deployment branch (or configured
upstream when no branch is selected). Differences
are highlighted; a difference can also mean the checkout was ahead of or diverged from upstream.
The checkout commit is available even for existing or externally restarted services and dirty
working trees, but may not be the commit the running process started with. Remote checks run
in the background approximately once per minute and use the credentials below.
Use **Refresh all** in the Git commits column to check again on every configured instance;
the checks run in the background and do not pull changes or restart services. Update remote
instances to support this button.
Errors are shown in the list. The running commit is unknown for existing services until
NodeAdmin starts or restarts them with a clean checkout. It becomes unknown again after an
external or automatic restart, or if the service cannot be identified by its systemd invocation.
This records the checkout at startup, not changes made to files or code loaded afterward.

Use **Pull & restart** on a service to fetch its selected branch (or its current branch's
configured upstream), switch branches if necessary, fast-forward the existing checkout, run
its optional build command, then restart its systemd unit. This works for managed
and imported services with a working directory. The NodeAdmin Linux user needs write access
to the checkout and permission to restart the unit. Use the repository field when adding a
service, or clone it on the server first; this action does not clone repositories.

When a service's known running commit differs from the latest, a **Service updates** notice
appears above server resources, listing affected instances and services with a **Pull & restart**
button for each. Use **Bulk update** there to select a GitHub repository and deployment branch
across instances. Unknown running or latest commits do not trigger the notice;
the Git commits column shows their status. A difference does not necessarily mean the service
is behind the remote.
HTTPS and SSH URLs for the same GitHub repository are grouped together. Services without a
selected deployment branch are grouped by their current branch's configured upstream branch.
Review the listed services and any exclusions before confirming. Each match is pulled, built
and restarted using its existing settings; its target is checked again before updating.
Unreachable instances and services whose targets cannot be read are excluded and reported.
Update every NodeAdmin instance first to enable this feature.

Updates run one at a time from the open browser page; keep it open until they finish. Remote
instances are processed before local services, and each NodeAdmin instance's own service is
processed after its other services. Restarting NodeAdmin can interrupt its update response,
so an outcome may be reported as unknown: check that service and its logs before retrying.
Restarting the local console also ends the current login session. Failures do not stop the
remaining updates; no automatic rollback is performed.

Use **Edit** on an existing service to configure its GitHub repository URL, optional deployment
branch (for example `staging`), and optional build command (for example `npm run build`).
The selected branch is fetched from the remote shown in the editor; changing settings does
not switch branches or deploy. A blank branch preserves the existing upstream behavior.
An existing local branch must be an ancestor of the selected remote branch; NodeAdmin never
resets or discards local commits. A missing local branch is created from the fetched branch.
After a successful update with a selected branch, its upstream is configured to match the
selected remote branch, including for existing local branches. Later deployments with a
blank branch use that upstream.
Changing branches affects every service using that checkout.
The build command runs through `/bin/sh` as the NodeAdmin user in the working directory,
with a 10-minute timeout. It receives PATH, HOME, USER, LOGNAME, SHELL, LANG, LC_ALL and TMPDIR
from NodeAdmin when present, plus the configured environment of a managed service. Imported
unit environments are not read. NodeAdmin's GitHub token and other private configuration are
not automatically passed to the build. The command is stored in the service configuration;
do not include secrets in it. Build output on failure may be displayed in the panel.

Saving updates the remote shown in the editor in the checkout's Git configuration.
When a deployment branch is selected, NodeAdmin keeps using that same remote after switching.
If HEAD is detached or the branch has no remote, the editor uses `origin`, or the only
configured remote when `origin` is absent. Ambiguous remote choices are rejected.
Editing does not switch branches, pull code or restart the service. It also affects other services using that
same checkout. Both HTTPS and SSH URLs are supported; do not include tokens in the URL.
Use **Pull & restart** separately to deploy from the new remote; with no selected branch this
still requires an attached branch with a configured upstream. The new repository must have
compatible history for a fast-forward update;
switching to an unrelated repository requires a separately prepared checkout.

Configure the checkout's upstream once, for example:

```bash
cd /home/app/my-api
git remote set-url origin https://github.com/OWNER/REPO.git
git branch --set-upstream-to=origin/main main
```

- **Public repos**: GitHub HTTPS URLs work without credentials.
- **Private repos via HTTPS**: open **Settings** and save a fine-grained GitHub token restricted
  to the required repositories with **Contents: Read-only** permission (and organization approval
  where required). Changes take effect immediately for clones, pulls and remote checks. The token
  is stored in plaintext in `data/settings.json` (or `settings.json` under `DATA_DIR`), with file
  mode `600` on Linux. Protect that directory and its backups; anyone with access as the NodeAdmin
  user can read the token. Serve the panel over HTTPS or an SSH tunnel.
  The token is passed only to the clone/fetch/remote-check process and its credential helper, not
  stored in service definitions, Git remotes or command arguments.
  Existing `GITHUB_TOKEN` environment configuration remains supported until a token is saved or
  removed in Settings. Removing it in Settings also disables the environment token; to return to
  environment configuration, stop NodeAdmin and remove `settings.json`. Existing Git credential
  helpers also work when no token is set.
- **Private repos via SSH**: use `git@github.com:OWNER/REPO.git` or
  `ssh://git@github.com/OWNER/REPO.git` and configure a read-only GitHub deploy key for the
  NodeAdmin Linux user. Verify GitHub's host key and configure `known_hosts` beforehand.
  Keys must work non-interactively, including inside NodeAdmin's systemd environment;
  passphrase-protected keys require an available SSH agent. SSH authentication never uses
  `GITHUB_TOKEN`.

Local changes (including untracked files), missing upstreams when no branch is selected, local
commits ahead of the selected remote branch, and divergent history block the update. Ignored files such as `.env`
are left untouched. Fetch/fast-forward failures do not trigger a restart. Updates and other
service mutations are serialized. Each Git command has a two-minute timeout.

No dependencies, migrations or build steps run unless included in the configured build command.
A build failure prevents the restart but leaves the updated source and any build output in place;
there is no automatic rollback. A restart failure also leaves the new source in place;
there is no automatic rollback. Check service logs after deployment.

## Mail alerts

When `SMTP_HOST` and `ALERT_TO` are set in `.env`, NodeAdmin checks all services every 10 seconds
and mails you (with the last log lines) when one crashes or exits with an error, including crashes
that systemd restarted automatically. Stopping a service normally does not trigger an alert.
Alerts per service are limited to one per 15 minutes. Verify your settings with `npm run test-mail`.

## Importing existing services

Use **Import existing** to add a systemd service that already exists. Imported units are never
modified; **Unregister** only removes them from the panel.

- **User units** (`systemctl --user` of the NodeAdmin user) work without extra setup.
- **System units** (`/etc/systemd/system`) need root to control. Allow the NodeAdmin user to
  start/stop/restart specific units with a polkit rule, e.g. `/etc/polkit-1/rules.d/50-nodeadmin.rules`:

  ```js
  polkit.addRule(function (action, subject) {
    var units = ["my-api.service", "worker.service"];
    if (action.id == "org.freedesktop.systemd1.manage-units" &&
        subject.user == "aryan" &&
        units.indexOf(action.lookup("unit")) >= 0 &&
        ["start", "stop", "restart"].indexOf(action.lookup("verb")) >= 0) {
      return polkit.Result.YES;
    }
  });
  ```

  The autostart toggle (enable/disable) for system units is not covered by this rule; use
  `sudo systemctl enable|disable <unit>` for that.

  To read their logs, add the user to the journal group and restart its user manager:

  ```bash
  sudo usermod -aG systemd-journal aryan
  sudo systemctl restart user@$(id -u aryan)
  ```
