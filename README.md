# Pullcheck

Pullcheck reads UpRev CSV logs and shows how far measured AFR is from target during full-throttle pulls. I built it for my single-turbo 2005 350Z, which needs its fueling rechecked whenever a new batch of E85 has a different ethanol content.

**[Try it in your browser](https://jackturner125.github.io/pullcheck/?sample)** with a sample pull from my car.

It is a static page with no dependencies. Logs are processed in the browser and never uploaded.

## What it does

- Finds full-throttle pulls inside long logs, and splits them at shifts, fuel cuts, and logging pauses
- Plots measured and target AFR or lambda against RPM or MAF voltage
- Averages fuel error in each MAF cell and suggests a multiplier for it
- Separates an even error (likely fuel) from one that changes along the MAF curve
- Flags sustained lean spots, knock activity, a maxed-out MAF, high injector duty, bank differences, and wideband readings at the sensor's rich limit
- Uses closed-loop cruise data, including fuel trims, for the lower part of the curve

## Run it

You need Python 3 for the local server, and Node 18 or later for the tests.

```sh
npm start    # then open http://localhost:8350
npm test
```

## Columns to log

Required: `Time`, `ENGINE RPM`, `MAS A/F -B1 (V)`, `TARGET AFR`, `AFR WB-B1`.

Recommended: `AFR WB-B2`, `ACCEL PED POS 1`, `A/F CORR` and `LT Fuel Trim` for both banks, `Open/Closed Loop Decider`, `COOLANT TEMP`, `INJ DUTY`, `KNOCK STRENGTH`, `Knock Count`.

Logs in lambda and in gasoline-scale AFR both work. The unit is detected from the target column.

## How the math works

For each sample:

```
fuel needed = (measured / target) × short-term trim × long-term trim
```

Above 1 is lean and below 1 is rich. The trims matter in closed loop, where the ECU has already corrected the mixture and the wideband alone looks fine.

Three details came from measuring about 200 of my own logs:

- **Wideband delay.** Readings trail a decel fuel cut by about 60 to 125 ms, so each one is matched to the airflow 60 ms earlier. You can change this.
- **Settling time.** Measured AFR takes about 200 ms to reach a new target, so the first 300 ms of each pull is ignored.
- **Sensor limits.** The factory widebands read no richer than 10.0 AFR. Samples at that limit are flagged because the real mixture may be richer.

## Limits

- Suggestions are a starting point. Only half of the measured error is corrected by default, and changes are capped at 10%.
- Changing the MAF curve changes calculated load, which can move timing and target AFR. Log again after every change.
- Cells with fewer than 3 samples, or with readings that scatter by more than 10%, get no suggestion.
- MAF cells assume 64 steps of 0.08 V. The loop-state codes (1 and 3 mean closed loop) are inferred from my logs.
- Factory widebands are not a replacement for a calibrated aftermarket sensor.
