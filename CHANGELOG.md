# Changelog

All notable changes to XenMan. Each release on GitHub takes its notes from the
section of its version here; a release candidate (`v1.2.3-rc.1`) from the
section of the version it leads to.

## [1.0.10] - Unreleased

### New
- **Rename folders** – right-click a folder in the Folder View. Everything in it moves along, also networks and storage put there in XenCenter, and in every connected pool that has the folder.
- **Move several VMs to a folder** – select them in the VM list and choose "Move to Folder". It offers the folders of all connected pools, as XenCenter does.

### Fixed
- **Folders** – folders created in XenMan appear in XenCenter as well, and creating one no longer hides empty folders made in XenCenter. A new folder shows at once, and "Move to Folder" offers empty folders too. A folder stays when its last VM leaves.

## [1.0.9] - 2026-12-30

The last XenMan release of 2026 brings online updates for the appliance, a new VM list, moving virtual disks between storage repositories and a refined look. It also closes several security gaps, so updating is recommended.

**Updating from 1.0.8:** upload the `.xenup` file once more under Settings > Appliance > Updates. After that, the appliance finds new releases on GitHub and installs them from the same page.

### Highlights

#### Refined look
Softer cards and lines and calmer colors, in the light and dark theme.

![Dashboard](https://raw.githubusercontent.com/xenman-project/xenman/main/docs/releases/1.0.9/refined-look.png)

#### VM list
CPU and memory load, uptime and VM Tools version of every VM at a glance, with the columns each user picks.

![VM list](https://raw.githubusercontent.com/xenman-project/xenman/main/docs/releases/1.0.9/vm-list-columns.png)

#### Memory tab
A new memory bar per host with a scale below, and every VM listed by name and size.

![Memory tab](https://raw.githubusercontent.com/xenman-project/xenman/main/docs/releases/1.0.9/memory-tab.png)

#### Move virtual disks
A disk moves to another storage repository while the VM keeps running.

![Move Virtual Disk](https://raw.githubusercontent.com/xenman-project/xenman/main/docs/releases/1.0.9/move-disk.png)

### New
- **Rolling Pool Upgrade (experimental)** – upgrades a pool to a new XenServer version one host at a time, as in XenCenter, in automatic or manual mode.
- **Supplemental packs** – a driver or supplemental pack ISO can be installed on each host during the rolling pool upgrade.
- **IP addresses in the VM Network tab** – each network interface shows the addresses the guest reports, as in XenCenter.
- **Online updates for the appliance** – new XenMan releases are found on GitHub and installed with one click, in a Stable, Beta or Development channel.
- **Trusted certificates** – the appliance can trust the certificate authority of a firewall that inspects HTTPS.
- **VM list** – current CPU and memory load, uptime and VM Tools version of each VM, with search, host filter, sorting, and console and power buttons in every row. Shift selects several VMs at once.
- **Choose the VM list columns** – each user picks the columns to show, including the operating system.
- **VM Tools check** – the appliance looks up the newest VM Tools for Windows at XenServer (pvupdates.vmd.citrix.com) together with its own updates, and the VM list marks older ones.
- **Several authenticator apps** – each user can add and remove their own 2FA apps under Settings > Account, also for a new or lost phone.

### Security
- **Console recovery** – a password reset link requested before the recovery, or before the account's mail address changed, no longer works.
- **Unreadable accounts file** – if XenMan cannot read its user accounts, sign-in stays closed until the file is restored. It no longer starts over with the default administrator.
- **Entra ID sessions** – switching Entra ID off, or changing the tenant or app registration, ends its accounts' sessions for good.
- **Audit log** – failed requests without a sign-in are only counted above a limit, so they cannot push out older entries.
- **Console connections** – malformed requests and oversized messages can no longer block or stop XenMan.
- **Code scanning findings** – 2FA recovery codes drawn evenly, and address checks in the settings that no longer slow down on crafted input.
- **Console connection library** – updated to ws 8.23.4, which closes a denial of service by signed-in users (GHSA-37g9-w4hg-h9qr). Other bundled packages updated as well.

### Changed
- **Browser tab** – shows XenMan's own icon.
- **Update packages** – no longer carry the project's source files, tests and docs.

### Fixed
- **Install Updates dialog** – the buttons stay in view in pools with many hosts, and pre-check problems are shown first.
- **VM console after a restart** – the console window connects to the VM's new console instead of waiting to reconnect, as in XenCenter.
- **Sidebar width** – the memory figures of the hosts are no longer cut off.
- **VM memory** – VMs created in XenMan can be set to less memory later, as in XenCenter, and Settings changes the memory range of a running VM.

### Thank you
Many thanks to @valkyrelord-hue for testing XenMan and reporting problems.

Happy New Year to everyone who uses XenMan, and all the best for 2027!

## [1.0.8] - 2026-12-15

### Security
- **Sign-in and audit log** – oversized usernames can no longer fill the audit log or the memory of the login throttle (GHSA-9gmr-mp7r-p696, GHSA-6pwm-823j-7f3j).
- **Syslog forwarding** – control characters in audit fields can no longer forge messages over TCP (GHSA-ch29-qq8f-vcrq).
- **Console password recovery** – earlier sign-ins stay ended once a new password is set (GHSA-2q67-34h4-8p3c).
- **Removed pools** – open sessions on a removed pool end at once (GHSA-qq74-xxpg-h793).
- **Update packages** – the appliance updater accepts only plain files as package members (GHSA-vxfg-7cjw-hw56).
- **Node.js watch** – the release workflow accepts only plain version numbers from nodejs.org (GHSA-9gh4-32cr-rh2p).

### New
- **Performance alerts** – CPU, network, disk, memory and storage throughput alerts per VM, host and SR, as in XenCenter, with e-mail notifications per pool.

### Changed
- **Update e-mails** – a short summary of the result, with the full report attached as PDF.
- **Auto-Refresh** – on by default.

### Fixed
- **VM uptime** – shown again right after a VM restarts, without reloading the page.
- **Auto-Refresh setting** – kept for each user after signing in again.

## [1.0.7] - 2026-12-13

### Changed
- **Node.js 24.24.0** – a security release of Node.js (7 December 2026). XenMan 1.0.6 otherwise unchanged.

## [1.0.6] - 2026-12-03

### Highlights

#### Reworked settings
Appliance settings are organized in sections, and security settings are compact rows with dialogs.

![Security settings](https://raw.githubusercontent.com/xenman-project/xenman/main/docs/releases/1.0.6/security-settings.png)

### Changed
- **Appliance settings** – organized in sections: Overview, Updates, Network, Access, Date & Time and Certificate. The Overview shows what needs action.
- **Security Updates** – status first, with schedule, proxy and reminders as compact rows.
- **Security settings** – two-factor sign-in, inactivity timeout and Microsoft Entra ID as compact rows with dialogs.
- **Node.js 24.23.0** – the appliance runs the latest Node.js 24 release.

## [1.0.5] - 2026-11-27

### Highlights

#### Snapshot schedules
Hourly, daily or weekly VM snapshots per pool, keeping 1–10 snapshots.

![Snapshot schedules](https://raw.githubusercontent.com/xenman-project/xenman/main/docs/releases/1.0.5/snapshot-schedules.png)

#### Recent Tasks
A task panel in every view, including tasks started by XenCenter and other clients.

![Recent Tasks](https://raw.githubusercontent.com/xenman-project/xenman/main/docs/releases/1.0.5/recent-tasks.png)

#### Configure Updates
Update channel, automatic synchronization and proxy per pool.

![Configure Updates](https://raw.githubusercontent.com/xenman-project/xenman/main/docs/releases/1.0.5/configure-updates.png)

#### Bulk VM actions
Start, shut down or reboot several VMs at once.

![Bulk VM actions](https://raw.githubusercontent.com/xenman-project/xenman/main/docs/releases/1.0.5/bulk-vms.png)

#### VM Tools details
Virtualization mode and VM Tools and driver versions in the VM overview.

![VM Tools details](https://raw.githubusercontent.com/xenman-project/xenman/main/docs/releases/1.0.5/vm-tools.png)

### New
- **Microsoft Entra ID sign-in** – single sign-on with roles from Entra app roles. MFA is handled by Entra ID.
- **Single-host pools** – updates can shut down running VMs and start them again afterwards.
- **Update guidance** – tasks for full effectiveness and live patches are shown and can be performed.

### Fixed
- Updates on single-host pools were refused although all VMs were shut down (#8).
- A failed live patch went unnoticed. The required host restart is now shown.
- Snapshot schedules: "Take the first snapshots now" and "Run now" failed with "Fault".

### Security
Hardening from a security review:
- The XenServer session stays on the server and no longer reaches the browser.
- Host restart and shutdown are restricted to administrators. Operator SSH exports are limited to mounted file systems.
- CSRF protection, consoles closed when access ends, and fixes in the updater and user administration.
- Dependencies updated: nodemailer 10.3.1, ws 8.22.1.

### Changed
- Update screens use shorter, XenCenter-style wording.

## [1.0.4] - 2026-11-16

### Added
- **Pools at other sites: hosts behind NAT.** A pool reached only through NAT, such as a firewall's virtual IP, could be managed, but its consoles, performance graphs, imports and SSH exports failed: XenServer hands those out at the hosts' own management addresses, as XenCenter finds too. A pool can now be told where each of its hosts is reached: an address of its own, or one address with a port per host (`1.2.3.4:4431`). Switched on as **Hosts are behind NAT** when adding a pool or when editing it; off by default. The hosts' certificates are checked as before.
- **PVS-Accelerator**, as in XenCenter: a PVS tab per pool lists the VMs with their PVS site and read caching status, switches read caching on and off for selected VMs, and configures each PVS site's cache per server (memory or a storage repository, and its size), adds and removes sites and shows a site's PVS servers. A running VM's overview shows its PVS-Accelerator status. Needs the PVS-Accelerator licence; switching on and off is for operators and administrators, configuring for administrators. Unlike XenCenter, XenMan names the VMs it skips (no network interface 0, or already on), and setting a server to "Not configured" only removes its cache instead of putting one in memory.
- **iSCSI: scan the target**, as XenCenter's New Storage wizard does (#4): **Scan Target Host** lists the target's IQNs, and choosing one lists its LUNs, so neither has to be typed. Before anything is written, XenMan looks at what is on the LUN and asks, as XenCenter: **Reattach** the SR found there (a known detached SR gets its connections back; one from elsewhere is introduced to the pool), or **Format** the LUN for a new SR. A LUN an SR of the pool already uses is refused. The description is made from target, IQN and LUN unless switched off.
- **Two-factor sign-in** with an authenticator app (#5): under Settings > Account each user can turn on a code from Microsoft or Google Authenticator, 1Password and the like (TOTP), set up with a QR code drawn by XenMan itself. Ten recovery codes, each good once, cover a lost phone. Under Settings > Security an administrator can require it for administrators or for everyone; whoever it covers and has not set it up is asked to at the next sign-in, and can do nothing else until then. An administrator can reset a user's two-factor sign-in (Users), and on the appliance the console menu can turn it off for an administrator. Wrong codes count like wrong passwords; a code is good once; the key is stored encrypted, the recovery codes only as hashes. A password reset by mail leaves it on.
- **A new pool coordinator.** Putting the coordinator into maintenance mode now offers a new one, as XenCenter does: the other servers that are enabled and running, the first one chosen. Once the coordinator is empty, the chosen server takes over. Unlike XenCenter, **Keep as coordinator** can be chosen too, which leaves things as before. **Make Pool Coordinator** in a member server's menu makes it the coordinator straight away, with no VMs moved. A change is refused, in XenCenter's words, while a pool secret rotation is pending or HA is being switched on or off. XenMan connects to the pool again on its own afterwards. Administrators only.

### Fixed
- **Updates: an evacuation XenServer does not finish.** XenServer's host evacuation can hang with the host already empty (seen at 97 % for an hour after one migration failed). XenMan no longer waits out the full hour: once the host has been empty for 5 minutes, it cancels the evacuation and goes on.
- **Updates: a host XenServer keeps blocked.** When XenServer does not let go of a cancelled evacuation, it keeps the host marked as being evacuated and refuses every VM migration to it, even across the host's restart. XenMan now notices this instead of trying each VM four times: the update pauses, administrators get a mail ("attention needed"), and the update offers **Restart the coordinator's toolstack and continue**, which clears it. VMs keep running; tools connected to the pool lose their connection for about a minute.

### Changed
- A new iSCSI SR keeps its CHAP password as a XenServer secret, as XenCenter does, instead of in plain text in the SR's settings.
- When XenServer refuses something because an object is busy, XenMan now says which one and with what (for example "host "xs-01" is busy (evacuate)") instead of "Another operation is running on the pool".
- The audit log now also records a changed backup address and SSH port of a pool.

## [1.0.3] - 2026-11-11

### Security
- Node.js 24.22.3, a security release of Node.js (10 November 2026). XenMan 1.0.2 otherwise unchanged.

## [1.0.2] - 2026-11-11

### Added
- **Copy VM**: fast clone or full copy onto another storage repository of the pool, with XenCenter's checks for which SRs can take the copy.
- **Convert to Template**, and **Save as Template** for snapshots.
- **Import** of a VM from an XVA file, uploaded from the browser: home server, storage and network mapping as in XenCenter's import wizard; optionally started afterwards.
- **Virtual GPUs of a VM**: a GPU tab per VM to add and remove vGPUs or pass a whole GPU through, with XenCenter's rules for which types may share a VM and its notes on drivers, Remote Desktop and HA.
- **Storage repository commands** in the Storage tab: Repair, Detach, Forget, Destroy, Set as Default and Reclaim freed space, with XenCenter's checks and questions; Destroy also asks for the SR's name. Broken, detached and default SRs are marked.

### Changed
- Menu entries and buttons no longer end in "...".
- **Everyone signs in once more after this update**: sessions from before it are no longer accepted (see Security).

### Fixed
- Entering maintenance mode left VMs on the host when XenServer's evacuation found no plan (HOST_NOT_ENOUGH_FREE_MEMORY although memory was free). It now works as in XenCenter: WLB's evacuation recommendations are followed when WLB is on, and VMs WLB has no host for are migrated live one by one; without WLB, VMs are migrated live one by one when the evacuation fails; and the host leaves maintenance mode again if anything cannot be moved. The control domain memory dialog waits until the host is empty.
- Memory tab: no white band above the names of the VMs on wider screens.
- After a pool update (or anything else that restarts XenServer's toolstack) the browser kept the pool's old session: the pool still showed as connected but no longer updated, and tabs such as WLB showed SESSION_INVALID until the page was reloaded. XenMan now connects to the pool again by itself, with auto refresh on or off; the bell is no longer emptied meanwhile.
- A VM with a long name: the name is cut short (the full name on hover), and the buttons above the VM stay together in one row instead of the delete button dropping onto a line of its own.

### Security
- SSH export of VMs and disks: the export directory and UUID are validated and quoted before they reach the shell on the host. Previously a user allowed to export could run arbitrary commands there.
- **HTTPS only**: plain HTTP is redirected to HTTPS (on the appliance, port 80 to 443; in Docker, 3000 to 3001), HTTPS responses carry HSTS, and the session cookie is always Secure, HttpOnly and SameSite=Lax. Requests from the machine itself, and from a trusted proxy that received them over HTTPS (`XENMAN_TRUST_PROXY=1`, `X-Forwarded-Proto: https`), are left alone.
- **Consoles**: viewers can no longer open a console (it takes keyboard and mouse), checked in the API and in the console proxy; a host's control domain is only reachable as the host console, which is for administrators. The console proxy connects only to a console XenMan handed out on that session, instead of any address the browser names.
- **Sign-ins**: a session ends when it signs out, and all of an account's sessions when its password is changed or set by an administrator, a reset link is used, or the account is removed; a changed role counts at once. Administrators can sign a user out everywhere. Reset and invitation links sent before a new password no longer work.
- **Passwords**: at least 12 characters with a lowercase letter, an uppercase letter and a number; not containing the user name, and not one of the most common passwords. Existing passwords keep working until they are changed.
- Next.js 16.4.5 and sharp 0.35.5 fix their published advisories (WebSocket upgrade SSRF, image optimization).
- The generated TLS key and a PFX file are readable by XenMan alone.
- Invitation and password reset mails no longer take markup in a user name as HTML.
- No XenMan page can be put in a frame on another site, where a signed-in administrator could be made to click on it unseen; responses also carry `X-Content-Type-Options: nosniff` and `Referrer-Policy: same-origin`. Each server takes at most 1000 open connections (`XENMAN_MAX_CONNECTIONS`).

## [1.0.1] - 2026-11-06

### Added
- Releases are built by GitHub Actions: the appliance, the signed update package and a Docker image on `ghcr.io/xenman-project/xenman`.
- The public release key in `appliance/release-key.pub`, to verify update packages.

### Changed
- `docker-compose.yml` runs the published image instead of building it.
- README: screenshots, a shorter feature list, what is not included yet, and a note on how XenMan is built.

## [1.0.0] - 2026-11-05

First public release.

- Pools and hosts: several pools at once, maintenance mode, adding and removing servers, control domain memory, certificate pinning.
- VMs: create, start/stop, migrate, edit CPU, memory, disks, network and boot settings; browser console and RDP file.
- Memory, storage, networking (bonds, VLANs, management interface) and GPU tabs, following XenCenter.
- Host updates with mail notification, License Manager, Workload Balancing.
- Performance graphs, alerts, events and an audit log; Admin, Operator and Viewer roles.
- Appliance for XenServer with signed update packages.
