# Rate prices (`rate_options`)

## Use it for

Which utility rate (tariff) would be cheaper for an account, how much switching
rate would save, what an account would pay on a named rate, and savings across
the portfolio.

## Where the data comes from

The Rate Class Analysis page. Each run prices every electric account it can on
the rates its utility publishes, using Arcadia (Genability) tariff prices, and
keeps the results in `ubm_app.rate_options` in the app database. Ask UBM's
queries run on the UBM database, so the page loads the customer's rows and
passes them into the query when it reads this table.

Only accounts that have been run on Rate Class Analysis are here, priced as of
that run (`priced_at`).

## One row is

One electric account + one rate it was priced on.

## Fields

| Field | Type | Meaning |
|---|---|---|
| `location_name` | text | Site, as in `monthly_usage` |
| `account` | text | Utility account number as printed |
| `account_key` | text | The account number with only its digits |
| `vendor` | text | Utility that bills the account |
| `bill_types` | text | Bill types the account has |
| `has_supply` | boolean | A supplier bills the energy separately |
| `period_from`, `period_to` | date | First and last billed month priced |
| `months` | integer | Number of billed months priced (up to 12) |
| `annual_kwh` | numeric | kWh over those months |
| `peak_kw` | numeric | Highest monthly kW over those months |
| `billed_cost` | numeric | What the account was billed over those months, $ |
| `run_status` | text | `OK`, `No saving`, `Utility supply`, `Demand data unreliable` or `No comparable rate` |
| `demand_suspect` | boolean | kW readings missing or implausible: demand charges and savings are unreliable |
| `utility` | text | Utility that publishes the rate |
| `tariff_code`, `tariff_name` | text | The rate, e.g. `GL`, General Service - Large |
| `is_tou` | boolean | Time-of-use rate |
| `is_estimate` | boolean | Time-of-use or hourly rate, priced on a standard daily profile |
| `modeled_cost` | numeric | What the same months would have cost on this rate, $ |
| `modeled_energy`, `modeled_demand`, `modeled_other` | numeric | Energy, demand and other parts of `modeled_cost`, $ |
| `saving` | numeric | `billed_cost - modeled_cost`, $; positive = the rate is cheaper |
| `saving_pct` | numeric | `saving` as a % of `billed_cost` |
| `rate_rank` | integer | 1 = cheapest rate for the account |
| `is_best` | boolean | Recommended rate: cheapest, cheaper than the bill, demand data reliable |
| `is_standard_offer` | boolean | The utility's standard rate for the account |
| `priced_at` | date | When the prices were worked out |
| `comparable` | boolean | False when the bill and the rates cover different charges (e.g. a delivery-only bill against rates that include the energy) |

## Rules already applied

- Each account is priced on its own billed months, not a shared window.
- Only rates that can be compared with the bill are kept: riders, closed,
  standby, unmetered, EV-charging and delivery-only schedules are left out, as
  on the Rate Class Analysis page.
- Per account, the 10 cheapest rates plus the utility's standard offer.
- No rate is recommended (`is_best`) when the kW readings are unreliable.
- `comparable` is worked out in Ask UBM with Rate Class Analysis's own test: the
  account's standard rate (or its cheapest) must price within 0.4 to 2.5 times
  the bill.
- Rate Class Analysis joins a supplier's account to the utility account it
  supplies when the supplier's number contains the utility's (same location,
  8 digits or more), so both bills are priced together.

## What people say → what to use

| They say | Use |
|---|---|
| cheapest rate, best rate, should we switch | `is_best` (or `rate_rank = 1` to show the cheapest even without a saving) |
| how much would we save | `saving` on the `is_best` row; across accounts, `SUM(saving)` of those rows |
| what would store X pay on rate GL | `UPPER(tariff_code) = 'GL'` or `tariff_name ILIKE '%large%'` for that site |
| current rate vs cheapest | current rate from `account_rates` (newest bill), joined on the account digits |

## Examples

Accounts that would save by switching rate, largest saving first:

```sql
SELECT location_name, account, tariff_name, ROUND(billed_cost, 2) AS billed_cost, ROUND(modeled_cost, 2) AS modeled_cost, ROUND(saving, 2) AS saving, period_from, period_to, COUNT(*) OVER () AS total_count
FROM rate_options
WHERE is_best AND comparable AND NOT demand_suspect
ORDER BY saving DESC NULLS LAST
LIMIT 100
```

What store 141 would pay on each of its cheapest rates:

```sql
SELECT account, tariff_code, tariff_name, is_estimate, ROUND(billed_cost, 2) AS billed_cost, ROUND(modeled_cost, 2) AS modeled_cost, ROUND(saving, 2) AS saving
FROM rate_options
WHERE UPPER(location_name) IN (UPPER('Store 141'), '141')
ORDER BY account, rate_rank
LIMIT 100
```

Each account's current rate beside its cheapest one:

```sql
WITH cur AS (
  SELECT DISTINCT ON (account, location_id, utility) account, rate_code
  FROM account_rates
  WHERE utility = 'ELECTRIC' AND bill_type IS DISTINCT FROM 'Supply Only' AND rate IS NOT NULL
  ORDER BY account, location_id, utility, invoice_date DESC, rate
)
SELECT o.location_name, o.account, c.rate_code AS current_rate, o.tariff_name AS cheapest_rate, ROUND(o.saving, 2) AS saving
FROM rate_options o
LEFT JOIN cur c ON REGEXP_REPLACE(c.account, '[^0-9]', '', 'g') = o.account_key
WHERE o.rate_rank = 1
ORDER BY o.saving DESC NULLS LAST
LIMIT 100
```

## Pitfalls

- Quoting the saving of a row where `comparable` is false: the bill and the
  rate cover different charges, so the figure is not a saving or a loss.
- Adding savings of several rates for one account: an account can only be on
  one rate, so add one row per account.
- Reading an empty result as "no saving": it usually means the accounts have
  not been run on Rate Class Analysis yet.
- Treating a time-of-use price as exact: it is modeled on a standard daily
  profile.

## Decisions

- Prices come from the latest Rate Class Analysis run of each account; an
  account that could not be priced in a later run keeps its earlier prices.
- Portfolio savings leave out accounts whose demand data is unreliable.
