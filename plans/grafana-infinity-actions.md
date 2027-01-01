# TODO - Plan: start charging the Ioniq 5 from Grafana, depending on its SoC

Status 2027-01-01: **TODO**, continue with step 1. Everything is written and tested with a simulated car and wallbox. **Nothing is live yet and no command was sent to the car or the zappi**, see [Results of 2027-01-01](#results-of-2027-01-01).

**Everything except this plan is on the local branch `wallbox-charge`**, so that `main` stays like the live server: the script `iobroker_scripts/wallbox_charge.js`, the dashboard `grafana/dashboards/auto-laden.json` and the changes to `README.md`, `docker-compose.yaml` and `grafana/grafana.ini`. Show it with `git diff main...wallbox-charge` (three dots), merge it in step 3 before recreating iobroker.

In a **new dashboard "Auto laden"** you select the target SoC with a slider and the mode Eco, Eco+ or Fast, and optionally enter a departure time (e.g. tomorrow 11:40).

* **Eco, Eco+**: charge with solar surplus as far as possible. With a departure, full power is only used if the target can't be reached in time otherwise, and as late as possible.
* **Fast**: full power immediately up to the target, no departure needed.

The script checks at the start and at the calculated end, with a departure also every 30 minutes in between. At the end it stops the charge, or continues if more than 3 % are missing.

```
Grafana form (target %, mode, departure)
   | Infinity data source, docker network only
   v
ioBroker script "wallbox_charge" <-- SoC ------------ adapter "bluelink" <-- Hyundai cloud <-- car
   |                             --- charge limit --> adapter "bluelink" --> Hyundai cloud --> car
   | mode + smart boost (kWh, ready by)
   v
myenergi cloud -> zappi
```

## Given by the user

* Ioniq 5 with 77.4 kWh, the Bluelink app works and shows the SoC.
* Charging power: Fast 10.8 kW, Eco and Eco+ at most 3.5 kW.
* Target SoC: slider with fixed values, default 80 %.
* Mode: Eco, Eco+ or Fast as a selectable option. With Eco and Eco+, full power is only used if it is necessary for the departure.
* Departure: date and time at which the car must have the target, optional. Fast works without it and charges up to the limit.
* Check at the start and at the calculated end. To meet the departure better, the script may check every 30 minutes, **never more often**.
* Stop when the calculated energy should be charged. Check before stopping, and only continue if the SoC is more than 3 % below the target.
* After the charge the zappi stays in the mode Stopped.
* A new dashboard. The existing dashboards stay as they are.

## Decisions

### Where the program runs: in the iobroker container

| Place | Verdict |
|---|---|
| Script in the `javascript` adapter | **chosen**: runs already, has the zappi login (`MYENERGI_*`), can read the SoC directly and is in the same docker network as grafana. No new container and no open port |
| Service on the host (systemd) | no: one more thing to maintain, needs the zappi login and the SoC a second time |
| Own container | no: same disadvantages |
| evcc | no: has Hyundai, but no zappi template in its repository (checked on 2026-12-31) |

`wallbox_charge` is a new script. `influxdb_export_zappi` stays read-only, so an error in the new script can't stop the recording.

### How the SoC is read: ioBroker adapter `bluelink`

The zappi doesn't know the SoC, the normal AC charging cable doesn't transmit it.

| Route | Verdict |
|---|---|
| [ioBroker.bluelink](https://github.com/Newan/ioBroker.bluelink) 3.1.37 | **chosen**: login with e-mail and password, supports the Ioniq 5, works with the installed Node.js 22, js-controller 7 and admin 8 |
| [hyundai_kia_connect_api](https://github.com/Hyundai-Kia-Connect/hyundai_kia_connect_api) (Python) | fallback: same cloud, but needs an own program |
| OBD dongle in the car | fallback without the cloud: needs hardware and can drain the 12 V battery |
| Type in the SoC in Grafana | fallback if the cloud fails, the rest of the plan stays the same |

* **Use 3.1.37, not the "stable" 3.1.34**: the login for Europe was repaired in 3.1.35 to 3.1.37.
* **The cloud is unofficial.** Hyundai blocked the old login in August 2026, this can happen again.

### How the charge is started and stopped: zappi mode + charge limit in the car

| Part | Who does it | How |
|---|---|---|
| Charge with solar surplus or full power | the zappi | mode: `/cgi-zappi-mode-Z<serial>-<mode>-0-0-0000` |
| Be ready in time | the zappi | smart boost: `/cgi-zappi-mode-Z<serial>-0-11-<kWh>-<HHMM>` |
| Stop at the calculated end | the script | check the SoC, then set the zappi to Stopped (mode 4) |
| Never charge above the target | the car | the script sets its AC charge limit to the target (`control.charge_limit_slow`) |

The limit in the car is the safety net: if the server or the internet fails, the script can't stop the charge, but the car stops by itself at the target.

| Selection | Mode | Without departure | With departure |
|---|---|---|---|
| Eco+ | 3 | only solar surplus, 1.4 to 3.5 kW. Can take days or not reach the target, especially in winter | solar surplus, full power as late as possible if necessary |
| Eco | 2 | starts immediately, 1.4 to 3.5 kW depending on the sun. The part without sun comes from the grid | the same, full power only if this is too slow |
| Fast | 1 | 10.8 kW up to the target | the same, the departure is ignored |

**Charging power**

| | Power | SoC per hour | 40 % -> 80 % (33 kWh) |
|---|---|---|---|
| Fast, boost, smart boost | 10.8 kW | about 13 % | about 3 hours |
| Eco, Eco+ at most | 3.5 kW | about 4 % | at least 9.5 hours |
| Eco without sun (minimum with one phase) | about 1.4 kW | less than 2 % | about 24 hours |

* 3.5 kW is less than the minimum for three phases (4.2 kW), so Eco and Eco+ charge with one phase. The 1.4 kW follow from this and aren't measured.
* According to [myenergi](https://support.myenergi.com/hc/en-gb/articles/5780558509201), Fast **and boosts** always use all three phases. So the smart boost should reach 10.8 kW, although it runs in Eco or Eco+. This is tested in step 2.
* The losses are probably higher with one phase than with three, so correct the 0.9 for both separately.

**Calculated energy and end**

* kWh = (target - SoC) / 100 * 74 / 0.9. 74 kWh usable and 0.9 for the losses are assumptions, correct them after some charges. No reserve, because the check at the end finds out if something is missing.
* Example 40 % -> 80 %: 33 kWh.

| Case | Calculated end |
|---|---|
| Fast | start + kWh / 10.8 kW. Example: about 3 hours |
| Eco, Eco+ with departure | departure - 30 minutes, for targets above 80 % - 60 minutes. This leaves time for at least one more check and to charge the rest |
| Eco, Eco+ without departure | not known, because it depends on the sun. The script uses the earliest possible end: now + missing kWh / 3.5 kW, in the example 9.5 hours. If the kWh aren't charged by then, it calculates the next one |

**Smart boost** (only Eco and Eco+ with a departure)

* The zappi measures the charging power of the car and starts full power at the latest possible time. If enough kWh were already charged, it doesn't start at all. It does this by itself, without the server.
* The kWh count for the **whole session**, so the script sends: already charged in this session (`che`) + calculated kWh.
* Example: 40 % -> 80 %, departure 11:40: 33 kWh ready by 11:10. Full power (10.8 kW) starts at about 8:05 if there was no sun before.
* It only knows a time, no date. If the departure is more than 23 hours away, the script sends it later. The server must be running then.
* It can't be changed while it is active: cancel it first (`-0-2-0-0000`), then send it again. To avoid interruptions, only do this if the kWh differ by more than 3.
* **Fallback** if it doesn't start or only charges with 3.5 kW: the script notices this at the next check and switches to Fast. That is at most 30 minutes too late, which the 30 minutes before the departure make up for. The server must be running for this.

**Charge limit**

* **Order**: first the limit, then check that the car has it, then the zappi. If the limit isn't confirmed, nothing is started.
* **The slider has the values 50, 60, 70, 80, 90 and 100 %**, the car doesn't accept others.
* **Read the status of the car before setting the limit**: the adapter always sends the AC and the DC limit together. Before the first query it assumes 100 % for DC and would overwrite the real setting.
* The limit also applies to later charges.

**Afterwards the zappi stays in the mode Stopped** (decided by the user). The car doesn't charge the next time it is plugged in, not even with solar surplus, until a mode is selected in the dashboard or in the myenergi app. Preheating the car before the departure then uses the battery instead of the grid.

### How the input reaches the script: form panel + Infinity data source

* The panel [Business Forms](https://grafana.com/grafana/plugins/volkovlabs-form-panel) 6.3.6 (Grafana >= 12.3) has a slider with fixed steps, selectable options, a date and time picker, a real button and a confirmation. It is maintained by Grafana Labs, but only "on a best-effort basis".
* It sends the input through the Infinity data source 4.1.9 (Grafana >= 12.2.5), so the request comes from the Grafana server and the token isn't in the dashboard.
* **`vizActionsAuth` is no longer needed.** It is only for actions in normal panels, which have no date picker. Fallback if the form doesn't work: `vizActionsAuth = true` in `[feature_toggles]` (public preview, off by default up to `main`), a table with an action, and dashboard variables for day and time.
* The plugins are in `grafana.ini` (in git) with pinned versions: no automatic updates, the numbers have to be raised by hand.
* `preinstall` instead of `preinstall_sync`: with `preinstall_sync` Grafana doesn't start if the download fails.

## Security

* **The adapter can also unlock the car.** It needs the Bluelink PIN even for reading, and ioBroker then has the data points `control.unlock` and `control.clima.start`.
* **The ioBroker admin page (port 8081) has no login at the moment.** With the adapter, everybody in the home network could unlock the car. So switch on the login **before** entering the Bluelink data.
* The password and the PIN are entered by the user in ioBroker, never in the chat or in git. They are encrypted in ioBroker, but the key is in the same backup, so protect the backups.
* The script only accepts one command (`charge` with target, mode and departure) and a token. Port 8095 isn't published in `docker-compose.yaml`, so only containers in the docker network reach it.
* Everybody who can open the dashboard may be able to start a charge. The script limits this: only the six targets and three modes, departure at most 7 days ahead, one request every 5 minutes.

## The script `wallbox_charge`

The script runs permanently in ioBroker and waits on port 8095. The button in Grafana only sends this request:

`POST http://iobroker:8095/charge`, header `Authorization: Bearer <token>`, body:
```json
{"target": 80, "mode": "eco+", "departure": "2027-01-02T11:40:00+01:00"}
```

`departure` is optional. The script answers immediately ("accepted"), because the car can take minutes to answer. The result appears in the dashboard. **A new request replaces the old plan** and cancels its smart boost.

### Check at the start

1. **Request**: token, target, mode, departure in the future and at most 7 days ahead, not more than one every 5 minutes.
2. **Zappi** (live): online, no fault, not locked. Car not plugged in: with a departure, save the plan and look every 30 minutes if it is plugged in, otherwise stop with a message.
3. **SoC**
   * The time of the SoC must come from the car (`vehicleStatusRaw`). `lastInfoUpdate` is only the time of the last query, so an old SoC would look new.
   * The cached value is good enough if the car reported it after it was plugged in and nothing was charged since.
   * Otherwise wake up the car (`control.force_refresh_from_car`) and wait up to 3 minutes for a newer time. Only if the 12 V battery has at least 65 %: the adapter doesn't check this for a manual refresh.
   * **Never wake up the car more than once per 30 minutes**, also not after several clicks. Then use the last SoC + the energy charged since.
   * No current value: use the last known SoC and show a warning.
4. **SoC >= target**: change nothing, message "not needed".
5. **Set the limit** if it is different from the target, and wait up to 3 minutes until the car confirms it. Not confirmed: stop with a message.
6. **Set the zappi**: mode, with a departure also the smart boost. Read it once more to confirm both.
7. **Not enough time until the departure**: start full power (10.8 kW) immediately with a normal boost (`-0-10-<kWh>-0000`) and show the SoC that is expected at the departure.
8. **Save the plan** with the calculated end.

### Checks until the departure, every 30 minutes

Only Eco and Eco+ with a departure, as soon as the smart boost is sent (at most 23 hours before). The times count back from the calculated end, e.g. 11:10, 10:40, 10:10 ..., so that the last one is exactly at the calculated end.

1. Read the zappi: plugged in, mode, power, charged energy.
2. SoC = last value reported by the car + energy charged since then. The value comes from the cloud cache, **the car isn't woken up** for these checks.
3. Decide:

| Situation | What the script does |
|---|---|
| everything as planned | nothing |
| missing kWh differ by more than 3 from the smart boost | send the smart boost again |
| full power should be running, but the car charges with less than 9 kW or not at all | set Fast |
| car unplugged | wait. When it is plugged in again: new check as at the start, because a new session starts at 0 kWh |
| target reached early | set the zappi to Stopped, message "ready: 80 %", delete the plan |

Above 80 % the car may reduce the power by itself. So "less than 9 kW" only counts below 80 %.

### Check at the calculated end

Applies to all modes, **at the earliest 30 minutes after the last check**. If the charge is shorter than 30 minutes, the car stops at its limit in the meantime.

1. Read the charged energy from the zappi. Without a departure in Eco or Eco+: if the calculated kWh aren't reached yet, calculate the next end and stop here, the car isn't asked.
2. Get the SoC as at the start.
3. Decide:

| SoC | Example for target 80 % | What the script does |
|---|---|---|
| at most 3 % below the target | 77 % or more | set the zappi to **Stopped**, message "ready: 78 %", delete the plan |
| more than 3 % below the target | less than 77 % | charge the rest: calculate kWh and end again, next check at the earliest in 30 minutes. With a departure: full power with a normal boost |
| not readable | | stop if the calculated kWh are charged, otherwise continue as above |

4. Car unplugged: set the zappi to Stopped, message with the last SoC, delete the plan.
5. At the departure the plan always ends: set the zappi to Stopped, write the result, e.g. "ready: 80 %" or "only 72 %".

### Other rules

* One check can consist of several requests within a few minutes, e.g. until the car confirms the limit.
* The adapter also queries the Hyundai cloud only every 30 minutes (48 requests per day, default is 100). This doesn't wake up the car.
* `influxdb_export_zappi` still reads the zappi every minute for the recording. This is independent of the plan and stays as it is.
* The plan is saved in ioBroker (`0_userdata.0.wallbox_charge.plan`), so it survives a restart. If the calculated end has passed meanwhile, check immediately.

Values in InfluxDB, bucket `smarthome`, **new measurement `car`**, so that the existing queries aren't affected:

| Field | Content |
|---|---|
| `soc` | %, with the time reported by the car as timestamp |
| `soc12V` | % |
| `chargeLimit` | AC charge limit in the car, % |
| `chargeTarget`, `chargeModeRequested`, `chargeDeparture` | of the last request |
| `chargePlannedkWh`, `chargeNextCheck` | calculated kWh, time of the next check (calculated end) |
| `chargeResult` | text, e.g. "planned: Eco+, 40 -> 80 % until 02.01. 11:40, 33 kWh" |

* Close the HTTP server in `onStop`, otherwise the port stays in use after a restart of the script.
* Never log the token, the myenergi key or complete error objects.

## Results of 2027-01-01

Done:
* `iobroker_scripts/wallbox_charge.js`, in the test mode. 50 scenarios with a simulated car, zappi, cloud and InfluxDB pass, in the test mode it never sent a command.
* `grafana/dashboards/auto-laden.json`. Tested in a separate Grafana 13.2.4 with the changed `grafana.ini`: both plugins are installed in the pinned versions, and the form works with the script, also on a phone.
* `bluelink` 3.1.37 and the script run in a copy of ioBroker (js-controller 8.0.2, Node.js 22). No other package was changed.
* `env_files/wallbox.env` with a random token, and the entries in `docker-compose.yaml` and `grafana.ini` (on the branch `wallbox-charge`). They take effect when the branch is merged and the containers are recreated or restarted.

Found out:
* **The zappi is locked** (`lck` 7), also while the car is unplugged. It must be unlocked for each charge.
* The setting for the phases in Eco and Eco+ is `SINGLE_PHASE`. The highest 15-min value of the last 60 days is 10.87 kW, so the 10.8 kW are right.
* **Time reported by the car**: depending on the car, the adapter delivers `vehicleStatusRaw.vehicleStatus.time` (local time) or `vehicleStatusRaw.Date` (UTC). The script supports both. From the code of two libraries, not checked with the car yet.
* With the second format the adapter doesn't update `control.charge_limit_fast`, it would stay at 100 %. So the script writes the real DC limit there first.
* A Viewer can start a charge, too.

Different from the plan:
* Form: "Abfahrt" has the choice "Ohne" or "Mit Abfahrt", because an empty date field shows "Invalid date" and a selected date can't be deleted again.
* A rejected request is answered with the status 200 and `accepted: false`, otherwise Grafana doesn't show the reason.
* SoC and charging power are two charts below each other instead of one with two scales.
* If somebody selects "Stop" in the myenergi app, the script ends the plan instead of starting the charge again.
* If nothing was charged at two checks at the end in a row (without a departure), the script stops. Otherwise it would wake up the car every 30 minutes.
* If the car was never plugged in until the departure, the mode of the zappi stays as it is.

## Steps

Steps 1 and 2 show if the plan works at all. Grafana is only changed after that.

1. **Read the SoC**
   * [ ] Back up iobroker, following [Upgrade iobroker](../README.md#upgrade-iobroker).
   * [ ] Switch on the login of the ioBroker admin page. Test it in a second browser window before closing the first one.
   * [x] Install `iobroker.bluelink@3.1.37` on a copy as described in the README.
   * [ ] Install it live, with a disabled instance until the login is entered.
   * [ ] The user enters the login. Settings: Hyundai, EV, 48 requests per day (every 30 minutes), drive history off, 12 V protection on. `control.force_update` stays `false`, otherwise every query wakes up the car.
   * [ ] Compare `vehicleStatus.battery.soc` with the car.
   * [ ] Find the time reported by the car in `vehicleStatusRaw` and note it here.
   * [ ] Observe for a few days: does the car report by itself after parking, plugging in and during a charge? Does the 12 V battery stay stable? Does the login survive the daily restart of the adapter?
2. **Test the limit and the modes by hand**
   * [ ] Switch off scheduled charging in the car, it can block the start.
   * [ ] Note the AC and DC limits of the car. Set `control.charge_limit_slow` to another value: does the car show it, how long does it take, and is the DC limit unchanged?
   * [ ] Does this also work when the car has been parked for hours?
   * [ ] Set the limit to the next possible value above the SoC and the zappi to Fast. Does the car start, and does it stop at the limit?
   * [ ] Send each of the three modes once with the API and check it in the myenergi app. There is a report that Fast changed back after some minutes, so check it again after 10 minutes.
   * [ ] Smart boost in Eco+ without sun, a few kWh, ready in about 2 hours:
     * Is the time local time or UTC? The other times of the API are UTC. The script sends local time.
     * Is a time like 11:10 accepted, or only quarters of an hour?
     * Does it reach 10.8 kW, or only 3.5 kW like Eco and Eco+?
     * Does it start at the right time (ready by - kWh / 10.8 kW)? If the zappi calculates with 3.5 kW, it starts much too early and uses more grid power than necessary.
     * Is the energy that was already charged in this session counted?
     * Does it also start if the car has been idle for hours?
     * What happens to it when the car is unplugged and plugged in again?
     * Does the car still stop at its limit?
     * Does the mode Stopped end the charge and also cancel the smart boost?
   * [ ] Compare `chargingPower` with the powermeter. This also closes the open point in [zappi-integration.md](zappi-integration.md).
3. **Script**
   * [x] Save a random token as `WALLBOX_TOKEN` in `env_files/wallbox.env` (readable only by the owner), without printing it.
   * [x] (branch `wallbox-charge`) Add the file to `env_file` of iobroker in `docker-compose.yaml`.
   * [ ] `git merge wallbox-charge`. This also changes `grafana.ini`: from then on, every restart of grafana installs the plugins, so do the backup of step 4 first.
   * [ ] Recreate the container (backup and checks as in the README). No power values are recorded meanwhile, about 3 minutes.
   * [x] Write the script, first in a test mode that checks and logs everything but changes neither the limit nor the mode.
   * [x] (simulated) Test: wrong token, wrong target or mode, car not plugged in, limit not confirmed, SoC above the target, old SoC, cloud not reachable, two clicks in a row.
   * [x] (simulated) Test the departure: in the past, too soon to reach the target, more than 23 hours ahead, car plugged in later, unplugged and plugged in again, smart boost cancelled in the app (the script must switch to Fast), new request replaces the old one, restart of ioBroker in between.
   * [x] (simulated) Test the end: SoC 3 % and 4 % below the target, SoC not readable, car unplugged, charge shorter than 30 minutes. Count the queries: never more than one check per 30 minutes.
   * [x] (simulated) Stop the script after the plan was sent: is the car still ready in time, and does it stop at the limit?
   * [ ] Put the script into ioBroker, in the test mode, and send a request.
   * [ ] Switch off the test mode. Test all three modes, then a real departure on a day when it doesn't matter if the car isn't ready.
4. **Grafana settings** (Grafana is down during backup and restart)
   * [ ] Backup:
     ```bash
     cd /home/pavillon/homeserver
     BK=/mnt/drive1/backups/upgrade_$(date +%F)_grafana-infinity
     sudo install -d -m 700 -o "$USER" "$BK"
     docker compose stop grafana
     sudo tar czf "$BK/grafana.tgz" grafana
     ```
   * [x] (branch `wallbox-charge`, merged in step 3) `grafana/grafana.ini`, in the existing section (don't add it a second time):
     ```ini
     [plugins]
     # Installed at startup. Raise the versions by hand.
     preinstall = yesoreyeram-infinity-datasource@4.1.9,volkovlabs-form-panel@6.3.6
     ```
   * [ ] `docker compose start grafana`. Don't pull, so that the Grafana version stays the same.
   * [ ] Check version, plugins (can take a minute) and log:
     ```bash
     curl -s localhost:3000/api/health
     docker exec grafana grep -m1 '"version"' /var/lib/grafana/plugins/yesoreyeram-infinity-datasource/plugin.json
     docker exec grafana grep -m1 '"version"' /var/lib/grafana/plugins/volkovlabs-form-panel/plugin.json
     docker logs --since 10m grafana
     ```
   * [ ] Login works and all four dashboards show data.
5. **New dashboard "Auto laden"** ("Strom heute" and the other dashboards aren't changed)
   * [x] The user creates a new Grafana token: `~/grafana_token`, role Editor.
   * [ ] Infinity data source "Wallbox" (the Editor token can't create it, this needs the role Admin): bearer token, allowed host `http://iobroker:8095`.
   * [x] (separate Grafana) Create the dashboard with the form first: does it send a POST through the data source, and in which format and time zone does the departure arrive?

     | Field | Type | Values |
     |---|---|---|
     | Ziel-SoC | slider | 50 to 100 %, step 10, default 80 % |
     | Modus | radio buttons | Eco, Eco+, Fast, default Eco+ |
     | Abfahrt | date and time | optional, hidden or ignored with Fast |
     | Laden starten | button | with a confirmation |

   * [x] Add the status: SoC and its age, charge limit, plug state, current mode, charging power, departure, next check, last result.
   * [x] Add a chart with the SoC and the charging power.
   * [ ] Import the dashboard. Test the whole way, also from a phone and through the public domain.
   * [ ] The form also works for a user with the role Viewer. Is that wanted?
6. **Document**
   * [ ] Remove "Not in use yet" and "not imported yet" from `README.md`.
   * [x] (branch `wallbox-charge`) `README.md`: bluelink adapter, script, token, the new measurement and the Grafana settings. In "Upgrade grafana": raise the versions of the two plugins and test the form.
   * [ ] (first version is on the branch `wallbox-charge`) Script (without tokens) to `iobroker_scripts/`, export the new dashboard to `grafana/dashboards/auto-laden.json`, commit. Add it to the list of dashboards in `README.md`.
   * [ ] After a few days without problems: delete the backups (also `/home/pavillon/upgrade_2027-01-01_iobroker-bluelink`, it contains a copy of `env_files`) and this file.

## Rollback

* **Stop everything at once**: disable the script `wallbox_charge` in ioBroker. **The smart boost in the zappi stays active**, cancel it in the myenergi app. Set the charge limit in the Bluelink app.
* **SoC**: delete the bluelink instance, this also removes the stored login. Change the Bluelink password if there is any doubt.
* **Dashboard**: delete "Auto laden", the other dashboards don't depend on it.
* **Grafana settings**: remove the lines from `grafana.ini`, then `docker compose restart grafana`.
* **Grafana doesn't start or data is damaged**:
  ```bash
  docker compose stop grafana
  sudo mv grafana grafana_broken
  sudo tar xzpf "$BK/grafana.tgz"
  docker compose start grafana
  ```

## Sources

* [ioBroker.bluelink](https://github.com/Newan/ioBroker.bluelink) (login, data points; PIN, time, charge limits and 12 V behaviour checked in the code of 3.1.37)
* [myenergi API (community)](https://github.com/twonk/MyEnergi-App-Api) and [pymyenergi](https://github.com/CJNE/pymyenergi) (mode and boost commands)
* [zappi charging modes](https://support.myenergi.com/hc/en-gb/articles/360020720298)
* [zappi smart boost](https://support.myenergi.com/hc/en-gb/articles/21587790896529)
* [Charging power and phases in Eco, Eco+, Fast and boost](https://support.myenergi.com/hc/en-gb/articles/5780558509201)
* [Business Forms: data source requests](https://grafana.com/docs/plugins/volkovlabs-form-panel/latest/data-flow/)
* [Actions with the Infinity data source](https://grafana.com/whats-new/2025-09-03-actions-authentication-with-the-infinity-data-source/) (fallback)
* [Data links and actions, supported panels](https://grafana.com/docs/grafana/v13.2/panels-visualizations/configure-data-links/)
* [Feature toggles in the source code](https://github.com/grafana/grafana/blob/main/pkg/services/featuremgmt/registry.go)
