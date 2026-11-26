# Human approval (011-live-data)

On 2026-11-26 the human approved:

- The universe history backfill: Binance public archive files from `data.binance.vision` for the 15 D3 pairs, 2022-01 to now, at 15m, 1h and 4h. That is about 3,700 archives plus their CHECKSUM files, around 250 MB, each kept in memory and verified before it is stored.
- The validator settings for that backfill: outlier window 96 and outlier multiple 10. Both stay provisional.
- The limiter config takes Binance's published numbers: 6000 weight per minute, with weights 1 for time, 20 for exchangeInfo and 2 for klines.
