# Plan: add the zappi v2.1 to the power monitoring

Status 2026-12-28: live. Open: check the live value at the next charge (step 2), then delete this file. How it works is described in [README.md](../README.md#zappi-wallbox).

One new ioBroker script reads the zappi from the myenergi cloud API and writes to InfluxDB. No new container or adapter is needed, only one restart of iobroker, so that it gets the API key.

## Decisions

* The zappi is behind the same powermeter (DWS7420) as the house. The total consumption **already includes the car**, so the car is only shown as a part of it and never added.
* The zappi is online and visible in the myenergi app.
* Monitoring only. The script never sends commands to the zappi.

| Route | Verdict |
|---|---|
| Own script in the `javascript` adapter | **chosen**, works like the existing `influxdb_export_*` scripts |
| ioBroker adapter `myenergi` 0.0.3 | no: npm release from January 2023. The API leaves out `div` (charging power) when it is 0 and the adapter only updates values it receives, so the power could stay at the last value after charging |
| Local without the cloud ([local-zappi](https://github.com/imduffy15/local-zappi)) | no: experimental, needs router redirects. No official local API or Modbus was found |
| Separate meter in the wallbox line (e.g. Shelly) | fallback if the cloud API stops working, needs an electrician |

The API is unofficial, myenergi can change it at any time.

## Prerequisites

* Serial number of the **hub** (with a built-in vHub it may be listed separately from the zappi) and an API key from [myaccount.myenergi.com](https://myaccount.myenergi.com/), "myenergi products" -> "Advanced". A new key may replace an existing one.
* Both are saved in `env_files/myenergi.env` (not in git, readable only by the owner) as `MYENERGI_HUB_SERIAL` and `MYENERGI_API_KEY`. **Done.**
* The iobroker container gets them with this entry in `docker-compose.yaml` (added in step 2):
  ```yaml
  iobroker:
    env_file:
      - ./env_files/myenergi.env
  ```
* The script reads them with `require('process').env`, so they are neither in the script nor in the ioBroker backups.
* `backup/backup.py` doesn't save `env_files`. If the key is lost, create a new one.

## Data flow

```
zappi -> myenergi cloud -> ioBroker script -+-> smarthome          (live, every 60 s)
                                            +-> smarthome-history  (15-min values, every 5 min)
```

### API

* HTTPS with digest authentication, user = hub serial number, password = API key.
* Start at `https://director.myenergi.net`. The response header `x_myenergi-asn` names the server for all further requests; ignore the value `undefined`.
* `/cgi-jstatus-Z`: current values. `/cgi-jday-Z<zappi serial>-<year>-<month>-<day>`: one row per minute, times in **UTC**.

| API field | Meaning |
|---|---|
| `div` | charging power in W, missing when 0 |
| `che` | energy of this session in kWh |
| `zmo` | mode: 1 Fast, 2 Eco, 3 Eco+, 4 Stopped |
| `pst` | plug: A disconnected, B1 connected, B2 waiting for the car, C1 ready, C2 charging, F fault |
| `dat`, `tim` | time of the values |
| `h1d`, `h2d`, `h3d`, `h1b`, `h2b`, `h3b` | history: energy per phase in joules per minute (`d` = diverted, `b` = boost), missing when 0 |

These meanings come from community documentation and must be checked with real data in step 1.

### InfluxDB (measurement `power`)

| Bucket | Field | Tag | Content |
|---|---|---|---|
| `smarthome` | `chargingPower` | | W |
| `smarthome` | `chargeSessionkWh` | | kWh |
| `smarthome` | `chargerMode` | | `zmo` |
| `smarthome` | `chargerPlugState` | | `pst` as a number: 0 A, 1 B1, 2 B2, 3 C1, 4 C2, 9 F |
| `smarthome-history` | `chargingPower` | `device=zappi` | mean W of the 15 minutes **before** the timestamp, like the existing values. kWh = W * 0.00025 |

The existing queries and the task `persistPower` select fields by name, so the new fields don't affect them.

### Rules for the script

* Write the live values every minute, even if they haven't changed.
* `div` missing = 0 W. API not reachable or `dat`/`tim` older than 5 minutes = write nothing, so that there is a gap instead of a false 0.
* History: 15-min mean = sum of all six `h` fields / (60 * number of rows). **Changed**: the cloud often has no rows for some minutes, dividing by 900 would lose about 8 % of the car energy. A row belongs to the minute before its time. Only write complete 15-minute windows. Skip windows without rows.
* Read the current day again in every run (until 6:00 UTC also the day before, after a start the last 3 days). Same timestamp and tag overwrite the old value, so outages fill in afterwards without duplicates.
* Log an error once when the connection fails and once when it is back.
* Never log the API key or the InfluxDB token.

## Steps

1. **Check access**
   * [x] Read `/cgi-jstatus-Z` and one day of `/cgi-jday` once.
   * [x] Check the phases, sensors (CTs), field values and how far the history goes back.
2. **Test the script**
   * [x] Add `env_file` to `docker-compose.yaml` and recreate iobroker, following [Upgrade iobroker](../README.md#upgrade-iobroker) (backup and checks). No power values are recorded meanwhile, about 3 minutes in the last upgrades.
   * [x] Check that the script sees the variables, without logging their values.
   * [x] Test the script, writing only to the bucket `test`; done in a separate Node.js process in the container instead of in ioBroker (deleted automatically after 30 days). Check first that the InfluxDB token may write there.
   * [ ] **Open**, the car was not plugged in and going live first was agreed. Charge the car for 15 to 30 minutes. Compare `chargingPower` with the jump of the powermeter, and the kWh with the myenergi app.
   * [x] Check the behaviour without charging (0 W) and with a wrong server address (gap, one log entry).
3. **Go live**
   * [x] Switch to `smarthome` and `smarthome-history`.
   * [x] Import the past data, as far back as myenergi keeps it.
4. **Dashboard "Strom heute"**
   * [x] New: car charging now, car kWh today, plug state and mode, house consumption without the car.
   * [x] Add the car as a line in the chart "Leistung".
5. **Dashboard "Strom Historie"**
   * [x] Split the consumption into house (total - car) and car, in the chart and the table.
   * [x] New: car kWh, cost and solar share. Days before the zappi have no values and must count as 0.
   * [x] The solar share is an estimate per 15 minutes: the house uses the solar power first, so grid share of the car = min(car, grid import).
6. **Document**
   * [x] Update `README.md` (power monitoring, script, API key) and `images/PowerMonitoring.svg`.
   * [x] Export the dashboards to `grafana/dashboards`.
   * [x] Add the script to git without the InfluxDB token.
   * [ ] Delete this file.

Back up each dashboard before changing it.

## Rollback

Disable the script in ioBroker, remove the `env_file` entry (takes effect when the container is recreated) and restore the dashboards from the backup. The new fields can stay in InfluxDB, nothing else uses them.

## Sources

* [API documentation (community)](https://github.com/twonk/MyEnergi-App-Api)
* [pymyenergi](https://github.com/cjne/pymyenergi) and [ha-myenergi](https://github.com/CJNE/ha-myenergi) (field meanings, 60 s polling by default)
* [ioBroker.myenergi](https://github.com/iobroker-community-adapters/ioBroker.myenergi)
