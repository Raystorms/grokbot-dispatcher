# shopkit

Order, stock and report helpers for a small shop. No dependencies; Node 22 or later.

```sh
node src/cli.js list                              # every order, by id
node src/cli.js report 2024-03-01 2024-03-31      # sales in a date range
node src/cli.js export                            # order lines as CSV
npm test
```

Amounts are whole cents everywhere; `src/money.js` turns them into text. Dates are ISO strings in UTC.

| File | What it does |
| --- | --- |
| `src/money.js` | parse, format and split amounts |
| `src/orders.js` | order totals, sorting, loading |
| `src/discounts.js` | discount codes |
| `src/inventory.js` | stock levels and reservations |
| `src/report.js` | sales in a date range |
| `src/csv.js` | CSV text |
| `src/cli.js` | the command line |
