# Homeserver

Runs nextcloud, iobroker, influxdb and grafana in docker containers.

## Power Monitoring
The server monitors the power as shown below:

![SVG Image](images/PowerMonitoring.svg)

### tasmota (reads powermeter)
The powermeter is read via infra red by a microcontroller and sent to the network via mqtt and used by iobroker. 
The mqtt protocol has to be configured correctly.

This script has to be configured to read the powermeter:
```
>D
>B
=>sensor53 r
>M 1
+1,5,s,16,9600,DWS7420
1,77070100010800ff@1000,Energie,kWh,energy,4
1,77070100020800ff@1000,Lieferung,kWh,en_out,4
1,77070100100700ff@1,Leistung,W,power,2
1,7707010060320101@#,SID,,meter_id,0
#
```

### zappi (wallbox)

The ioBroker script `influxdb_export_zappi` (copy without the InfluxDB token: [iobroker_scripts/influxdb_export_zappi.js](iobroker_scripts/influxdb_export_zappi.js)) reads the zappi v2.1 from the myenergi cloud. It only reads and never sends commands to the zappi.

```
zappi -> myenergi cloud -> ioBroker script -+-> smarthome          (live, every 60 s)
                                            +-> smarthome-history  (15-min mean values, every 5 min)
```

* **Don't add the car to the consumption**: the zappi is behind the same powermeter as the house, so the total consumption already includes the car.
* **Values** (measurement `power`):

  | Bucket | Field | Content |
  |---|---|---|
  | `smarthome` | `chargingPower` | W |
  | `smarthome` | `chargeSessionkWh` | kWh of the current or last charge |
  | `smarthome` | `chargerMode` | 1 Fast, 2 Eco, 3 Eco+, 4 Stopped |
  | `smarthome` | `chargerPlugState` | 0 disconnected, 1 connected, 2 waiting for the car, 3 ready, 4 charging, 9 fault |
  | `smarthome-history` | `chargingPower`, tag `device=zappi` | mean W of the 15 minutes before the timestamp, kWh = W * 0.00025 |
  | `smarthome-history` | `chargedkWh15min`, tag `device=zappi` | kWh charged in the 15 minutes before the timestamp. Not a meter reading: use `sum()`, not `spread()` or `difference()`. Used by the dashboards, will replace `chargingPower` in this bucket ([plan](plans/zappi-energy-history.md)) |
  | `smarthome-history` | `chargedkWhEstimated`, tag `device=zappi` | part of `chargedkWh15min` that is estimated because the cloud had no data, 0 = measured. Already included, don't add it |

* **Login**: serial number of the hub and API key are in `env_files/myenergi.env` (`MYENERGI_HUB_SERIAL`, `MYENERGI_API_KEY`, not in git and not in the nightly backup). If the key is lost, create a new one at [myaccount.myenergi.com](https://myaccount.myenergi.com/) -> "myenergi products" -> "Advanced". A changed file only takes effect when the container is recreated (`docker compose up -d iobroker`).
* **Gaps**: if the cloud can't be reached or its live values are older than 5 minutes, nothing is written (a gap instead of a false 0). The script logs an error once, and once when it works again. The 15-min values of the current day are filled in afterwards, after a restart of the script those of the last 3 days.
* **Accuracy**: the cloud often has no data for some minutes. The mean of the existing minutes is used then. For gaps of 5 minutes or more, the script takes the energy from the session counter `chargeSessionkWh` (stored since 2026-12-28) before and after the gap. If there is no counter value and all 15 minutes are missing, there is no value, and the energy of the car is counted as house. For the gaps before 2026-12-28 the energy was estimated once from the smart meter (81 windows, 62.7 kWh).
* **The API is unofficial**, myenergi can change it at any time ([documentation of the community](https://github.com/twonk/MyEnergi-App-Api)). The rows of `cgi-jday` are in UTC and belong to the minute before their time.
* **Change the script**: in ioBroker (port 8081) -> Scripts, then update the copy in git. Never commit the token.

### Start a charge from Grafana

**Not in use yet** (2027-01-01): open steps in the [plan](plans/grafana-infinity-actions.md).

In the dashboard "Auto laden" you select the target SoC, the mode (Eco, Eco+ or Fast) and optionally a departure. The ioBroker script `wallbox_charge` (copy without the InfluxDB token: [iobroker_scripts/wallbox_charge.js](iobroker_scripts/wallbox_charge.js)) does the rest:

```
Grafana form -> Infinity data source "Wallbox" -> script wallbox_charge (port 8095, docker network only)
                                                    |-> adapter bluelink -> car: read the SoC, set the charge limit
                                                    |-> myenergi cloud  -> zappi: mode, smart boost
                                                    +-> InfluxDB, measurement "car"
```

* **Test mode**: with `const testMode = true;` at the top of the script it checks and logs everything, but never changes the car or the zappi. The messages in the dashboard then start with "TEST:".
* **Checks**: at the start and at the calculated end, with a departure also every 30 minutes in between, never more often. The car is woken up at most once per 30 minutes and only if its 12 V battery has at least 65 %.
* **Afterwards the zappi is in the mode Stopped.** The car doesn't charge the next time it is plugged in until a mode is selected.
* **The zappi must be unlocked** if it asks for a PIN. Without a departure the request is rejected, with a departure the script looks again every 30 minutes.
* **Stop a charge**: select "Stop" in the myenergi app. The script notices it at the next check and ends its plan. To stop everything, disable the script in ioBroker, cancel the smart boost in the myenergi app and check the charge limit in the Bluelink app.
* **Token** between Grafana and the script: `WALLBOX_TOKEN` in `env_files/wallbox.env` (not in git and not in the nightly backup), the same value is stored in the data source "Wallbox". A changed file only takes effect when the container is recreated.
* **Bluelink**: the adapter `bluelink` 3.1.37 has the login of the car and can also unlock it. Therefore the login of the ioBroker admin page must be switched on before the login data is entered. The Hyundai cloud is unofficial and can change at any time.
* **Values** (bucket `smarthome`, measurement `car`):

  | Field | Content |
  |---|---|
  | `soc`, `soc12V`, `chargeLimit` | %, timestamp = time reported by the car |
  | `chargeTarget`, `chargeModeRequested`, `chargeDeparture` | last request: %, 1 Fast / 2 Eco / 3 Eco+, ms since 1970 (0 = none) |
  | `chargePlannedkWh`, `chargeNextCheck` | calculated kWh, time of the next check in ms since 1970 (0 = no plan) |
  | `chargeResult` | text of the last message |

## Mounted folders

Everything outside these folders is lost when a container is recreated, e.g. by an upgrade. Checked on 2026-12-27: the running containers match the compose files, and all important data is on the host.

| Container | Host | Container path | Content | Status |
|---|---|---|---|---|
| nextcloud, cron-nc | `./nextcloud` | `/var/www/html` | program, apps, `config.php` | required, same in both containers |
| nextcloud, cron-nc | `/mnt/drive1/nc_data` | `/nc_data` | user files | required, same in both containers |
| mariadb | `/mnt/drive1/mysql` | `/var/lib/mysql` | databases | required |
| influxdb | `/mnt/drive1/influxdb` | `/var/lib/influxdb2` | measurements, users, tokens | required |
| influxdb | `./influxdb/config` | `/etc/influxdb2` | config of the `influx` command | required |
| iobroker | `./iobroker` | `/opt/iobroker` | js-controller, adapters, settings, scripts, backups | required |
| grafana | `./grafana/var` | `/var/lib/grafana` | `grafana.db` (dashboards, users, data sources), plugins | required |
| grafana | `./grafana/grafana.ini` | `/etc/grafana/grafana.ini` | config | required, could be read-only |
| pihole | `./etc-pihole` | `/etc/pihole` | settings, block lists, query history | required |
| jenkins | `./jenkins/jenkins_home` | `/var/jenkins_home` | jobs, plugins, credentials, tools | required |
| jenkins | `./pdf_editor` | `/pdf_editor` | the job deploys the website here | required |
| caddy | `./caddy/Caddyfile` | `/etc/caddy/Caddyfile` | config | required, could be read-only |
| caddy | `./caddy/data` | `/data` | https certificates | required |
| caddy | `./caddy/config` | `/config` | last active config | optional |
| caddy | `./pdf_editor` | `/pdf_editor` | website, built by jenkins | required, could be read-only |
| ddclient | `./ddclient/config` | `/config` | config | required |
| redis | anonymous docker volume | `/data` | Nextcloud cache, file locks and login sessions | **should be a named volume, see below** |

### Rules

* **`/mnt/drive1`**: these mounts use `create_host_path: false`. If the drive isn't mounted, mariadb, influxdb, nextcloud and cron-nc fail to start with `bind source path does not exist`, instead of starting with empty folders on the system disk. Mount the drive (`findmnt /mnt/drive1` must show it), then run `docker compose up -d`.
* **jenkins**: don't mount `/var/run/docker.sock`. It would give Jenkins full control over the host, and the `pdf_editor` job doesn't need it.

### Recommended changes

* **redis**: use a named volume instead of the anonymous one, so that it is clear what it belongs to and it is found again after `docker compose down`. If the data is lost, users only have to log in again.
  ```yaml
  services:
    redis:
      volumes:
        - redis_data:/data
  volumes:
    redis_data:
  ```
* **caddy, grafana**: append `:ro` to the mounts marked "could be read-only".

### Not mounted on purpose

* **iobroker**: linux packages. They come with the image; since `latest-v9` it no longer updates them on the first start. `/opt/userscripts` only contains the examples; mount it if own scripts are added.
* **jenkins**: npm cache and `libatomic1`. The job installs the package again in every build.
* **grafana**: `/etc/grafana/provisioning` is empty, because dashboards and data sources are stored in `grafana.db`.
* **pihole**: log files in `/var/log/pihole`. The query history is in `./etc-pihole`.
* **ddclient**: cache with the last ip address.

### Check the mounts

```bash
docker inspect -f '{{range .Mounts}}{{.Source}} -> {{.Destination}}{{println}}{{end}}' <container>
docker diff <container>   # files changed outside of the mounts
```

## Upgrading the containers

Upgrade one service at a time and check it before starting the next one. Run all commands from the repository folder.

| Service | Compose file | Back up first | Risk |
|---|---|---|---|
| [nextcloud + cron-nc](#upgrade-nextcloud--cron-nc) | `docker-compose.yaml` | database dump, `./nextcloud` | high |
| [mariadb](#upgrade-mariadb) | `docker-compose.yaml` | database dump, `/mnt/drive1/mysql` | high |
| [influxdb](#upgrade-influxdb) | `docker-compose.yaml` | `/mnt/drive1/influxdb`, `./influxdb/config`, API tokens | high |
| [iobroker](#upgrade-iobroker) | `docker-compose.yaml` | `./iobroker` | high |
| [grafana](#upgrade-grafana) | `docker-compose.yaml` | `./grafana` | medium |
| [pihole](#upgrade-pihole) | `pihole-compose.yaml` | `./etc-pihole` | medium |
| [jenkins](#upgrade-jenkins) | `cicd-compose.yaml` | `./jenkins` | medium |
| [caddy](#upgrade-caddy) | `docker-compose.yaml` | `./caddy` | low |
| [redis](#upgrade-redis) | `docker-compose.yaml` | nothing (cache and login sessions) | low |
| [ddclient](#upgrade-ddclient) | `docker-compose.yaml` | nothing (config is in git) | low |

### Check for updates

```bash
update_check/check_updates.py
```

* It only reads: nothing is pulled, restarted or changed. The versions come from the image registries.
* **Only LTS versions** are reported for mariadb and jenkins. The other projects have no LTS version, there the newest stable version is used (column `CHANNEL`).
* `pull`: the tag in the compose file already points to a newer image. `tag ...`: the tag in the compose file has to be changed.
* The rules per image are in `CHANNELS` at the top of the script. Add new images there, otherwise only their current tag is checked (`no rule`). New compose files must be added to `COMPOSE_FILES`.
* Exit code: 0 = up to date, 1 = updates available, 2 = a check failed.
* It needs `python3-yaml` and access to docker.
* `disk_scripts/check_disk.py` runs it every Sunday (cron job of root) and sends the result in its mail.

### Before every upgrade

* **Don't rely on the nightly backup alone.** `backup/backup.py` only saves `grafana`, `influxdb` (config only, not the data), `iobroker` and `nextcloud` (without user files). It doesn't save the MariaDB database, the InfluxDB data, `env_files`, `etc-pihole`, `jenkins` or `caddy`. The disk mirrors do copy the database files, but while the databases are running, so those copies may be inconsistent.
* **Never use `--remove-orphans`.** All three compose files share the project name `homeserver`, so it would delete the containers of the other files (e.g. pihole and jenkins).
* Read the release notes of the new version.
* Create a backup folder. The name must not start with `backup_`, otherwise `backup.py` counts it as one of its own backups and deletes it:
  ```bash
  BK=/mnt/drive1/backups/upgrade_$(date +%F)
  sudo install -d -m 700 -o "$USER" "$BK"
  cp -a docker-compose.yaml pihole-compose.yaml cicd-compose.yaml env_files "$BK"/
  ```
* Keep the old image, because tags like `latest` or `influxdb:2` move:
  ```bash
  S=grafana   # container name
  docker tag "$(docker inspect -f '{{.Image}}' $S)" rollback/$S:old
  ```

### Test on a copy first

Do this before major version upgrades of iobroker, nextcloud, mariadb and influxdb, while the live service is still running. For the other services a backup is enough, because a rollback is quick.

* **Use a copy of the real data**, an empty container hides most problems. Never mount the live folders. The copy must be in a folder that docker can see: `/tmp` doesn't work, the folder is empty in the container.
* **Isolate the container**: no published ports and `--network none`. Otherwise a second ioBroker would poll the modbus device and write duplicate values to influxdb.
* **Use the same settings** as in the compose file, except for network, ports and data paths.
* **Not covered**: everything that needs the network (MQTT, modbus, app updates). The checks after the upgrade are still necessary.
* **iobroker**: see [Upgrade iobroker](#upgrade-iobroker).
* **mariadb, influxdb**: don't copy the data folder while the database is running, the copy may be inconsistent. Load a dump (influxdb: `influx backup` / `influx restore`) into a test container with the **old** version, stop it, then start the new version on the same test folder.
* **nextcloud**: also needs a test mariadb (with the dump) and a test redis. Connect the three with a separate network (`docker network create --internal <name>`) instead of `--network none`. Never connect it to the live database or mount `/mnt/drive1/nc_data`.

### After every upgrade

* `docker ps`: the container is `Up` and its uptime keeps growing (no restart loop).
* `docker logs --since 10m <container>`: no repeated errors.
* Do the service-specific checks below.
* Commit the changed compose file.
* After a few days without problems: `docker rmi rollback/<container>:old` and delete the backup folder.

### Open cleanup (iobroker v8 -> v9)

Delete by **2026-12-31** at the latest, if iobroker has run without problems. Then remove this section. The backup folder contains a copy of `env_files` (passwords and tokens) and is on the system disk, so don't keep it longer.

| What | Why it exists |
|---|---|
| `/home/pavillon/upgrade_2026-12-27_iobroker-v9/` | v8 data (`iobroker.tar`), config copies, `env_files` |
| images `rollback/iobroker:old`, `buanet/iobroker:latest-v8` | rollback to v8 (same image) |
| image `buanet/iobroker:latest-v7` | old version |
| image `buanet/iobroker:latest-v10` | only tested, v10 is skipped |

```bash
rm -rf /home/pavillon/upgrade_2026-12-27_iobroker-v9   # no rollback to v8 after this
docker rmi rollback/iobroker:old buanet/iobroker:latest-v7 buanet/iobroker:latest-v8 buanet/iobroker:latest-v10
```

Keep `buanet/iobroker:latest-v11` (in use), `buanet/iobroker:latest-v9` (rollback, see next section) and `./iobroker/backups`.

### Open cleanup (iobroker js-controller 7, v11 and adapters)

Delete by **2027-01-07** at the latest, if iobroker has run without problems. Then remove this section. The first two folders also contain a copy of `env_files`.

```bash
rm -rf /home/pavillon/upgrade_2026-12-28_iobroker-js7   # no rollback to js-controller 5 after this
rm -rf /home/pavillon/upgrade_2026-12-28_iobroker-v11   # no rollback to v9 after this
docker rmi buanet/iobroker:latest-v9
rm -rf /home/pavillon/upgrade_2026-12-28_iobroker-adapters   # state before the remaining adapter updates (step 3)
rm -rf /home/pavillon/upgrade_2026-12-28_iobroker-zappi   # state before the zappi script, also contains the old dashboards
rm -rf /home/pavillon/upgrade_2026-12-28_zappi-energy   # only after plans/zappi-energy-history.md is finished; contains the InfluxDB token
```

### Rollback

* Stop the service: `docker compose stop <service>`
* Move the new data folder away and restore the one from the backup. Changing only the image is often not enough, because older versions usually can't read data that a newer version has migrated.
* Set `image: rollback/<container>:old` (or the old version tag) in the compose file and run `docker compose up -d <service>`.
* For pihole and jenkins add `-f pihole-compose.yaml` / `-f cicd-compose.yaml` after `docker compose`.

### Upgrade nextcloud + cron-nc

* **Rules**
  * Only one major version at a time (33 -> 34 -> 35). The container refuses to start if a version is skipped.
  * `nextcloud` and `cron-nc` must always have the same tag.
  * Check that the new version supports the installed MariaDB version ([system requirements](https://docs.nextcloud.com/server/latest/admin_manual/installation/system_requirements.html), select the version there).
* **Backup** (the user files in `/mnt/drive1/nc_data` are too big for this; check that the weekly mirror on `/mnt/drive2` is recent)
  ```bash
  docker compose stop cron-nc nextcloud
  docker exec mariadb sh -c 'mariadb-dump --single-transaction --no-tablespaces -u"$MARIADB_USER" -p"$MARIADB_PASSWORD" "$MARIADB_DATABASE"' > "$BK/nextcloud.sql"
  tail -n 1 "$BK/nextcloud.sql"   # must be "-- Dump completed on ..."
  sudo tar czf "$BK/nextcloud.tgz" nextcloud
  ```
* **Upgrade**
  * Change the tag of `nextcloud` **and** `cron-nc` in `docker-compose.yaml`.
  ```bash
  docker compose pull nextcloud cron-nc
  docker compose up -d nextcloud
  docker logs -f nextcloud        # wait until the upgrade is finished and apache has started
  docker compose up -d cron-nc
  docker exec -u www-data nextcloud php occ db:add-missing-indices
  docker exec -u www-data nextcloud php occ app:update --all
  ```
* **Check**
  * `docker exec -u www-data nextcloud php occ status` shows the new version, `maintenance: false` and `needsDbUpgrade: false`.
  * `docker exec -u www-data nextcloud php occ setupchecks` shows no errors, and "Cron last run" is only a few minutes old.
  * `docker exec -u www-data nextcloud php occ app:list`: needed apps (e.g. `groupfolders`) are still enabled. Incompatible apps get disabled by the upgrade.
  * Log in via https, open a file, upload a file, sync a client.
* **Rollback**: restore `./nextcloud` **and** the database:
  ```bash
  docker exec -i mariadb sh -c 'mariadb -u"$MARIADB_USER" -p"$MARIADB_PASSWORD" "$MARIADB_DATABASE"' < "$BK/nextcloud.sql"
  ```

### Upgrade mariadb

* **Rules**
  * Prefer LTS versions that the installed Nextcloud version supports.
  * `MARIADB_AUTO_UPGRADE=1` must be set (it is, in `env_files/mariadb.env`). It upgrades the system tables on the first start.
  * Don't start an older version on upgraded data. Going back means restoring the backup.
* **Backup**
  ```bash
  docker compose stop cron-nc nextcloud
  docker exec mariadb sh -c 'mariadb-dump --single-transaction --no-tablespaces -u"$MARIADB_USER" -p"$MARIADB_PASSWORD" "$MARIADB_DATABASE"' > "$BK/nextcloud.sql"
  tail -n 1 "$BK/nextcloud.sql"   # must be "-- Dump completed on ..."
  docker compose stop -t 120 mariadb   # a clean shutdown is required for the upgrade
  sudo cp -a /mnt/drive1/mysql "$BK/mysql"
  ```
* **Upgrade**
  * Change the tag in `docker-compose.yaml`.
  ```bash
  docker compose pull mariadb
  docker compose up -d mariadb
  docker logs -f mariadb          # wait for "ready for connections"
  docker compose up -d nextcloud cron-nc
  ```
* **Check**
  * `docker exec mariadb healthcheck.sh --connect --innodb_initialized && echo ok`
  * `docker exec mariadb mariadb --version` and `docker exec mariadb cat /var/lib/mysql/mariadb_upgrade_info` show the same new version.
  * `docker exec -u www-data nextcloud php occ status` works, and login to Nextcloud works.

### Upgrade influxdb

* **Rules**
  * Stay on `influxdb:2`. `latest` is InfluxDB 3, a different product generation and not a simple upgrade.
  * `influxdb:2` is a moving tag: a `pull` can jump several minor versions. Read the [release notes](https://docs.influxdata.com/influxdb/v2/reference/release-notes/influxdb/).
  * From 2.9 on, API tokens are only stored as hashes. Before upgrading from an older version, save all tokens that are still needed in plain text. Going back to a version before 2.8 afterwards deletes all tokens, so a rollback needs the data backup.
* **Backup** (measurements are lost while influxdb is stopped)
  ```bash
  docker exec influxdb sh -c 'influx auth list -t "$INFLUXDB_API_TOKEN"' > "$BK/influx-tokens.txt"
  docker compose pull influxdb    # before the stop, keeps the downtime short
  docker compose stop -t 60 influxdb
  sudo cp -a /mnt/drive1/influxdb "$BK/influxdb-data"
  sudo cp -a influxdb/config "$BK/influxdb-config"
  ```
* **Upgrade**
  ```bash
  docker compose up -d influxdb
  ```
* **Check**
  * `docker exec influxdb influxd version` shows the new version and `docker exec influxdb influx ping` returns `OK`.
  * All buckets are there (`smarthome`, `smarthome-history`, ...): `docker exec influxdb sh -c 'influx bucket list -t "$INFLUXDB_API_TOKEN"'`
  * New values from ioBroker arrive (the result must not be empty):
    ```bash
    docker exec influxdb sh -c 'influx query --org tino -t "$INFLUXDB_API_TOKEN" "from(bucket:\"smarthome\") |> range(start:-10m) |> count()"'
    ```
  * The Grafana dashboards show old and new data.

### Upgrade iobroker

* **Rules**
  * The image only provides the base system and Node.js. js-controller and the adapters live in `./iobroker` and are updated separately (adapters in the admin interface, port 8081).
  * A new image major version (`latest-v11` -> ...) usually brings a new Node.js version, which older adapters may not support. Update the adapters first, as far as they support the old Node.js version, and read the [image docs](https://docs.buanet.de/iobroker-docker-image/docs/).
  * Don't use the `latest` tag.
  * `OFFLINE_MODE=true` is no longer needed since `latest-v9`. Only for a rollback to `latest-v8` it has to be added again (`environment`), otherwise the container restarts endlessly, because the nodesource repository for Node.js 18 on Debian 11 is gone (404).
  * `latest-v9` replaces `./iobroker/iobroker` with its own version on the first start. That version is not tested with `latest-v8` (which already failed with `#!/usr/bin/bash` as the first line), so for a rollback restore the whole `./iobroker` folder from the backup.
  * Adapters and js-controller depend on the Node.js version of the image, see [plan](#plan-iobroker-updates).
  * Don't use `iobroker upgrade self` or `maintenance upgrade` before step 3 of the [plan](#plan-iobroker-updates): they install the newest js-controller.
  * With a new Node.js version the compiled modules must be rebuilt, otherwise they don't load. Do this while ioBroker is stopped, with the new image (first in the test copy, then live):
    ```bash
    D=$PWD/iobroker   # for the test: D=$BK/test/iobroker
    docker run --rm --network homeserver_default --user iobroker -e HOME=/home/iobroker -w /opt/iobroker \
      -v "$D:/opt/iobroker" --entrypoint npm buanet/iobroker:$TAG rebuild diskusage unix-dgram ssh2 cpu-features
    ```
    `homeserver_default` is needed because containers in the default docker network have no DNS. This only runs npm, ioBroker isn't started.
* **Test on a copy** ([why and rules](#test-on-a-copy-first))
  ```bash
  TAG=latest-v12   # new version
  mkdir "${BK:?}/test" && cp -a iobroker "$BK/test/"
  rm -f "${BK:?}"/test/iobroker/log/*   # only the copy, so that the log starts empty
  docker pull buanet/iobroker:$TAG   # if Node.js changes, rebuild the modules in the copy now (see rules)
  docker run -d --name iobroker-test --network none --hostname iobroker \
    -v "$BK/test/iobroker:/opt/iobroker" buanet/iobroker:$TAG
  timeout 180 sh -c 'until docker logs iobroker-test 2>&1 | grep -q "Step 5 of 5"; do sleep 2; done'; sleep 40   # adapters start one by one
  docker ps -a --filter name=iobroker-test             # must be "Up", not "Exited"
  docker logs --tail 30 iobroker-test                  # must reach "Step 5 of 5"
  grep -hE 'started with pid|error|warn' "$BK"/test/iobroker/log/iobroker.2*.log
  ```
  * Every enabled adapter must be `started with pid`. Network errors (`EAI_AGAIN`, `ENETUNREACH`) are expected.
  * Clean up: `docker rm -f iobroker-test && rm -rf "${BK:?}/test"`
* **Backup**
  ```bash
  docker exec iobroker bash /opt/iobroker/iobroker backup   # saved in ./iobroker/backups
  docker exec iobroker bash /opt/iobroker/iobroker list instances > "$BK/iobroker-instances.txt"
  docker compose stop -t 60 iobroker
  sudo tar czf "$BK/iobroker.tgz" iobroker
  ```
* **Upgrade**
  * Change the tag in `docker-compose.yaml`.
  ```bash
  docker compose pull iobroker      # if Node.js changes, rebuild the modules now (see rules)
  docker compose up -d iobroker
  docker logs -f iobroker         # the first start can take several minutes
  ```
  * If adapters don't start: reinstall them in the admin interface. If that doesn't help, start with an empty `./iobroker` folder and restore the ioBroker backup (see image docs).
* **Check**
  * `docker ps` shows `healthy`.
  * `docker exec iobroker bash /opt/iobroker/iobroker list instances`: the same instances are enabled as in `iobroker-instances.txt`.
  * In the admin interface all instances are green and the log has no new errors.
  * MQTT devices are connected (sonoff port 1883, shelly port 1882) and the powermeter values change.
  * New values arrive in influxdb (see query above).

#### Plan: iobroker updates

Status 2026-12-28, after step 2: image `latest-v11` (v11.1.0, Node.js 22), js-controller 7.2.5, admin 8.3.27, backitup 4.0.3, javascript 9.3.1. Do the steps in this order and let each one run for a few days before the next. Remove this section when everything is done.

| Step | What | Tested on a copy |
|---|---|---|
| 1 | js-controller 7.2.5, admin 7.9.13, javascript 9.3.1 | **done on 2026-12-28** |
| 2 | image `latest-v11` (Node.js 22), v10 skipped | **done on 2026-12-28** |
| 3 | all adapters and js-controller to the current stable version | no |

**Steps 1 and 2 (done)**

* All instances run without errors, the devices are connected and new values arrive in influxdb. Power values were missing for about 3 minutes in each step.
* `@iobroker/adapter-core@3.4.1` is installed in `./iobroker`, because js-controller 7.2.2 or newer needs it. If it is missing, admin installs it by itself at its start. Don't install or update adapters while this is running, otherwise the two installations overwrite each other.

Rollback, possible until the backups are deleted. Set `image: buanet/iobroker:latest-v9` in `docker-compose.yaml`, then:
```bash
BK=/home/pavillon/upgrade_2026-12-28_iobroker-v11   # state before step 2; before step 1: ..._iobroker-js7
docker compose stop -t 60 iobroker
mv iobroker "$BK/iobroker-failed" && tar xf "$BK/iobroker.tar"
docker compose up -d iobroker
```
Don't restore an ioBroker backup (`./iobroker/backups`) that was created with js-controller 7 in an older version, this isn't supported.

**Step 3: newest adapters**

* Test on a copy first, these are big jumps (e.g. shelly 6 -> 12, modbus 5 -> 9, javascript 9 -> 10). The copy needs internet access for this: first disable modbus, influxdb and the export scripts in it, otherwise it disturbs the live system.
* Order: admin, then the other adapters one at a time, then js-controller 8.

### Upgrade grafana

* **Rules**
  * Read the [upgrade guide](https://grafana.com/docs/grafana/latest/upgrade-guide/) for breaking changes, especially for major versions.
  * Update the plugins before upgrading Grafana. The versions of `yesoreyeram-infinity-datasource` and `volkovlabs-form-panel` are pinned in `grafana/grafana.ini` (`preinstall`), raise them by hand. They are installed at the start of Grafana.
* **Backup**
  ```bash
  docker compose stop grafana
  sudo tar czf "$BK/grafana.tgz" grafana
  ```
* **Upgrade**
  * Change the tag in `docker-compose.yaml`.
  ```bash
  docker compose pull grafana
  docker compose up -d grafana
  ```
* **Check**
  * `curl -s localhost:3000/api/health` shows `"database": "ok"` and the new version.
  * `docker logs --since 10m grafana` shows no migration or plugin errors.
  * Login works, the dashboards show data, and the InfluxDB data source passes "Save & test".
  * The form in "Auto laden" still works: send a request while the car isn't plugged in, "Letzte Meldung" must show a new message.

### Upgrade pihole

* **Rules**
  * While pihole is down, devices that use it have no DNS. Pull the new image before stopping it.
  * `pihole -up` doesn't work in the container.
* **Backup**
  * Change the tag in `pihole-compose.yaml` first, so that the new image can be pulled.
  ```bash
  docker compose -f pihole-compose.yaml pull
  docker compose -f pihole-compose.yaml stop
  sudo tar czf "$BK/etc-pihole.tgz" etc-pihole
  ```
* **Upgrade**
  ```bash
  docker compose -f pihole-compose.yaml up -d
  ```
* **Check**
  * `docker ps` shows `healthy`, and `docker exec pihole pihole -v` shows the new versions.
  * `docker exec pihole pihole status`: FTL is listening and blocking is enabled.
  * `dig +short @127.0.0.1 example.com` returns an ip address.
  * The web interface (port 85) works, and the settings and block lists are still there.

### Upgrade jenkins

* **Rules**
  * Stay on the `lts` tag. It is a moving tag, so a `pull` is enough.
  * Make sure no build is running.
* **Backup**
  ```bash
  docker compose -f cicd-compose.yaml stop -t 60
  sudo tar czf "$BK/jenkins.tgz" jenkins
  ```
* **Upgrade**
  ```bash
  docker compose -f cicd-compose.yaml pull
  docker compose -f cicd-compose.yaml up -d
  ```
  * Then update the plugins: Manage Jenkins -> Plugins.
* **Check**
  * `curl -sI localhost:8088/login | grep -i x-jenkins` shows the new version.
  * Manage Jenkins shows no plugin errors.
  * Run the `pdf_editor` job once. It must also start from a GitHub push (webhook via caddy).

### Upgrade caddy

* **Backup** (contains the https certificates; if lost, caddy requests new ones)
  ```bash
  sudo tar czf "$BK/caddy.tgz" caddy
  ```
* **Upgrade** (moving `latest` tag; all websites are offline for a few seconds)
  ```bash
  docker compose pull caddy
  docker compose up -d caddy
  ```
* **Check**
  * `docker exec caddy caddy version` shows the new version.
  * `docker exec caddy caddy validate --config /etc/caddy/Caddyfile` ends with `Valid configuration`.
  * `docker logs --since 10m caddy` shows no certificate or cloudflare errors.
  * Nextcloud and Grafana open via https, and the pdf editor opens on port 5555.

### Upgrade redis

* **Backup**: not needed, it only holds the Nextcloud cache, file locks and login sessions. If the data is lost, users have to log in again.
* **Upgrade** (moving `alpine` tag)
  ```bash
  docker compose stop cron-nc nextcloud
  docker compose pull redis
  docker compose up -d redis
  docker compose up -d nextcloud cron-nc
  ```
* **Check**
  * `docker exec redis redis-cli ping` returns `PONG`.
  * `docker exec redis redis-cli dbsize` is greater than 0 after opening Nextcloud.

### Upgrade ddclient

* **Backup**: not needed, `ddclient/config/ddclient.conf` is in git and the token is in `env_files/global.env`.
* **Upgrade** (moving `latest` tag)
  ```bash
  docker compose pull ddclient
  docker compose up -d ddclient
  ```
* **Check**
  * `docker logs --since 10m ddclient` shows no errors. `SUCCESS: ... IPv4 address set to ...` only appears when the ip address has changed.
  * The A record in Cloudflare matches the public ip address of the router.

## Installation and configuration

### Hostname / ip address
The ip address has to be set in following places:
* pihole web interface (port 85) -> setting -> local dns -> new entry (homeserver:192.168.178.???)
* tasmota mqtt config
* router: fixed ip address for the server, and local DNS server (see [DNS](#dns))
* shelly mqtt config

### DNS

Pihole is the DNS server of the home network and runs on this server (port 53). The address of the DNS server is **only set in the router** (`192.168.178.1`), which sends it to all devices via DHCP. The server itself gets it the same way (NetworkManager, no own DNS setting).

Settings in the router (FRITZ!Box, the menu names can differ between versions):
* Home Network -> Network -> edit the server -> always assign the same IPv4 address. Otherwise the address can change and the DNS server is wrong.
* Home Network -> Network -> Network Settings -> IPv4 settings -> Local DNS server: ip address of the server.

Devices use the new setting after they reconnect. The router also announces itself as DNS server via IPv6. Devices that use it may bypass the blocking of pihole.

**Check** (on the server)
```bash
ip -4 -br addr show eno1               # ip address of the server
resolvectl dns eno1                    # the first address must be the same
dig +short @<ip address> example.com   # must return an ip address
```

If the address is wrong, every DNS lookup on the server takes about 3 seconds longer.

**Open (2026-12-28)**: the router still sends `192.168.178.42`, where no device answers. The server has `192.168.178.68`. Remove this paragraph when it is corrected.

### Pihole

Only the local ip address (see above).

### Nextcloud

#### Update

See [Upgrade nextcloud + cron-nc](#upgrade-nextcloud--cron-nc).

### MariaDB

#### Update

See [Upgrade mariadb](#upgrade-mariadb).

### cronjobs
cronjobs must run contained in installation folder.

`disk_scripts/check_disk.py` sends a mail every week with the state of the disks and the available [docker updates](#check-for-updates). It reads the Gmail app password from `env_files/check_disk.env` (`SMTP_PASSWORD=...`, not in git).

### fstab
fstab entries must be added to the fstab file on the host to mount the drives correctly.

### https

The domain is hosted by cloudflare. For https to work the go to Cloudflare -> SSL -> Overview -> Configure SSL/TLS Encryption -> Set mode to Full or Full (Strict).

#### Error message: Page isn't redirected properly
Follow steps above in cloudflare and make sure the caddyfile contains following sections:
```caddyfile
{
    # Set the ACME DNS challenge provider to use Cloudflare for all sites
    acme_dns cloudflare <dns api token>
}

...

example.org { ... }
```

### grafana

`grafana/dashboards/` holds exports of all dashboards: "Batterie Simulation", "Strom heute", "Strom Historie" (these three have input boxes for the prices), "System Stats" and "Auto laden" ([start a charge](#start-a-charge-from-grafana), not imported yet). Grafana uses its own copy in `grafana.db`, so export a dashboard again after changing it in Grafana.

#### Dashboard "Batterie Simulation"

[grafana/dashboards/batterie-simulation.json](grafana/dashboards/batterie-simulation.json) simulates a battery with the measured grid power, to see if buying one makes sense. It only reads `smarthome-history`. Prices, capacity, power and efficiency can be changed at the top of the dashboard.

* **Import**: Dashboards -> New -> Import -> upload the file. Changes made in Grafana are only saved in `grafana.db`; export the dashboard again to update the file.
* **Period**: select a whole year, otherwise the savings per year and the payback time are wrong, because summer and winter differ a lot.
* **Accuracy**: the model uses one charge cycle per day. For 2025 and 2026 the savings are 1-2 % lower than in a step-by-step simulation.
* **Don't query long periods of the bucket `smarthome`** (one value every 10 s): this can use up the memory of the server. Use `smarthome-history` (15 min mean values).

#### Dashboard "Strom heute"

The row "EV Wallbox" shows the charging power, the car energy of today, the house consumption without the car, the plug state and the mode. In the chart "Leistung" the car is a part of "Verbrauch brutto". The charging power only comes once per minute, so the house consumption is wrong for a moment when a charge starts or ends.

#### Dashboard "Strom Historie"

[grafana/dashboards/strom-historie.json](grafana/dashboards/strom-historie.json) shows consumption, production, import, export, autarky and money per hour, day, week, month or year.

* **Buttons**: "Zeitraum" sets the period and a matching interval, "Intervall" only changes the interval. They are links in two text panels and contain the uid of the dashboard, so adapt them if it is copied.
* **One query for all charts**: the panel "Verbrauch" loads the values per interval, the other charts and the table reuse its result (data source `-- Dashboard --`). The tile "Verbrauch brutto" does the same for the totals. Don't delete these two panels.
* **Calculation**: energy is the difference of the meter readings (`importedkWh`, `exportedkWh`, `totalProducedkWh`), only the carport ("Balkon") is calculated from its power. The values in `smarthome-history` belong to the 15 minutes before their timestamp, therefore the windows are shifted by 15 minutes.
* **Car**: house = total consumption - car. The car energy is `chargedkWh15min`, including the estimated values for gaps. The solar share is an estimate from the 15-min values: the house uses the solar power first, so grid share of the car = min(car, grid import). The cost only contains the grid share, solar power counts as 0 €. Periods without zappi values count as 0.
* **Measurement gaps**: the energy of a gap is counted in the interval in which the measurement continues, so single days can be too high or even negative. Months and years are hardly affected.

### influxdb

#### setup

The API-TOKEN needs to be added to the environment variables under `/etc/environment`.

#### manipulate data
```
// Daten ändern in bestimmten Zeitraum

import "date"

option startTime = date.time(t: 2024-09-30T03:00:00Z)
option stopTime = date.time(t: 2024-10-05T12:00:00Z)

from(bucket: "smarthome")
  |> range(start: startTime, stop: stopTime)
  |> filter(fn: (r) => r["_measurement"] == "power")
  |> filter(fn: (r) => r["_field"] == "power")
  |> map(fn: (r) => ({ r with _value: 300 }))
  |> to(bucket: "test")
  
// Daten löschen in bestimmten Zeitraum

influx delete --org tino --bucket smarthome-history   --start '2024-10-05T13:00:00Z'   --stop '2024-10-06T20:00:00Z' --predicate '_measurement="power" AND device="smartmeter" AND _value=0' --token <api_token>
```