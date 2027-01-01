# Plan: store the car energy instead of the power in smarthome-history

Status 2026-12-28: steps 1 to 5 are done. The past gaps are filled and the dashboards use the new field. Next: stop writing the old field after a few days with at least one charge (step 6).

The script `influxdb_export_zappi` writes the charged energy in kWh per 15 minutes into `smarthome-history`, instead of the mean power in W. The live values in `smarthome` stay as they are.

## What changes

| | Now | New |
|---|---|---|
| Field | `chargingPower` | `chargedkWh15min` |
| Value | mean W | kWh charged in these 15 minutes |
| Measurement, tag | `power`, `device=zappi` | same |
| Timestamp | end of the 15 minutes | same |
| Source | `/cgi-jday`, joules per minute | same |

**The results in Grafana stay the same.** The API already delivers energy, and the script converts it to W. The gain is that the energy is stored directly and the queries no longer need the factor 0.00025 for the car.

## Decisions

* **Energy per interval, not a meter reading** like `importedkWh`: the API has no total meter reading of the zappi, only the session (`che`) and the energy per minute or hour. A self-made counter would be wrong from every value that is filled in later. So add the values up (`sum()`), never use `spread()` or `difference()`. The `15min` in the name is there to avoid mixing them up.
* **Missing minutes** are filled with the mean of the existing ones, as now: kWh = joules / 3,600,000 * 15 / number of rows. Example 2026-12-26 (UTC): 43.36 kWh without and 44.98 kWh with filling. If all 15 minutes are missing, nothing is written so far, see "Gaps".
* **Old values are read from the API again** (decided by the user), not converted from the W in InfluxDB. The history starts on 2024-06-03.
* **Both fields are written for a while**, so that the dashboards always have data and a rollback is easy.

## Gaps

If the cloud has no data for a whole 15-minute window, the energy of the car is lost and counted as house. Found on 2026-12-26: no data from 15:00 to 15:52 UTC, but the car was charging until 15:46. Stored 55.8 kWh, app 59.2 kWh, about 64 kWh with the smart meter. Since June 2024 this affects 80 windows next to a charge on 28 days, about 63 kWh or 3 %.

* **New field `chargedkWhEstimated`**: the part of `chargedkWh15min` that is estimated (0 = measured). It is already included, **never add it**.
* **Future gaps** (5 minutes or more): the script takes the difference of the session counter `chargeSessionkWh` before and after the gap, minus the minutes that are known. If the cloud delivers the rows later, they replace the estimate. Shorter gaps are filled with the mean, as before.
* **Past gaps**: car = total consumption (grid + PV) - house, house = mean of the windows before and after the gap. For 2026-12-26 the smart meter values per minute are used, because the house consumption changed during the gap.

| Test | Result |
|---|---|
| Past: known windows hidden, 1 to 3 windows long | mean error per gap 0.07-0.16 kWh (fast charging), 0.05-0.15 kWh (slow or solar), hardly any bias |
| Future: 51 minutes removed while charging, at the start and at the end of a charge | energy right within 0.01 kWh. If the counter is missing too, only the distribution within the gap is less exact |
| Future: whole script against `test` | 85.979 instead of 85.978 kWh, and exactly 85.978 kWh after the rows were delivered |

The counter in these tests was calculated from the minute values. **Not tested yet: a real gap with the real counter**, it is only stored since 2026-12-28.

## Steps

1. **Backup** in `/home/pavillon/upgrade_2026-12-28_zappi-energy` (folder deleted, noticed on 2027-01-01: the files named in steps 1 and 4 no longer exist there)
   * [x] The whole bucket `smarthome-history` as CSV per quarter (1,151,375 values, same number as in the bucket). `influx backup` needs an operator token, the existing one isn't enough.
   * [x] The ioBroker script (`script-object.json`, **contains the InfluxDB token**) and the dashboards "Strom heute" and "Strom Historie".
   * [x] Car kWh, solar share and cost of 2025, 2026 (until 27 Dec) and 2026-12-27 for the comparison (`before.json`).
2. **Script: write both fields**
   * [x] `windowValues` (was `windowMeans`) also returns the energy, `exportHistory` writes `chargingPower` and `chargedkWh15min` in the same line.
   * [x] Tested against the bucket `test`, then changed in ioBroker.
3. **Import the old values**
   * [x] Read `/cgi-jday` of all days since 2024-06-03 and calculate the kWh with the function of the script.
   * [x] Compared with the stored W * 0.00025: all 88,986 values are the same, 2,186.51 kWh.
   * [x] Import the last days into the bucket `test` (it only keeps 30 days), then everything into `smarthome-history`. Only the new field is written.
   * [x] Check the number of values, the sum, and the charge from 2026-12-27 20:52 to 2026-12-28 00:10 UTC (35.36 kWh, like the session counter of the zappi).
4. **Gaps** (files in the backup folder of step 1)
   * [x] Test both fixes, see "Gaps".
   * [x] Script: `influxdb_export_zappi.new.js` is live in ioBroker since 2026-12-28 22:36 UTC, the values of the last 3 days stayed the same. The version before is `script-object-step2.json` (**contains the InfluxDB token**).
   * [x] Imported `estimates.lp` into `smarthome-history` on 2026-12-28: 80 missing windows and the end of the charge on 2026-12-26, 62.68 kWh. The total is now 2,249.19 kWh, no other value changed.
   * [x] Checked on 2027-01-01: the window 2026-12-26 16:00 UTC still has 0.2448 kWh, `estimates.lp` does not have to be imported again.
   * [ ] At the next real gap during a charge: compare the estimate with the smart meter.
5. **Dashboards** (4 queries, nothing else in Grafana reads the old field from this bucket)
   * [x] "Strom Historie", panels 24 (totals) and 1 (per interval): use `chargedkWh15min`, convert only the grid power: grid share = min(car kWh, grid W * 0.00025, at least 0). Remove the factor from the sums `car` and `carGrid`.
   * [x] "Strom heute", panels 43 ("Auto geladen heute") and 44 ("Haus heute ohne Auto"): use the new field in `hist()` and remove the factor. The part since the last 15-min value still comes from the live power.
   * [x] Compare with the values from step 1. Days without estimated values must be the same, the others higher by the estimate.
6. **Script: write only the energy**
   * [ ] After a few days including at least one charge, remove `chargingPower` from `exportHistory`.
7. **Delete the old field** (optional, it does no harm)
   * [ ] Test in the bucket `test` whether `influx delete` can select a single `_field`. If not, keep the old values.
   * **Never delete with only `device="zappi"`**: the new field has the same tag and would be deleted too.
8. **Document**
   * [ ] `README.md`: table and "Accuracy" in the zappi section, "Car" in the section of "Strom Historie". Check `images/PowerMonitoring.svg`.
   * [ ] Export the dashboards to `grafana/dashboards`, update the copy of the script in git (without the token).
   * [ ] Delete this file.

## Rollback

* Until step 6: restore the dashboards and the script. `chargingPower` is still complete.
* After step 6: convert back with W = kWh / 0.00025, or restore the backup.
